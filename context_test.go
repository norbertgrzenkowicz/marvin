package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func requestedTurn(t *testing.T, prompt string) modelTurn {
	t.Helper()
	_, payload, ok := strings.Cut(prompt, "\n")
	if !ok {
		t.Fatalf("missing prompt payload: %q", prompt)
	}
	var turn modelTurn
	if err := json.Unmarshal([]byte(payload), &turn); err != nil {
		t.Fatalf("decode prompt: %v", err)
	}
	return turn
}

func TestWatchComparesFullEvidenceAndBoundsDisplay(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	prefix := strings.Repeat("a", 24000)
	observation := prefix + "first"
	f.tools["status"] = tool{Name: "status", ReadOnly: true, call: func(context.Context, string, json.RawMessage) (string, error) {
		return observation, nil
	}}
	at := time.UnixMilli(1000)
	f.now = func() time.Time { return at }
	f.post("routine", `{"name":"Check","botId":"marvin","text":"/tool status {}","due":1,"every":60,"enabled":true,"onlyChanges":true}`, 200)
	run := func(obs string) {
		t.Helper()
		observation = obs
		if !f.step(t.Context()) {
			t.Fatal("missing check")
		}
		at = at.Add(time.Minute)
	}
	run(prefix + "one")
	if got := f.state().Messages; len(got) != 0 {
		t.Fatalf("baseline reported: %+v", got)
	}
	run(prefix + "two")
	msgs := f.state().Messages
	if len(msgs) != 1 {
		t.Fatalf("changed suffix was not reported: %+v", msgs)
	}
	if len(msgs[0].Text) > len("Check\n")+24004 || !strings.HasSuffix(msgs[0].Text, "…") {
		t.Fatalf("display is not bounded: len=%d", len(msgs[0].Text))
	}
	run(prefix + "two")
	if got := f.state().Messages; len(got) != 1 {
		t.Fatalf("identical evidence was reported again: %+v", got)
	}
}

func TestWorkflowJoinPreservesAllInputsIncludingToolPredecessor(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"opencode"}`, 200)
	f.post("bot", `{"id":"scout","name":"Scout","provider":"opencode"}`, 200)
	long := strings.Repeat("t", 24000) + "TOOL-TAIL-88"
	f.tools["evidence"] = tool{Name: "evidence", ReadOnly: true, call: func(context.Context, string, json.RawMessage) (string, error) {
		return long, nil
	}}
	const flow = `{"name":"Join","botId":"marvin","nodes":[{"id":"tool","botId":"marvin","text":"/tool evidence {}","after":[]},{"id":"side","botId":"scout","text":"side step","after":[]},{"id":"join","botId":"marvin","text":"join step","after":["tool","side"]}]}`
	id := f.post("flow", flow, 200)
	f.post("message", `{"id":"chain","botId":"marvin","text":"initial-request-77","channel":"chat","flowId":"`+id+`"}`, 200)
	var prompts []string
	f.generate = func(_ context.Context, _, prompt string) (string, error) {
		prompts = append(prompts, prompt)
		switch requestedTurn(t, prompt).Request {
		case "side step":
			return "second-source-109", nil
		case "join step":
			return "summary", nil
		}
		return "", errors.New("unexpected step")
	}
	if !f.step(t.Context()) {
		t.Fatal("workflow did not run")
	}
	s := f.state()
	if len(s.Jobs) != 1 || s.Jobs[0].Status != "done" {
		t.Fatalf("workflow failed: %+v", s.Jobs)
	}
	if len(prompts) != 2 {
		t.Fatalf("got %d model calls", len(prompts))
	}
	join := prompts[1]
	for _, want := range []string{"initial-request-77", "TOOL-TAIL-88", "second-source-109", long} {
		if !strings.Contains(join, want) {
			t.Fatalf("join is missing input %q", want)
		}
	}
	if last := s.Messages[len(s.Messages)-1]; last.Text != "summary" {
		t.Fatalf("last message: %+v", last)
	}
}

func TestWorkflowJoinFailsExplicitlyWhenInputExceedsBudget(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"opencode"}`, 200)
	long := strings.Repeat("z", 60000)
	f.tools["evidence"] = tool{Name: "evidence", ReadOnly: true, call: func(context.Context, string, json.RawMessage) (string, error) {
		return long, nil
	}}
	const flow = `{"name":"Join","botId":"marvin","nodes":[{"id":"one","botId":"marvin","text":"/tool evidence {}","after":[]},{"id":"two","botId":"marvin","text":"/tool evidence {}","after":[]},{"id":"join","botId":"marvin","text":"join step","after":["one","two"]}]}`
	id := f.post("flow", flow, 200)
	f.post("message", `{"id":"chain","botId":"marvin","text":"start","channel":"chat","flowId":"`+id+`"}`, 200)
	calls := 0
	f.generate = func(context.Context, string, string) (string, error) {
		calls++
		return "summary", nil
	}
	if !f.step(t.Context()) {
		t.Fatal("workflow did not run")
	}
	s := f.state()
	if len(s.Jobs) != 1 || s.Jobs[0].Status != "failed" || calls != 0 {
		t.Fatalf("job=%+v calls=%d", s.Jobs, calls)
	}
	if s.Jobs[0].Error == "" || !strings.Contains(strings.ToLower(s.Jobs[0].Error), "context") {
		t.Fatalf("explicit failure missing: %q", s.Jobs[0].Error)
	}
}

