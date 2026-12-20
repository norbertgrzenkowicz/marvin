package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const pair = `{"version":1,"scope":"app","checks":["login","checkout","lint"],"before":{"build":82,"run":"701","results":[{"id":"login","label":"Login","passed":true},{"id":"checkout","label":"Checkout","passed":false},{"id":"lint","label":"Lint","passed":true}]},"after":{"build":83,"run":"716","results":[{"id":"checkout","label":"Checkout","passed":true},{"id":"login","label":"Login","passed":false},{"id":"lint","label":"Lint","passed":true}]}}`

func sourceFixture(f fixture, raw *string) {
	f.cfg.BuildSources = map[string]string{"marvin": "pair"}
	f.cfg.RemoteReads = map[string]bool{"pair": true}
	f.tools["pair"] = tool{Name: "pair", ReadOnly: true, call: func(context.Context, string, json.RawMessage) (string, error) { return *raw, nil }}
}

func TestComparisonUpgradesPlainHistory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "plain.db")
	f := start(t, path)
	reply := f.turn("old", "marvin", "/help")
	if _, err := f.db.Exec(`DROP TABLE investigations; DROP TABLE offers; DROP TABLE answers; DROP TABLE build_baselines`); err != nil {
		t.Fatal(err)
	}
	f.Close()
	f = start(t, path)
	raw := pair
	sourceFixture(f, &raw)
	f.turn("new", "marvin", "/compare")
	messages := f.state().Messages
	if len(messages) != 4 || messages[1].Text != reply || messages[1].Spoken != "" || messages[1].Answer != nil || messages[3].Answer == nil {
		t.Fatal(messages)
	}
}

func TestComparisonHistoryAndPlayback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	data := pair
	sourceFixture(f, &data)
	got := f.turn("report", "marvin", "What changed with my builds?")
	for _, s := range []string{"82", "83", "Login", "Checkout", "701", "716"} {
		if !strings.Contains(got, s) || strings.Contains(got, "Lint") {
			t.Fatalf("missing changed evidence %q: %s", s, got)
		}
	}
	f.turn("later", "marvin", "/help")
	before := f.state().Messages[2].ID
	f.Close()
	f = start(t, path)
	w := httptest.NewRecorder()
	f.ServeHTTP(w, httptest.NewRequest("GET", "http://127.0.0.1/api/history?botId=marvin&before="+before, nil))
	var history []struct {
		Text, Spoken string
		Answer       struct {
			Version int
			Blocks  []json.RawMessage
		}
	}
	if err := json.Unmarshal(w.Body.Bytes(), &history); err != nil || len(history) != 2 {
		t.Fatal(w.Body.String())
	}
	m := history[1]
	if m.Text != got || m.Answer.Version != 1 || len(m.Answer.Blocks) != 2 || !strings.Contains(m.Spoken, "83") || strings.Contains(m.Spoken, "716") {
		t.Fatal(w.Body.String())
	}
	adapter := newLocalJacekAdapter(t, speechFixtureWav(speechFixtureSamples()))
	f.cfg.IVONAJacek = adapter.path
	audio := speechPost(f, `{"botId":"marvin","jobId":"report"}`)
	if audio.Code != 200 || audio.Header().Get("X-Marvin-Voice") != "ivona:jacek" ||
		jacekReadFile(t, adapter.stdin) != m.Spoken || len(f.state().Jobs) != 2 {
		t.Fatal("playback did not use only the stored conclusion")
	}
}

func TestComparisonRejectsBadEvidence(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	raw := ""
	sourceFixture(f, &raw)
	for i, invalid := range []string{"", `{}`, strings.Replace(pair, `"version":1`, `"version":2`, 1), strings.Replace(pair, `"passed":true`, `"passed":null`, 1), strings.Replace(pair, `"passed":true`, `"passed":true,"passed":false`, 1), strings.Replace(pair, `"lint"]`, `"lint","extra"]`, 1), strings.Replace(pair, "83", "81", 1), strings.Replace(pair, "716", "701", 1), strings.Replace(pair, `"checks":`, `"failed":8,"checks":`, 1), strings.Replace(pair, "Login", "<script>alert(1)</script>", 1), strings.Replace(pair, "Login", strings.Repeat("L", 70000), 1)} {
		raw = invalid
		reply := f.turn(fmt.Sprint(i), "marvin", "/compare")
		if f.state().Jobs[0].Status != "failed" || !strings.Contains(reply, "verify") || strings.Contains(reply, "script") {
			t.Fatalf("case %d: %s", i, reply)
		}
	}
}

