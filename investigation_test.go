package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const investigationFlow = `{"botId":"marvin","name":"Investigate","investigate":true,"nodes":[{"id":"inspect","botId":"scout","text":"/input inspect_build","after":[]},{"id":"explain","botId":"marvin","text":"/input explain_build","after":["inspect"]}]}`

func installInvestigation(f fixture, raw *string, received *[]string) {
	sourceFixture(f, raw)
	for _, name := range []string{"inspect_build", "explain_build"} {
		f.cfg.RemoteReads[name] = true
		f.tools[name] = tool{Name: name, ReadOnly: true, call: func(ctx context.Context, n string, args json.RawMessage) (string, error) {
			var v struct{ Input string }
			if err := json.Unmarshal(args, &v); err != nil {
				return "", err
			}
			*received = append(*received, v.Input)
			if n == "inspect_build" {
				return "verified-receipt-129", nil
			}
			return "Login timed out in build 83", nil
		}}
	}
}

func offered(t *testing.T, f fixture, id string) []string {
	t.Helper()
	f.turn(id, "marvin", "/compare")
	var requests []string
	for _, m := range f.state().Messages {
		if m.JobID != id || m.Role != "assistant" {
			continue
		}
		var wire struct {
			Answer struct {
				Blocks []struct{ Choices []struct{ ID, FlowID string } }
			}
		}
		data, _ := json.Marshal(m)
		if err := json.Unmarshal(data, &wire); err != nil {
			t.Fatal(err)
		}
		for _, block := range wire.Answer.Blocks {
			for _, c := range block.Choices {
				requests = append(requests, fmt.Sprintf(`{"id":"%s","messageId":"%s","flowId":"%s","botId":"marvin","target":83}`, c.ID, m.ID, c.FlowID))
			}
		}
	}
	return requests
}

func TestInvestigationModelBoundary(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "db"))
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	for i := range f.providers {
		f.providers[i].Available = true
	}
	f.turn("private", "marvin", "/remember private=daisy")
	flow := strings.Replace(investigationFlow, `"scout","text":"/input inspect_build"`, `"marvin","text":"Identify failure"`, 1)
	f.post("flow", flow, 200)
	for _, provider := range []string{"agy", "codex", "opencode"} {
		f.post("bot", `{"id":"marvin","name":"Marvin","provider":"`+provider+`"}`, 200)
		choices := offered(t, f, provider)
		if provider != "opencode" {
			if len(choices) != 0 {
				t.Errorf("%s can run tools outside Marvin", provider)
			}
			continue
		}
		f.tools["private_host"] = tool{Name: "private_host", ReadOnly: true}
		f.generate = func(_ context.Context, _ string, prompt string) (string, error) {
			if strings.Contains(prompt, "daisy") || strings.Contains(prompt, "private_host") || !strings.Contains(prompt, "716") {
				t.Errorf("wrong delegation: %s", prompt)
			}
			return "Login result", nil
		}
		if len(choices) != 1 {
			t.Fatal(choices)
		}
		f.post("investigate", choices[0], 200)
		if !f.step(t.Context()) || len(inputs) != 1 || !strings.Contains(inputs[0], "Login result") {
			t.Fatal(inputs)
		}
	}
	f.cfg.RemoteReads = nil
	if f.inputTool("private_host") {
		t.Fatal("missing allowlist granted access")
	}
}

func TestInvestigationSameNameChoices(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "db"))
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	for _, name := range []string{"Inspect", "Inspect", "Check"} {
		f.post("flow", strings.Replace(investigationFlow, "Investigate", name, 1), 200)
	}
	if choices := offered(t, f, "three"); len(choices) != 3 {
		t.Fatal(choices)
	}
}

