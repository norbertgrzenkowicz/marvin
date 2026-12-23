package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

type fixture struct {
	*app
	http.Handler
	t *testing.T
}

func start(t *testing.T, path string) fixture {
	t.Helper()
	a, err := openApp(path, config{DefaultProvider: "local"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	return fixture{a, a.handler(fstest.MapFS{}, nil), t}
}

func (f fixture) post(path, body string, want int) string {
	f.t.Helper()
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/"+path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	f.ServeHTTP(w, r)
	if w.Code != want {
		f.t.Errorf("%s: %d want %d: %s", path, w.Code, want, w.Body.String())
	}
	var result struct{ ID string }
	json.Unmarshal(w.Body.Bytes(), &result)
	return result.ID
}

func (f fixture) state() state {
	f.t.Helper()
	w := httptest.NewRecorder()
	f.ServeHTTP(w, httptest.NewRequest("GET", "http://127.0.0.1/api/state", nil))
	var s state
	if err := json.Unmarshal(w.Body.Bytes(), &s); err != nil {
		f.t.Fatal(err, w.Body.String())
	}
	return s
}

func (f fixture) turn(id, bot, text string) string {
	f.t.Helper()
	body, _ := json.Marshal(submit{ID: id, BotID: bot, Text: text, Channel: "chat"})
	f.post("message", string(body), 200)
	if !f.step(context.Background()) {
		f.t.Fatal("no job")
	}
	msgs := f.state().Messages
	if len(msgs) == 0 || msgs[len(msgs)-1].Role != "assistant" {
		f.t.Fatalf("missing answer: %+v", msgs)
	}
	return msgs[len(msgs)-1].Text
}

func TestCorrectionAndForgetSurviveRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	f.turn("one", "marvin", "/remember reports=once a month")
	f.turn("two", "marvin", "/remember reports=once a week")
	f.Close()
	f = start(t, path)
	if got := f.turn("three", "marvin", "/recall"); !strings.Contains(got, "once a week") || strings.Contains(got, "month") {
		t.Fatal(got)
	}
	if got := f.turn("four", "scout", "/recall"); strings.Contains(got, "week") {
		t.Fatal(got)
	}
	f.turn("five", "marvin", "/forget reports")
	f.Close()
	f = start(t, path)
	if len(f.state().Memories) != 0 {
		t.Fatal("forgotten rule returned")
	}
}

func TestConcurrentRetriesAndCancellation(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	const body = `{"id":"same","botId":"marvin","text":"/help","channel":"voice"}`
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() { f.post("message", body, 200) })
	}
	wg.Wait()
	f.post("message", strings.Replace(body, "/help", "/recall", 1), 409)
	f.post("cancel", `{"id":"same"}`, 200)
	if f.step(t.Context()) {
		t.Fatal("cancelled job still ran")
	}
	s := f.state()
	if len(s.Jobs) != 1 || s.Jobs[0].Status != "cancelled" || len(s.Messages) != 1 {
		t.Fatalf("%+v", s)
	}
}

func TestScheduledReportSurvivesDowntimeOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	f.post("routine", `{"name":"Brief","botId":"scout","text":"/help","due":1,"every":0,"enabled":true,"call":true}`, 200)
	f.Close()
	f = start(t, path)
	if !f.step(t.Context()) || f.step(t.Context()) {
		t.Fatal("wrong number of occurrences")
	}
	f.Close()
	f = start(t, path)
	s := f.state()
	if f.step(t.Context()) || len(s.Messages) != 1 || s.Messages[0].Channel != "call" || s.Messages[0].BotID != "scout" || s.Routines[0].Enabled {
		t.Fatalf("%+v", s)
	}
}

func TestNoLateReplyAfterCancellation(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"opencode"}`, 200)
	in, release := make(chan struct{}), make(chan struct{})
	f.generate = func(context.Context, string, string) (string, error) { close(in); <-release; return "superseded", nil }
	f.post("message", `{"id":"slow","botId":"marvin","text":"read it"}`, 200)
	done := make(chan bool, 1)
	go func() { done <- f.step(t.Context()) }()
	select {
	case <-in:
	case <-time.After(2 * time.Second):
		t.Fatal("worker didn't start")
	}
	f.post("cancel", `{"id":"slow"}`, 200)
	close(release)
	<-done
	s := f.state()
	if len(s.Messages) != 1 || s.Jobs[0].Status != "cancelled" {
		t.Fatalf("%+v", s)
	}
}

func TestWatchSuppressesBaselineAndRepeats(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	observation := "building"
	f.tools["status"] = tool{Name: "status", ReadOnly: true, call: func(context.Context, string, json.RawMessage) (string, error) { return observation, nil }}
	at := time.UnixMilli(1000)
	f.now = func() time.Time { return at }
	f.post("routine", `{"name":"Check","botId":"marvin","text":"/tool status {}","due":1,"every":60,"enabled":true,"onlyChanges":true}`, 200)
	for i, obs := range []string{"building", "building", "approved", "approved"} {
		observation = obs
		if !f.step(t.Context()) {
			t.Fatal("missing check", i)
		}
		at = at.Add(time.Minute)
	}
	s := f.state()
	if len(s.Messages) != 1 || !strings.Contains(s.Messages[0].Text, "approved") {
		t.Fatalf("%+v", s.Messages)
	}
}

func TestFlowValidatesAndThreadsEvidence(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.now = func() time.Time { return time.Unix(100, 0) }
	const flow = `{"name":"Review","botId":"marvin","nodes":[{"id":"report","botId":"marvin","text":"Summarize","after":["read"]},{"id":"read","botId":"scout","text":"Find","after":[]}]}`
	f.post("flow", strings.Replace(flow, `"after":[]`, `"after":["report"]`, 1), 400)
	id := f.post("flow", flow, 200)
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"opencode"}`, 200)
	f.post("bot", `{"id":"scout","name":"Scout","provider":"opencode"}`, 200)
	f.turn("secret", "scout", "/remember private=daisy")
	var inputs []string
	f.generate = func(_ context.Context, _, prompt string) (string, error) {
		inputs = append(inputs, prompt)
		if len(inputs) == 1 {
			return "evidence-792", nil
		}
		return "summary", nil
	}
	f.post("message", `{"id":"chain","botId":"marvin","text":"what changed?","flowId":"`+id+`"}`, 200)
	f.step(t.Context())
	if len(inputs) != 2 || !strings.Contains(inputs[1], "evidence-792") || strings.Contains(inputs[1], "daisy") {
		t.Fatalf("%q", inputs)
	}
	var replies []string
	for _, m := range f.state().Messages {
		if m.JobID == "chain" && m.BotID == "marvin" && m.Role == "assistant" {
			replies = append(replies, m.Text)
		}
	}
	if len(replies) != 1 || replies[0] != "summary" {
		t.Fatal(replies)
	}
}

func TestHTTPBoundary(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.Token = "access"
	srv := httptest.NewServer(f)
	defer srv.Close()
	for _, tc := range []struct {
		token, origin string
		code          int
	}{{"", "", 401}, {"access", "https://elsewhere.test", 403}, {"access", "", 200}} {
		r, _ := http.NewRequest("POST", srv.URL+"/api/message", bytes.NewBufferString(`{"id":"unique","text":"/help","botId":"marvin"}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+tc.token)
		r.Header.Set("Origin", tc.origin)
		resp, err := srv.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != tc.code {
			t.Fatalf("%d: %s", resp.StatusCode, data)
		}
	}
}
