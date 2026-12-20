package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"
)

func (a *app) enqueue(tx *sql.Tx, s submit, routineID string, due int64, expected []node) error {
	var old job
	err := old.scan(tx.QueryRow(`SELECT `+jobFields+` FROM jobs WHERE id=?`, s.ID))
	if err == nil {
		if old.submit != s || old.RoutineID != routineID {
			return conflict
		}
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	b, err := record[bot](tx, "bot", s.BotID)
	if err != nil {
		return err
	}
	var plan, delegate string
	if s.FlowID != "" {
		f, err := record[flow](tx, "flow", s.FlowID)
		if err != nil {
			return err
		}
		if f.BotID != s.BotID {
			return invalid("Workflow belongs to another bot")
		}
		if expected != nil && !sameNodes(expected, f.Nodes) {
			return invalid("Workflow changed. Review the steps before running it.")
		}
		data, _ := json.Marshal(f)
		plan = string(data)
	} else if delegate, err = delegationTarget(tx, b.ID, s.Text, routineID); err != nil {
		return err
	}
	at := a.now().UnixMilli()
	_, err = tx.Exec(`INSERT INTO jobs(id,bot,text,channel,flow,routine,at,due,status,plan,delegate) VALUES(?,?,?,?,?,?,?,?,'queued',?,?)`, s.ID, s.BotID, s.Text, s.Channel, s.FlowID, routineID, at, due, plan, delegate)
	if err != nil || routineID != "" {
		return err
	}
	_, err = tx.Exec(`INSERT INTO messages(id,job,bot,role,text,channel,at,context) VALUES(?,?,?,'user',?,?,?,0)`, uniqueID(), s.ID, s.BotID, s.Text, s.Channel, at)
	return err
}

func sameNodes(got, saved []node) bool {
	return slices.EqualFunc(got, saved, func(a, b node) bool {
		return a.ID == b.ID && a.BotID == b.BotID && a.Text == b.Text && slices.Equal(a.After, b.After)
	})
}

func (a *app) checkRoutine(r routine) error {
	cmd, rest, _ := strings.Cut(strings.TrimSpace(r.Text), " ")
	switch cmd {
	case "/compare":
		if rest != "" || a.cfg.BuildSources[r.BotID] == "" {
			return invalid("Configure a build source for this bot first")
		}
	case "/tool":
		name, _, _ := strings.Cut(rest, " ")
		if t, ok := a.tools[name]; !ok || !t.ReadOnly || t.Computer {
			return invalid("Schedules need a configured read-only tool")
		}
	case "/sessions", "/session", "/capture", "/rex":
	default:
		if r.OnlyChanges {
			return invalid("To watch for changes, select a read-only tool or session command")
		}
		if strings.HasPrefix(cmd, "/") && cmd != "/help" && cmd != "/recall" && cmd != "/note" {
			return invalid("This command needs a direct request")
		}
	}
	if r.OnlyChanges && r.Every == 0 {
		return invalid("Set a repeat interval to watch for changes")
	}
	return nil
}

func (a *app) schedule(tx *sql.Tx, now int64) (bool, error) {
	rows, err := tx.Query(`SELECT data, EXISTS (SELECT 1 FROM jobs WHERE routine=records.id AND status IN ('queued','running'))
		FROM records WHERE kind='routine' AND json_extract(data,'$.enabled')=1 AND json_extract(data,'$.due')<=?`, now)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	type scheduled struct {
		routine routine
		active  bool
	}
	var due []scheduled
	for rows.Next() {
		var raw []byte
		var active bool
		if err := rows.Scan(&raw, &active); err != nil {
			return false, err
		}
		var r routine
		if err := json.Unmarshal(raw, &r); err != nil {
			return false, err
		}
		due = append(due, scheduled{r, active})
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	for _, d := range due {
		r := d.routine
		if !d.active {
			s := submit{ID: uniqueID(), BotID: r.BotID, Text: r.Text, Channel: "chat"}
			if r.Call {
				s.Channel = "call"
			}
			if err := a.enqueue(tx, s, r.ID, r.Due, nil); err != nil {
				return false, err
			}
		}
		if r.Every > 0 {
			period := r.Every * 1000
			r.Due += ((now-r.Due)/period + 1) * period
		} else {
			r.Enabled = false
		}
		if err := put(tx, "routine", r.ID, r.BotID, r); err != nil {
			return false, err
		}
	}
	return len(due) > 0, nil
}

func (a *app) claim() (j job, err error) {
	now := a.now().UnixMilli()
	changed := false
	if err = a.write(func(tx *sql.Tx) error {
		var err error
		changed, err = a.schedule(tx, now)
		return err
	}); err != nil {
		return j, err
	}
	if changed {
		a.signal()
	}
	run := uniqueID()
	err = a.write(func(tx *sql.Tx) error {
		return j.scan(tx.QueryRow(`UPDATE jobs SET status='running',run=? WHERE rowid=(
		SELECT rowid FROM jobs WHERE status='queued' AND due<=? AND bot NOT IN
		(SELECT bot FROM jobs WHERE status='running') ORDER BY due,rowid LIMIT 1) RETURNING `+jobFields, run, now))
	})
	return j, err
}

func (a *app) markDispatch(j job) error {
	r, err := a.db.Exec(`UPDATE jobs SET dispatched=1 WHERE id=? AND bot=? AND run=? AND status='running'`, j.ID, j.BotID, j.Run)
	if err != nil {
		return err
	}
	if n, _ := r.RowsAffected(); n == 0 {
		return context.Canceled
	}
	return nil
}

type result struct {
	report   *buildReport
	text     string
	evidence string
	include  bool
	save     func(*sql.Tx) error
}

func (a *app) finish(j job, out result, failure error) error {
	return a.write(func(tx *sql.Tx) error {
		status, reason := "done", ""
		if failure != nil {
			status, reason = "failed", failure.Error()
			out = result{text: reason}
		}
		r, err := tx.Exec(`UPDATE jobs SET status=?,error=? WHERE id=? AND bot=? AND run=? AND status='running'`, status, reason, j.ID, j.BotID, j.Run)
		if err != nil {
			return err
		}
		if n, _ := r.RowsAffected(); n == 0 {
			return nil
		}
		if status == "failed" {
			if err := a.recordInvestigationElapsed(tx, j.ID); err != nil {
				return err
			}
		}
		if out.save != nil {
			if err := out.save(tx); err != nil {
				return err
			}
		}
		if j.RoutineID != "" {
			routine, err := record[routine](tx, "routine", j.RoutineID)
			if err != nil {
				return err
			}
			if routine.OnlyChanges {
				evidence := out.evidence
				if evidence == "" {
					evidence = out.text
				}
				current := fmt.Sprintf("%s:%x", status, sha256.Sum256([]byte(evidence)))
				var last string
				err := tx.QueryRow(`SELECT value FROM observations WHERE routine=?`, routine.ID).Scan(&last)
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				if last == current {
					return nil
				}
				if out.report != nil {
					if _, err := tx.Exec(`INSERT OR REPLACE INTO build_baselines VALUES(?,?)`, routine.ID, out.report.baseline()); err != nil {
						return err
					}
				}
				if _, err = tx.Exec(`INSERT OR REPLACE INTO observations VALUES(?,?)`, routine.ID, current); err != nil {
					return err
				}
				if last == "" && failure == nil {
					return nil
				}
			}
			out.text = routine.Name + "\n" + out.text
		}
		if out.include {
			if _, err = tx.Exec(`UPDATE messages SET context=1 WHERE job=?`, j.ID); err != nil {
				return err
			}
		}
		id := uniqueID()
		_, err = tx.Exec(`INSERT INTO messages VALUES(?,?,?,'assistant',?,?,?,?)`, id, j.ID, j.BotID, out.text, j.Channel, a.now().UnixMilli(), out.include)
		if err == nil && out.report != nil {
			err = a.saveReport(tx, id, j, out.report)
		}
		return err
	})
}

func (a *app) step(parent context.Context) bool {
	j, err := a.claim()
	if errors.Is(err, sql.ErrNoRows) {
		return false
	}
	if err != nil {
		log.Printf("claim: %v", err)
		return false
	}
	ctx, cancel := context.WithTimeout(parent, 4*time.Minute)
	a.mu.Lock()
	a.active[j.Run] = cancel
	a.mu.Unlock()
	defer func() {
		cancel()
		a.mu.Lock()
		delete(a.active, j.Run)
		a.mu.Unlock()
		a.signal()
	}()
	a.signal()
	var status string
	if err = a.db.QueryRow("SELECT status FROM jobs WHERE id=? AND bot=? AND run=?", j.ID, j.BotID, j.Run).Scan(&status); err != nil || status != "running" {
		return true
	}
	out, err := a.execute(ctx, j)
	if parent.Err() != nil {
		return false
	}
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err = a.finish(j, out, err); err != nil {
		log.Printf("finish: %v", err)
		if e := a.finish(j, result{}, errors.New("Could not save this result. Check the task before retrying.")); e != nil {
			log.Printf("record failure: %v", e)
		}
	}
	return true
}

func (a *app) work(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		ch := a.updates()
		if a.step(ctx) {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-ch:
		case <-tick.C:
		}
	}
}