func TestComparisonOverflowAndPlainAnswers(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	raw := pair
	sourceFixture(f, &raw)
	var p buildPair
	if err := json.Unmarshal([]byte(pair), &p); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 32; i++ {
		id := fmt.Sprintf("Check%d", i)
		p.Checks = append(p.Checks, id)
		p.Before.Results = append(p.Before.Results, checkResult{id, id, new(true)})
		p.After.Results = append(p.After.Results, checkResult{id, id, new(false)})
	}
	data, _ := json.Marshal(p)
	raw = string(data)
	f.turn("big", "marvin", "/compare")
	m := f.state().Messages[1]
	if len(m.Answer) > 0 || !strings.Contains(m.Text, "Check31") || !strings.Contains(m.Spoken, "33 newly failing") || len(m.Spoken) > 160 {
		t.Fatal(m)
	}
	f.post("bot", `{"id":"marvin","name":"Marvin","language":"pl-PL"}`, 200)
	raw = pair
	f.turn("pl", "marvin", "Co się zmieniło w moich kompilacjach?")
	if pl := f.state().Messages[3]; !strings.Contains(pl.Spoken, "kompilacji 83") || !strings.Contains(pl.Spoken, "Login") {
		t.Fatal(pl)
	}
	raw = strings.Replace(pair, `"passed":false},{"id":"lint"`, `"passed":true},{"id":"lint"`, 1)
	raw = strings.Replace(raw, `"label":"Login","passed":false`, `"label":"Login","passed":true`, 1)
	f.turn("none", "marvin", "/compare")
	if plain := f.state().Messages[5]; plain.Answer != nil || !strings.Contains(plain.Text, "takie same") {
		t.Fatal(plain)
	}
	f.turn("regular", "marvin", "/help")
	if help := f.state().Messages[7]; help.Spoken != "" || help.Answer != nil {
		t.Fatal(help)
	}
}

func TestComparisonPolishLongNamesDoNotImplyRepairs(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	raw := strings.ReplaceAll(pair, "Login", "Logowanie przez zewnętrznego dostawcę tożsamości")
	sourceFixture(f, &raw)
	f.post("bot", `{"id":"marvin","name":"Marvin","language":"pl-PL"}`, 200)
	f.turn("pl", "marvin", "/compare")
	lead := f.state().Messages[1].Spoken
	if strings.Contains(lead, "napraw") || !strings.Contains(lead, "83") || !strings.Contains(lead, "82") || strings.Count(lead, "jeden") != 2 {
		t.Fatal(lead)
	}
}

func TestComparisonWatchOverlapAndPause(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "db"))
	now := time.Unix(1000, 0)
	f.now = func() time.Time { return now }
	raw := pair
	sourceFixture(f, &raw)
	id := f.post("routine", `{"name":"Builds","botId":"marvin","text":"/compare","due":1,"every":60,"enabled":true,"onlyChanges":true}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("no baseline")
	}
	now = now.Add(time.Minute)
	raw = strings.NewReplacer(`"build":82`, `"build":83`, `"build":83`, `"build":84`, "701", "716", "716", "717").Replace(pair)
	if !f.step(t.Context()) || f.state().Jobs[0].Status != "failed" {
		t.Error("accepted a different outcome for the same build and run")
	}
	delete(f.cfg.BuildSources, "marvin")
	f.post("routine", `{"id":"`+id+`","name":"Builds","botId":"marvin","text":"/compare","due":1,"every":60,"enabled":false,"onlyChanges":true}`, 200)
	now = now.Add(time.Minute)
	if f.step(t.Context()) {
		t.Fatal("ran paused comparison")
	}
}

func TestComparisonWatchSkippedBuilds(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	now := time.Unix(1000, 0)
	f.now = func() time.Time { return now }
	raw := pair
	sourceFixture(f, &raw)
	f.post("routine", `{"name":"Builds","botId":"marvin","text":"/compare","due":1,"every":60,"enabled":true,"onlyChanges":true,"call":true}`, 200)
	run := func(s string, n int) {
		t.Helper()
		raw = s
		if !f.step(t.Context()) || len(f.state().Messages) != n {
			t.Fatalf("expected %d, got %+v", n, f.state().Messages)
		}
		now = now.Add(time.Minute)
	}
	run(pair, 0)
	run(strings.Replace(pair, "716", "rerun", 1), 0)
	same := strings.NewReplacer(`"build":82`, `"build":83`, `"build":83`, `"build":84`, "701", "rerun", "716", "717").Replace(pair)
	same = strings.NewReplacer(`"label":"Login","passed":true`, `"label":"Login","passed":false`, `"label":"Checkout","passed":false`, `"label":"Checkout","passed":true`).Replace(same)
	run(same, 0)
	next := strings.NewReplacer(`"build":82`, `"build":84`, `"build":83`, `"build":85`, "701", "719", "716", "720").Replace(pair)
	run(next, 0)
	fixed := strings.Replace(next, `"label":"Login","passed":false`, `"label":"Login","passed":true`, 1)
	fixed = strings.NewReplacer(`"build":84`, `"build":86`, `"build":85`, `"build":87`, "719", "727", "720", "728").Replace(fixed)
	run(fixed, 1)
	got := f.state().Messages[0].Text
	if !strings.Contains(got, "83") || !strings.Contains(got, "87") || strings.Contains(got, "Checkout") {
		t.Fatal(got)
	}
	run(fixed, 1)
	run("{}", 2)
	run("{}", 2)
	run(fixed, 3)
	if !strings.Contains(f.state().Messages[2].Text, "restored") {
		t.Fatal("recovery not identified")
	}
}
