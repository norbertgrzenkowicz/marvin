package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"slices"
	"strings"
	"time"
)

func digest(v any) string {
	data, _ := json.Marshal(v)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (a *app) inputTool(name string) bool {
	t, ok := a.tools[name]
	return ok && t.ReadOnly && !t.Computer && a.cfg.RemoteReads[name]
}

func (a *app) isolatedModel(id string) bool {
	return (id == "opencode" || id == "claude") && slices.ContainsFunc(a.providers, func(p providerInfo) bool {
		return p.ID == id && p.Available
	})
}

func (a *app) eligible(db reader, f flow) string {
	if !f.Investigate || f.Revision == "" || !a.inputTool(a.cfg.BuildSources[f.BotID]) {
		return ""
	}
	if _, err := f.order(); err != nil {
		return ""
	}
	binding := []any{f, a.cfg.BuildSources[f.BotID], a.cfg.ConnectorRevision}
	for _, n := range f.Nodes {
		b, err := record[bot](db, "bot", n.BotID)
		if err != nil {
			return ""
		}
		binding = append(binding, b.ID, b.Provider, b.Role)
		cmd, arg, _ := strings.Cut(strings.TrimSpace(n.Text), " ")
		if cmd == "/input" {
			if !a.inputTool(arg) {
				return ""
			}
		} else if strings.HasPrefix(cmd, "/") || !a.isolatedModel(b.Provider) {
			return ""
		}
	}
	return digest(binding)
}

type choice struct {
	ID       string `json:"id"`
	FlowID   string `json:"flowId"`
	Name     string `json:"name"`
	revision string
}

func (a *app) withOffers(tx *sql.Tx, id string, j job, r *buildReport, blocks []any) ([]byte, error) {
	flows, err := list[flow](tx, "flow", j.BotID)
	if err != nil {
		return nil, err
	}
	var choices []choice
	for _, f := range flows {
		if tag := a.eligible(tx, f); tag != "" {
			choices = append(choices, choice{"act_" + uniqueID(), f.ID, strings.TrimSpace(f.Name), tag})
			if len(choices) > 8 {
				return nil, nil
			}
		}
	}
	if len(choices) > 0 {
		blocks = append(blocks, map[string]any{"kind": "actions", "choices": choices})
	}
	detail, err := json.Marshal(answer{1, blocks})
	if err != nil || len(detail) > maxDetail {
		return nil, err
	}
	p := r.Pair
	input, _ := json.Marshal(struct {
		Scope         string      `json:"scope"`
		Build         int         `json:"build"`
		Run           string      `json:"run"`
		PreviousBuild int         `json:"previousBuild"`
		PreviousRun   string      `json:"previousRun"`
		Changes       []changeRow `json:"changes"`
	}{p.Scope, p.After.Build, p.After.Run, p.Before.Build, p.Before.Run, r.Rows})
	for _, c := range choices {
		_, err = tx.Exec(`INSERT INTO offers(id,message,flow,target,revision,evidence,input) VALUES(?,?,?,?,?,?,?)`, c.ID, id, c.FlowID, p.After.Build, c.revision, r.Evidence, string(input))
		if err != nil {
			return nil, err
		}
	}
	return detail, nil
}

type actionRequest struct {
	ID        string `json:"id"`
	MessageID string `json:"messageId"`
	BotID     string `json:"botId"`
	FlowID    string `json:"flowId"`
	Target    int    `json:"target"`
}

var stale = errors.New("This investigation is no longer available. Refresh the report.")
var changedWorkflow = fmt.Errorf("workflow changed: %w", stale)

type investigationReceipt struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

func (a *app) recordInvestigationElapsed(tx *sql.Tx, job string) error {
	if !strings.HasPrefix(job, "act_") {
		return nil
	}
	_, err := tx.Exec(`UPDATE investigations SET elapsed=MAX(0,?1-(SELECT at FROM jobs WHERE id=?2)) WHERE job=?2 AND elapsed IS NULL`, a.now().UnixMilli(), job)
	return err
}

func (a *app) checkAction(tx *sql.Tx, q actionRequest) (evidence string, accepted *investigationReceipt, err error) {
	var revision, expected, detail, winner string
	var at int64
	err = tx.QueryRow(`SELECT o.revision,o.evidence,a.checksum,a.detail,m.at,COALESCE(i.job,'')
		FROM offers o JOIN messages m ON m.id=o.message JOIN answers a ON a.message=m.id
		LEFT JOIN investigations i ON i.message=m.id
		WHERE o.id=? AND o.message=? AND o.flow=? AND o.target=? AND m.bot=? AND m.role='assistant'`,
		q.ID, q.MessageID, q.FlowID, q.Target, q.BotID).Scan(&revision, &evidence, &expected, &detail, &at, &winner)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil, stale
	}
	if err != nil {
		return "", nil, err
	}
	if winner != "" {
		taken := &investigationReceipt{ID: winner}
		if err := tx.QueryRow(`SELECT status FROM jobs WHERE id=? AND bot=?`, winner, q.BotID).Scan(&taken.Status); err != nil {
			return "", nil, err
		}
		return "", taken, nil
	}
	age := a.now().Sub(time.UnixMilli(at))
	if age < 0 || age > 15*time.Minute || expected != digest(detail) {
		return "", nil, stale
	}
	f, err := record[flow](tx, "flow", q.FlowID)
	if err != nil || f.BotID != q.BotID || revision == "" || a.eligible(tx, f) != revision {
		return "", nil, changedWorkflow
	}
	return evidence, nil, nil
}