func TestInvestigationRetryAcrossRestartAndDeletion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	f.turn("private", "scout", "/remember private=daisy")
	f.post("flow", strings.Replace(investigationFlow, `"investigate":true`, `"investigate":false`, 1), 200)
	if len(offered(t, f, "unmarked")) != 0 {
		t.Fatal("unmarked action")
	}
	flowID := f.post("flow", investigationFlow, 200)
	offers := offered(t, f, "read")
	if len(offers) != 1 {
		t.Fatalf("expected one eligible choice, got %v", offers)
	}
	body := offers[0]
	f.post("investigate", strings.Replace(body, "marvin", "scout", 1), 409)
	f.post("investigate", strings.Replace(body, `"target":83`, `"target":84`, 1), 409)
	f.post("investigate", strings.Replace(body, flowID, "other", 1), 409)
	f.post("investigate", strings.Replace(body, `"target":83`, `"target":83,"command":"/send"`, 1), 400)
	if len(f.state().Jobs) != 3 {
		t.Fatal("forged job")
	}
	id := f.post("investigate", body, 200)
	f.post("message", fmt.Sprintf(`{"id":"%s","botId":"marvin","text":"/help"}`, id), 400)
	f.post("remove", fmt.Sprintf(`{"id":"%s","kind":"flow"}`, flowID), 200)
	f.Close()
	f = start(t, path)
	installInvestigation(f, &raw, &inputs)
	raw = "unavailable"
	if got := f.post("investigate", body, 200); got != id {
		t.Fatal(got)
	}
	if !f.step(t.Context()) || f.step(t.Context()) {
		t.Fatal("wrong job count")
	}
	if len(inputs) != 2 || !strings.Contains(inputs[1], "verified-receipt-129") {
		t.Fatal(inputs)
	}
	for _, v := range inputs {
		for _, need := range []string{"83", "716", "Login"} {
			if !strings.Contains(v, need) {
				t.Fatal(v)
			}
		}
		for _, bad := range []string{"act_", "blocks", "daisy", "/input", "<button"} {
			if strings.Contains(v, bad) {
				t.Fatal(v)
			}
		}
	}
	s := f.state()
	if s.Jobs[0].ID != id || s.Jobs[0].Status != "done" || s.Jobs[0].FlowID != flowID || len(s.Jobs) != 4 {
		t.Fatal(s.Jobs)
	}
	count := 0
	for _, m := range s.Messages {
		if m.JobID == id && m.Role == "assistant" {
			count++
			if m.BotID != "marvin" || m.Text != "Login timed out in build 83" {
				t.Fatal(m)
			}
		}
	}
	if count != 1 {
		t.Fatal(count)
	}
	f.post("investigate", body, 200)
	f.post("investigate", strings.Replace(body, "marvin", "scout", 1), 409)
	if f.step(t.Context()) {
		t.Fatal("replayed run")
	}
}

func TestInvestigationStaleAndIneligible(t *testing.T) {
	for _, kind := range []string{"edit", "delete", "expire", "evidence", "permission", "no-input", "write", "computer", "foreign"} {
		t.Run(kind, func(t *testing.T) {
			f := start(t, filepath.Join(t.TempDir(), "db"))
			raw := pair
			var inputs []string
			installInvestigation(f, &raw, &inputs)
			flow := investigationFlow
			switch kind {
			case "no-input":
				flow = strings.Replace(flow, "/input inspect_build", "/help", 1)
			case "write":
				f.tools["inspect_build"] = tool{Name: "inspect_build"}
			case "computer":
				f.tools["inspect_build"] = tool{Name: "inspect_build", Computer: true, ReadOnly: true}
			case "foreign":
				flow = strings.Replace(flow, "marvin", "scout", 1)
			}
			id := f.post("flow", flow, 200)
			offers := offered(t, f, "r")
			switch kind {
			case "delete":
				f.post("remove", fmt.Sprintf(`{"id":"%s","kind":"flow"}`, id), 200)
			case "edit":
				f.post("flow", `{"id":"`+id+`",`+strings.Replace(flow[1:], "Investigate", "Other", 1), 200)
			case "expire":
				f.now = func() time.Time { return time.Now().Add(48 * time.Hour) }
			case "evidence":
				raw = strings.Replace(pair, "716", "717", 1)
			case "permission":
				delete(f.tools, "inspect_build")
			default:
				if len(offers) != 0 {
					t.Fatal("ineligible offer")
				}
				return
			}
			if len(offers) != 1 {
				t.Fatal(offers)
			}
			r := httptest.NewRequest("POST", "http://127.0.0.1/api/investigate", strings.NewReader(offers[0]))
			r.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			f.ServeHTTP(w, r)
			want := "workflow"
			if kind == "expire" || kind == "evidence" {
				want = "report"
			}
			var problem struct{ Reason string }
			if w.Code != 409 || json.Unmarshal(w.Body.Bytes(), &problem) != nil || problem.Reason != want {
				t.Errorf("want 409 for %s, got %d: %s", want, w.Code, w.Body)
			}
			if len(f.state().Jobs) != 1 || len(inputs) != 0 {
				t.Fatal("started stale action")
			}
		})
	}
}

