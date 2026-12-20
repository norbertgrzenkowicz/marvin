package main

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func removeRoutineBody(id, expected string) string {
	return fmt.Sprintf(`{"kind":"routine","id":%q,"expectedName":%q}`, id, expected)
}

func TestDeleteRoutineExpectedName(t *testing.T) {
	const conflictMessage = "This routine changed. Review it before deleting."
	t.Run("rename race requires confirmation and leaves state untouched", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		raw := pair
		sourceFixture(f, &raw)
		now := time.Unix(1000, 0)
		f.now = func() time.Time { return now }
		id := f.post("routine", fmt.Sprintf(`{"name":"Nightly check","botId":"marvin","text":"/compare","due":%d,"every":60,"enabled":true,"onlyChanges":true}`, now.UnixMilli()), 200)
		const newName = "Café build"
		f.post("routine", fmt.Sprintf(`{"id":%q,"name":%q,"botId":"marvin","text":"/compare","due":%d,"every":60,"enabled":true,"onlyChanges":true}`, id, newName, now.UnixMilli()), 200)
		if !f.step(t.Context()) {
			t.Fatal("watch did not establish a baseline")
		}
		if f.count(`SELECT count(*) FROM observations WHERE routine=?`, id) != 1 || f.count(`SELECT count(*) FROM build_baselines WHERE routine=?`, id) != 1 {
			t.Fatal("watch baseline was not stored")
		}
		now = now.Add(time.Minute)
		run, err := f.claim()
		if err != nil || run.RoutineID != id || run.Status != "running" {
			t.Fatalf("routine did not start: %+v %v", run, err)
		}
		f.exec(fmt.Sprintf(`INSERT INTO jobs(id,bot,text,channel,flow,routine,at,due,status) VALUES('routine-queued','marvin','/compare','chat','',%q,%d,%d,'queued')`, id, now.UnixMilli(), now.UnixMilli()))
		before := f.state().Routines
		if len(before) != 1 || before[0].Name != newName || !before[0].Enabled || before[0].Due <= now.UnixMilli() {
			t.Fatalf("unexpected watch before removal: %+v", before)
		}
		for _, stale := range []string{"Nightly check", "café build", " Café build", "Café build ", "Cafe\u0301 build"} {
			out := postRemoveJSON(t, f, removeRoutineBody(id, stale), 409)
			if out.Error != conflictMessage {
				t.Fatalf("stale name %q error %q want %q", stale, out.Error, conflictMessage)
			}
			after := f.state()
			if len(after.Routines) != 1 || after.Routines[0] != before[0] {
				t.Fatalf("stale name %q changed routine: %+v", stale, after.Routines)
			}
			if f.count(`SELECT count(*) FROM observations WHERE routine=?`, id) != 1 || f.count(`SELECT count(*) FROM build_baselines WHERE routine=?`, id) != 1 {
				t.Fatalf("stale name %q cleared watch state", stale)
			}
			for _, status := range []string{"queued", "running"} {
				if n := f.count(`SELECT count(*) FROM jobs WHERE routine=? AND status=?`, id, status); n != 1 {
					t.Fatalf("stale name %q changed %s job: %d", stale, status, n)
				}
			}
		}
		out := postRemoveJSON(t, f, removeRoutineBody(id, newName), 200)
		if out.ID != id {
			t.Fatalf("removed %q want %q", out.ID, id)
		}
		if len(f.state().Routines) != 0 || f.count(`SELECT count(*) FROM observations WHERE routine=?`, id) != 0 || f.count(`SELECT count(*) FROM build_baselines WHERE routine=?`, id) != 0 {
			t.Fatal("confirmed removal left routine or watch state")
		}
		if n := f.count(`SELECT count(*) FROM jobs WHERE routine=? AND status='cancelled'`, id); n != 2 {
			t.Fatalf("confirmed removal cancelled %d routine jobs, want 2", n)
		}
		if out := postRemoveJSON(t, f, removeRoutineBody(id, newName), 404); !strings.Contains(strings.ToLower(out.Error), "not found") {
			t.Fatalf("missing routine error %q", out.Error)
		}
	})
	t.Run("omitted expectedName stays compatible", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		id := f.post("routine", `{"name":"Brief","botId":"marvin","text":"/note report","due":1,"every":0,"enabled":true}`, 200)
		out := postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"routine","id":%q}`, id), 200)
		if out.ID != id || len(f.state().Routines) != 0 {
			t.Fatalf("omitted expectedName did not remove routine: %+v %+v", out, f.state().Routines)
		}
	})
	t.Run("malformed supplied name rejected", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		id := f.post("routine", `{"name":"Brief","botId":"marvin","text":"/note report","due":1,"every":0,"enabled":true}`, 200)
		for _, field := range []string{`null`, `true`, `1`, `{}`, `[]`} {
			out := postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"routine","id":%q,"expectedName":%s}`, id, field), 400)
			if !strings.Contains(out.Error, "Expected routine name must be a string") {
				t.Fatalf("expectedName %s error %q", field, out.Error)
			}
			if len(f.state().Routines) != 1 || f.count(`SELECT count(*) FROM records WHERE kind='routine' AND id=?`, id) != 1 {
				t.Fatalf("expectedName %s mutated routine: %+v", field, f.state().Routines)
			}
		}
		if out := postRemoveJSON(t, f, removeRoutineBody(id, ""), 409); out.Error != conflictMessage {
			t.Fatalf("empty expectedName error %q", out.Error)
		}
		if len(f.state().Routines) != 1 {
			t.Fatal("empty expectedName removed routine")
		}
		postRemoveJSON(t, f, removeRoutineBody("ghost", "Brief"), 404)
		postRemoveJSON(t, f, `{"kind":"routine","id":"ghost","expectedName":null}`, 400)
		postRemoveJSON(t, f, removeRoutineBody(id, "Brief"), 200)
	})
}