func (a *app) investigate(w http.ResponseWriter, r *http.Request) {
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
	var q actionRequest
	if ct != "application/json" || err != nil || !strictObject(string(raw), &q) || !validID.MatchString(q.ID) || !strings.HasPrefix(q.ID, "act_") || !validID.MatchString(q.BotID) || !validID.MatchString(q.MessageID) || !validID.MatchString(q.FlowID) || q.Target <= 0 {
		problem(w, invalid("Invalid investigation request"))
		return
	}
	var accepted *investigationReceipt
	err = a.write(func(tx *sql.Tx) error {
		var e error
		_, accepted, e = a.checkAction(tx, q)
		return e
	})
	if err == nil && accepted == nil {
		current, readErr := a.readPair(r.Context(), job{submit: submit{ID: q.ID, BotID: q.BotID, Channel: "chat"}})
		err = a.write(func(tx *sql.Tx) error {
			evidence, existing, e := a.checkAction(tx, q)
			if e != nil || existing != nil {
				accepted = existing
				return e
			}
			if readErr != nil || digest(current) != evidence {
				return stale
			}
			if e := r.Context().Err(); e != nil {
				return e
			}
			b, e := record[bot](tx, "bot", q.BotID)
			if e != nil {
				return e
			}
			text := fmt.Sprintf(b.say("Investigate build %d", "Sprawdź kompilację %d"), q.Target)
			if e := a.enqueue(tx, submit{ID: q.ID, BotID: q.BotID, Channel: "chat", Text: text, FlowID: q.FlowID}, "", a.now().UnixMilli(), nil); e != nil {
				return e
			}
			_, e = tx.Exec(`INSERT INTO investigations(message,job) VALUES(?,?)`, q.MessageID, q.ID)
			return e
		})
	}
	if errors.Is(err, stale) {
		reason := "report"
		if errors.Is(err, changedWorkflow) {
			reason = "workflow"
		}
		replyJSON(w, http.StatusConflict, map[string]string{"error": stale.Error(), "reason": reason})
		return
	}
	if err != nil {
		problem(w, err)
		return
	}
	if accepted == nil {
		accepted = &investigationReceipt{ID: q.ID, Status: "queued"}
		a.signal()
	} else if accepted.ID != q.ID {
		replyJSON(w, http.StatusConflict, map[string]any{"error": "Another investigation was selected for this report.", "investigation": accepted})
		return
	}
	replyJSON(w, 200, map[string]any{"id": q.ID, "investigation": accepted})
}