func TestInvestigationRaceAndCancel(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "db"))
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	f.post("flow", investigationFlow, 200)
	f.post("flow", strings.Replace(investigationFlow, "Investigate", "Check logs", 1), 200)
	offers := offered(t, f, "r")
	if len(offers) != 2 {
		t.Fatal(offers)
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() { f.post("investigate", offers[0], 200) })
	}
	wg.Wait()
	f.post("investigate", offers[1], 409)
	gate, release := make(chan struct{}), make(chan struct{})
	first := f.tools["inspect_build"]
	first.call = func(context.Context, string, json.RawMessage) (string, error) {
		close(gate)
		<-release
		return "late", nil
	}
	f.tools[first.Name] = first
	done := make(chan bool, 1)
	go func() { done <- f.step(t.Context()) }()
	select {
	case <-gate:
	case <-time.After(2 * time.Second):
		t.Fatal("no step started")
	}
	s := f.state()
	id := s.Jobs[0].ID
	wire, _ := json.Marshal(s.Messages)
	if len(s.Jobs) != 2 || !strings.Contains(string(wire), `"progress"`) {
		t.Errorf("missing stored progress: %s", wire)
	}
	f.post("cancel", `{"id":"`+id+`"}`, 200)
	close(release)
	<-done
	s = f.state()
	if s.Jobs[0].Status != "cancelled" || len(s.Messages) != 3 || len(inputs) != 0 {
		t.Fatal(s)
	}
	for i := range 81 {
		f.turn(fmt.Sprintf("later%d", i), "marvin", "/help")
	}
	for _, test := range []struct {
		body    string
		status  int
		foreign bool
	}{{offers[0], 200, false}, {offers[1], 409, false}, {strings.Replace(offers[1], "marvin", "scout", 1), 409, true}} {
		body, foreign := test.body, test.foreign
		req := httptest.NewRequest("POST", "http://127.0.0.1/api/investigate", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		f.ServeHTTP(w, req)
		var got struct{ Investigation *struct{ ID, Status string } }
		if w.Code != test.status || json.Unmarshal(w.Body.Bytes(), &got) != nil || foreign && got.Investigation != nil ||
			!foreign && (got.Investigation == nil || got.Investigation.ID != id || got.Investigation.Status != "cancelled") {
			t.Errorf("historical conflict, foreign=%t: %s", foreign, w.Body.String())
		}
	}
}

func TestInvestigationMalformedHistoryCannotAuthorize(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "db"))
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	f.post("flow", investigationFlow, 200)
	req := offered(t, f, "r")[0]
	for _, bad := range []string{`{"version":99,"blocks":[]}`, `{"version":1,"blocks":[{"kind":"script"}]}`, strings.Repeat("X", 20000)} {
		if _, err := f.db.Exec("UPDATE answers SET detail=?", bad); err != nil {
			t.Fatal(err)
		}
		if m := f.state().Messages[1]; m.Answer != nil || m.Spoken == "" || !strings.Contains(m.Text, "716") {
			t.Fatalf("unsupported detail did not fall back: %s", m.Answer)
		}
		f.post("investigate", req, 409)
	}
}