func TestRelativeReminderUsesSubmissionTime(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	base := time.Unix(600000, 0)
	now := base
	f.now = func() time.Time { return now }
	f.post("message", `{"id":"rem","botId":"marvin","text":"/remind 2m Check build","channel":"chat"}`, 200)
	now = base.Add(30 * time.Second)
	if !f.step(t.Context()) {
		t.Fatal("reminder command did not run")
	}
	routines := f.state().Routines
	if len(routines) != 1 || routines[0].Due != base.Add(2*time.Minute).UnixMilli() {
		t.Fatalf("due is not based on submission: %+v", routines)
	}
}

func TestOverdueReminderFiresOnceAcrossRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	base := time.Unix(700000, 0)
	now := base
	f.now = func() time.Time { return now }
	f.post("message", `{"id":"rem","botId":"marvin","text":"/remind 2m Check build","channel":"chat"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("reminder command did not run")
	}
	if got := f.state().Routines; len(got) != 1 || !got[0].Enabled {
		t.Fatalf("routine not saved: %+v", got)
	}
	f.Close()
	f = start(t, path)
	now = base.Add(10 * time.Minute)
	f.now = func() time.Time { return now }
	if !f.step(t.Context()) {
		t.Fatal("overdue reminder did not fire")
	}
	if f.step(t.Context()) {
		t.Fatal("overdue reminder fired twice")
	}
	msgs := f.state().Messages
	if len(msgs) == 0 || !strings.HasSuffix(msgs[len(msgs)-1].Text, "\nCheck build") {
		t.Fatalf("missing reminder: %+v", msgs)
	}
	f.Close()
	f = start(t, path)
	f.now = func() time.Time { return now.Add(time.Hour) }
	if f.step(t.Context()) {
		t.Fatal("overdue reminder fired after restart")
	}
}

func TestHistoryKeepsCompletedPairsOrderedAndIsolated(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"opencode"}`, 200)
	f.post("bot", `{"id":"scout","name":"Scout","provider":"opencode"}`, 200)
	f.post("message", `{"id":"a","botId":"marvin","text":"question A","channel":"chat"}`, 200)
	f.post("message", `{"id":"b","botId":"marvin","text":"question B","channel":"chat"}`, 200)
	var prompts []string
	failing := false
	f.generate = func(_ context.Context, _, prompt string) (string, error) {
		prompts = append(prompts, prompt)
		turn := requestedTurn(t, prompt)
		if failing {
			return "", errors.New("provider down")
		}
		switch turn.Request {
		case "question A":
			return "answer A", nil
		case "question B":
			return "answer B", nil
		case "scout question":
			return "scout answer", nil
		case "question C":
			return "answer C", nil
		}
		return "other", nil
	}
	if !f.step(t.Context()) || !f.step(t.Context()) {
		t.Fatal("queued turns did not run")
	}
	if got := requestedTurn(t, prompts[1]).History; len(got) != 2 || got[0] != "user: question A" || got[1] != "assistant: answer A" {
		t.Fatalf("second queued turn history: %q", got)
	}
	failing = true
	f.post("message", `{"id":"failed","botId":"marvin","text":"failed question","channel":"chat"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("failed turn did not run")
	}
	failing = false
	f.post("message", `{"id":"cancelled","botId":"marvin","text":"cancelled question","channel":"chat"}`, 200)
	f.post("cancel", `{"id":"cancelled"}`, 200)
	if got := f.turn("private", "marvin", "/recall"); got != "No saved rules yet." {
		t.Fatal(got)
	}
	f.turn("scout", "scout", "scout question")
	f.post("message", `{"id":"c","botId":"marvin","text":"question C","channel":"chat"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("third turn did not run")
	}
	last := requestedTurn(t, prompts[len(prompts)-1])
	want := []string{"user: question A", "assistant: answer A", "user: question B", "assistant: answer B"}
	if strings.Join(last.History, "|") != strings.Join(want, "|") {
		t.Fatalf("history=%q want=%q", last.History, want)
	}
	for _, text := range last.History {
		for _, banned := range []string{"failed question", "cancelled question", "/recall", "No saved rules", "scout"} {
			if strings.Contains(text, banned) {
				t.Fatalf("history leaked %q: %q", banned, last.History)
			}
		}
	}
}

