package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func placementPost(t *testing.T, f fixture, body string) (int, string) {
	t.Helper()
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/placement", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	f.ServeHTTP(w, r)
	return w.Code, strings.TrimSpace(w.Body.String())
}

func stateBotsRaw(t *testing.T, f fixture) map[string]map[string]any {
	t.Helper()
	w := httptest.NewRecorder()
	f.ServeHTTP(w, httptest.NewRequest("GET", "http://127.0.0.1/api/state", nil))
	var raw struct {
		Bots []map[string]any `json:"bots"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err, w.Body.String())
	}
	out := map[string]map[string]any{}
	for _, b := range raw.Bots {
		out[b["id"].(string)] = b
	}
	return out
}

func botByID(t *testing.T, s state, id string) bot {
	t.Helper()
	for _, b := range s.Bots {
		if b.ID == id {
			return b
		}
	}
	t.Fatalf("missing bot %q: %+v", id, s.Bots)
	return bot{}
}

func TestBotPlacementStateAndIsolation(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.turn("remember", "scout", "/remember secret=daisy")
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"local"}`, 200)

	if bots := stateBotsRaw(t, f); bots["marvin"]["placement"] != nil || bots["scout"]["placement"] != nil {
		t.Fatalf("normal placement serialized: %v", bots)
	}
	before := f.state()
	beforeMarvin := botByID(t, before, "marvin")
	beforeScout := botByID(t, before, "scout")

	for _, placement := range []string{"hidden", "pinned", "normal"} {
		code, body := placementPost(t, f, fmt.Sprintf(`{"id":"scout","placement":%q}`, placement))
		wantBody := `{"id":"scout"}`
		if code != 200 || body != wantBody {
			t.Fatalf("placement %q: %d %s", placement, code, body)
		}
		after := f.state()
		got := botByID(t, after, "scout")
		wantPlacement := placement
		if placement == "normal" {
			wantPlacement = ""
		}
		if got.Placement != wantPlacement {
			t.Fatalf("placement %q stored as %q", placement, got.Placement)
		}
		got.Placement = beforeScout.Placement
		if got != beforeScout || botByID(t, after, "marvin") != beforeMarvin {
			t.Fatalf("other fields changed: %+v want %+v", got, beforeScout)
		}
		if len(after.Messages) != len(before.Messages) || len(after.Jobs) != len(before.Jobs) || len(after.Memories) != len(before.Memories) || len(after.Skills) != len(before.Skills) || len(after.Routines) != len(before.Routines) || len(after.Flows) != len(before.Flows) {
			t.Fatalf("placement changed unrelated state: %+v", after)
		}
		raw := stateBotsRaw(t, f)["scout"]
		if placement == "normal" {
			if _, ok := raw["placement"]; ok {
				t.Fatalf("normal placement serialized: %v", raw)
			}
		} else if raw["placement"] != placement {
			t.Fatalf("state placement %v want %q", raw["placement"], placement)
		}
	}

	placementPost(t, f, `{"id":"scout","placement":"hidden"}`)
	if got := f.turn("recall", "scout", "/recall"); !strings.Contains(got, "daisy") {
		t.Fatalf("hidden bot lost memory or activity: %q", got)
	}
	if s := f.state(); botByID(t, s, "scout").Placement != "hidden" || len(s.Memories) != 1 {
		t.Fatalf("hidden bot changed memory: %+v", s)
	}
}

func TestBotPlacementValidationAndMissing(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	for _, body := range []string{
		`{"id":"scout","placement":""}`,
		`{"id":"scout","placement":"deleted"}`,
		`{"id":"scout","placement":1}`,
		`{"id":"scout"}`,
		`{"placement":"hidden"}`,
		`{"id":"bad id","placement":"hidden"}`,
	} {
		if code, got := placementPost(t, f, body); code != 400 {
			t.Fatalf("%s: %d want 400: %s", body, code, got)
		}
	}
	if code, got := placementPost(t, f, `{"id":"ghost","placement":"hidden"}`); code != 404 {
		t.Fatalf("missing bot: %d want 404: %s", code, got)
	}
	s := f.state()
	if len(s.Bots) != 2 || botByID(t, s, "scout").Placement != "" || botByID(t, s, "marvin").Placement != "" {
		t.Fatalf("invalid or missing placement mutated bots: %+v", s.Bots)
	}
}

func TestBotPlacementIgnoresStaleEdit(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	placementPost(t, f, `{"id":"scout","placement":"hidden"}`)
	edit := `{"id":"scout","name":"Scout Renamed","color":"#65cdb1","role":"Research","language":"en-US","voice":"ivona:jacek","speed":1,"provider":"local","notify":true,"placement":"normal"}`
	f.post("bot", edit, 200)
	got := botByID(t, f.state(), "scout")
	if got.Placement != "hidden" || got.Name != "Scout Renamed" {
		t.Fatalf("stale edit overrode placement: %+v", got)
	}
	f.post("bot", `{"id":"scout","name":"Scout Again","provider":"local","placement":"pinned"}`, 200)
	if got := botByID(t, f.state(), "scout"); got.Placement != "hidden" || got.Name != "Scout Again" {
		t.Fatalf("edit changed placement: %+v", got)
	}
	created := f.post("bot", `{"name":"New","provider":"local","placement":"pinned"}`, 200)
	if got := botByID(t, f.state(), created); got.Placement != "" {
		t.Fatalf("creation accepted placement: %+v", got)
	}
}

func TestBotPlacementPersistenceAndDeletion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	placementPost(t, f, `{"id":"scout","placement":"pinned"}`)
	f.Close()
	f = start(t, path)
	if got := botByID(t, f.state(), "scout").Placement; got != "pinned" {
		t.Fatalf("placement lost on restart: %q", got)
	}

	placementPost(t, f, `{"id":"scout","placement":"hidden"}`)
	f.removeBot("scout", 200)
	for _, body := range []string{
		`{"id":"scout","placement":"hidden"}`,
		`{"id":"scout","placement":"normal"}`,
	} {
		if code, got := placementPost(t, f, body); code != 404 {
			t.Fatalf("deleted bot placement: %d want 404: %s", code, got)
		}
	}
	f.post("bot", `{"id":"scout","name":"Revived","provider":"local"}`, 404)
	f.post("bot", `{"id":"scout","name":"Revived","provider":"local","placement":"pinned"}`, 404)
	if s := f.state(); len(s.Bots) != 1 || s.Bots[0].ID != "marvin" {
		t.Fatalf("deleted bot revived: %+v", s.Bots)
	}
}