func TestInvestigationInputFailureAndRevocation(t *testing.T) {
	for _, revoke := range []bool{false, true} {
		f := start(t, filepath.Join(t.TempDir(), "db"))
		raw := pair
		var inputs []string
		installInvestigation(f, &raw, &inputs)
		f.post("flow", investigationFlow, 200)
		req := offered(t, f, "r")[0]
		id := f.post("investigate", req, 200)
		if revoke {
			f.tools["inspect_build"] = tool{Name: "inspect_build", call: func(context.Context, string, json.RawMessage) (string, error) {
				t.Fatal("permission lost")
				return "", nil
			}}
		} else {
			step := f.tools["inspect_build"]
			step.call = func(context.Context, string, json.RawMessage) (string, error) { return "", nil }
			f.tools[step.Name] = step
		}
		f.step(t.Context())
		s := f.state()
		if s.Jobs[0].ID != id || s.Jobs[0].Status != "failed" || len(inputs) != 0 || len(s.Messages) != 4 || strings.Contains(s.Messages[3].Text, "timed out") {
			t.Fatal(s)
		}
	}
}

type investigationView struct {
	ID        string `json:"id"`
	Status    string `json:"status"`
	Progress  string `json:"progress"`
	ElapsedMs *int64 `json:"elapsedMs"`
}

func investigationViewOf(t *testing.T, s state, id string) (investigationView, bool) {
	t.Helper()
	for _, m := range s.Messages {
		if len(m.Investigation) == 0 {
			continue
		}
		var v investigationView
		if err := json.Unmarshal(m.Investigation, &v); err != nil {
			t.Fatal(err)
		}
		if v.ID == id {
			return v, true
		}
	}
	return investigationView{}, false
}

func TestInvestigationElapsedQueuedCancelPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	base := time.UnixMilli(1700000000000)
	now := base
	f.now = func() time.Time { return now }
	f.post("flow", investigationFlow, 200)
	req := offered(t, f, "r")[0]
	now = base.Add(time.Second)
	id := f.post("investigate", req, 200)
	got, ok := investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "queued" || got.ElapsedMs != nil {
		t.Fatalf("ongoing investigation = %+v, found=%t", got, ok)
	}
	now = base.Add(4 * time.Second)
	f.post("cancel", fmt.Sprintf(`{"id":"%s"}`, id), 200)
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "cancelled" || got.ElapsedMs == nil || *got.ElapsedMs != 3000 {
		t.Fatalf("queued cancellation = %+v, found=%t", got, ok)
	}
	now = base.Add(30 * time.Minute)
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.ElapsedMs == nil || *got.ElapsedMs != 3000 {
		t.Fatalf("later poll = %+v, found=%t", got, ok)
	}
	f.Close()
	f = start(t, path)
	now = base.Add(2 * time.Hour)
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "cancelled" || got.ElapsedMs == nil || *got.ElapsedMs != 3000 {
		t.Fatalf("restart = %+v, found=%t", got, ok)
	}
}

func TestInvestigationElapsedRunningCancelIncludesQueue(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	base := time.UnixMilli(1700000000000)
	now := base
	f.now = func() time.Time { return now }
	f.post("flow", investigationFlow, 200)
	req := offered(t, f, "r")[0]
	now = base.Add(time.Second)
	id := f.post("investigate", req, 200)
	gate, release := make(chan struct{}), make(chan struct{})
	step := f.tools["inspect_build"]
	step.call = func(context.Context, string, json.RawMessage) (string, error) {
		close(gate)
		<-release
		return "late", nil
	}
	f.tools[step.Name] = step
	now = base.Add(4 * time.Second)
	done := make(chan bool, 1)
	go func() { done <- f.step(t.Context()) }()
	select {
	case <-gate:
	case <-time.After(2 * time.Second):
		t.Fatal("no step started")
	}
	got, ok := investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "running" || got.ElapsedMs != nil || got.Progress != "Scout · Step 1 of 2" {
		t.Fatalf("ongoing investigation = %+v, found=%t", got, ok)
	}
	now = base.Add(9 * time.Second)
	f.post("cancel", fmt.Sprintf(`{"id":"%s"}`, id), 200)
	close(release)
	<-done
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "cancelled" || got.ElapsedMs == nil || *got.ElapsedMs != 8000 || got.Progress != "Scout · Step 1 of 2" {
		t.Fatalf("running cancellation = %+v, found=%t", got, ok)
	}
	now = base.Add(time.Hour)
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.ElapsedMs == nil || *got.ElapsedMs != 8000 {
		t.Fatalf("later poll = %+v, found=%t", got, ok)
	}
}

func TestInvestigationElapsedFailurePersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	base := time.UnixMilli(1700000000000)
	now := base
	f.now = func() time.Time { return now }
	step := f.tools["inspect_build"]
	step.call = func(context.Context, string, json.RawMessage) (string, error) {
		now = base.Add(7500 * time.Millisecond)
		return "", errors.New("source offline")
	}
	f.tools[step.Name] = step
	f.post("flow", investigationFlow, 200)
	req := offered(t, f, "r")[0]
	now = base.Add(time.Second)
	id := f.post("investigate", req, 200)
	now = base.Add(4 * time.Second)
	if !f.step(t.Context()) {
		t.Fatal("no step")
	}
	got, ok := investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "failed" || got.ElapsedMs == nil || *got.ElapsedMs != 6500 || got.Progress != "Scout · Step 1 of 2" {
		t.Fatalf("failed investigation = %+v, found=%t", got, ok)
	}
	now = base.Add(10 * time.Minute)
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.ElapsedMs == nil || *got.ElapsedMs != 6500 {
		t.Fatalf("later poll = %+v, found=%t", got, ok)
	}
	f.Close()
	f = start(t, path)
	now = base.Add(time.Hour)
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "failed" || got.ElapsedMs == nil || *got.ElapsedMs != 6500 || got.Progress != "Scout · Step 1 of 2" {
		t.Fatalf("restart = %+v, found=%t", got, ok)
	}
}

func TestInvestigationElapsedLegacySchemaAndMissingHistory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	old, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = old.Exec(`CREATE TABLE investigations(message TEXT PRIMARY KEY REFERENCES messages(id), job TEXT UNIQUE REFERENCES jobs(id), progress TEXT DEFAULT '')`); err != nil {
		old.Close()
		t.Fatal(err)
	}
	old.Close()
	f := start(t, path)
	raw := pair
	var inputs []string
	installInvestigation(f, &raw, &inputs)
	base := time.UnixMilli(1700000000000)
	now := base
	f.now = func() time.Time { return now }
	f.post("flow", investigationFlow, 200)
	req := offered(t, f, "r")[0]
	now = base.Add(time.Second)
	legacyID := f.post("investigate", req, 200)
	if _, err := f.db.Exec(`UPDATE jobs SET status='cancelled' WHERE id=?`, legacyID); err != nil {
		t.Fatal(err)
	}
	got, ok := investigationViewOf(t, f.state(), legacyID)
	if !ok || got.Status != "cancelled" || got.ElapsedMs != nil {
		t.Fatalf("historical investigation = %+v, found=%t", got, ok)
	}
	f.Close()
	f = start(t, path)
	installInvestigation(f, &raw, &inputs)
	now = base.Add(time.Minute)
	f.now = func() time.Time { return now }
	got, ok = investigationViewOf(t, f.state(), legacyID)
	if !ok || got.Status != "cancelled" || got.ElapsedMs != nil {
		t.Fatalf("historical after restart = %+v, found=%t", got, ok)
	}
	req = offered(t, f, "r2")[0]
	now = base.Add(2 * time.Minute)
	id := f.post("investigate", req, 200)
	now = base.Add(2*time.Minute + 4500*time.Millisecond)
	f.post("cancel", fmt.Sprintf(`{"id":"%s"}`, id), 200)
	got, ok = investigationViewOf(t, f.state(), id)
	if !ok || got.Status != "cancelled" || got.ElapsedMs == nil || *got.ElapsedMs != 4500 {
		t.Fatalf("new investigation = %+v, found=%t", got, ok)
	}
	got, ok = investigationViewOf(t, f.state(), legacyID)
	if !ok || got.ElapsedMs != nil {
		t.Fatalf("historical changed = %+v, found=%t", got, ok)
	}
}