func TestHistoryKeepsStandaloneScheduledReportAcrossRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	now := time.UnixMilli(1000)
	f.now = func() time.Time { return now }
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"opencode"}`, 200)
	f.post("bot", `{"id":"scout","name":"Scout","provider":"opencode"}`, 200)
	f.post("routine", `{"name":"Brief","botId":"marvin","text":"scheduled report","due":1,"every":0,"enabled":true,"call":true}`, 200)
	f.post("routine", `{"name":"Scout brief","botId":"scout","text":"scout report","due":1,"every":0,"enabled":true,"call":true}`, 200)
	prompts := map[string]modelTurn{}
	generate := func(_ context.Context, _, prompt string) (string, error) {
		turn := requestedTurn(t, prompt)
		prompts[turn.Request] = turn
		switch turn.Request {
		case "scheduled report":
			return "Release 7301", nil
		case "scout report":
			return "Scout Release 9999", nil
		case "failed question":
			return "", errors.New("provider down")
		case "follow up one":
			return "follow answer", nil
		default:
			return "answer", nil
		}
	}
	f.generate = generate
	if !f.step(t.Context()) || !f.step(t.Context()) {
		t.Fatal("scheduled reports did not run")
	}
	f.Close()
	f = start(t, path)
	now = now.Add(time.Minute)
	f.now = func() time.Time { return now }
	f.generate = generate
	prompts = map[string]modelTurn{}
	f.post("message", `{"id":"failed","botId":"marvin","text":"failed question","channel":"chat"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("failed turn did not run")
	}
	f.post("message", `{"id":"cancelled","botId":"marvin","text":"cancelled question","channel":"chat"}`, 200)
	f.post("cancel", `{"id":"cancelled"}`, 200)
	if got := f.turn("private", "marvin", "/recall"); got != "No saved rules yet." {
		t.Fatal(got)
	}
	f.post("message", `{"id":"follow1","botId":"marvin","text":"follow up one","channel":"chat"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("first follow-up did not run")
	}
	first := prompts["follow up one"].History
	if strings.Join(first, "|") != "assistant: Brief\nRelease 7301" {
		t.Fatalf("follow-up after restart lost scheduled report: %q", first)
	}
	f.post("message", `{"id":"follow2","botId":"marvin","text":"follow up two","channel":"chat"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("second follow-up did not run")
	}
	want := []string{"assistant: Brief\nRelease 7301", "user: follow up one", "assistant: follow answer"}
	if got := prompts["follow up two"].History; strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("combined history=%q want=%q", got, want)
	}
	f.post("message", `{"id":"scout-follow","botId":"scout","text":"scout follow up","channel":"chat"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("scout follow-up did not run")
	}
	scout := prompts["scout follow up"].History
	if strings.Join(scout, "|") != "assistant: Scout brief\nScout Release 9999" {
		t.Fatalf("scout history=%q", scout)
	}
	for _, got := range [][]string{prompts["follow up two"].History, scout} {
		joined := strings.Join(got, "|")
		for _, banned := range []string{"failed question", "cancelled question", "/recall", "No saved rules", "Release 7301\nRelease", "Scout Release 9999\nScout"} {
			if strings.Contains(joined, banned) {
				t.Fatalf("history leaked %q: %q", banned, got)
			}
		}
	}
	if strings.Contains(strings.Join(scout, "|"), "Release 7301") || strings.Contains(strings.Join(prompts["follow up two"].History, "|"), "9999") {
		t.Fatalf("cross-bot history leak: marvin=%q scout=%q", prompts["follow up two"].History, scout)
	}
}
