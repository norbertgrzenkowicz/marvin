package main

import (
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestRoutineReceiptReturnsPersistedRoutine(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.BuildSources = map[string]string{"marvin": "ci"}
	save := func(body string) routine {
		t.Helper()
		r := httptest.NewRequest("POST", "http://127.0.0.1/api/routine", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		f.ServeHTTP(w, r)
		var receipt struct {
			ID      string
			Routine routine
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.ID == "" || receipt.Routine.ID != receipt.ID {
			t.Fatalf("invalid routine receipt: %d %s", w.Code, w.Body.String())
		}
		if saved := f.state().Routines; len(saved) != 1 || saved[0] != receipt.Routine {
			t.Fatalf("receipt %+v does not match stored routine %+v", receipt, saved)
		}
		return receipt.Routine
	}
	created := save(`{"name":"Compare","botId":"marvin","text":"  /compare  ","due":2000,"every":300,"enabled":true,"onlyChanges":true}`)
	if created.Text != "/compare" || !created.Enabled {
		t.Fatalf("expected a normalized, active watch: %+v", created)
	}
	delete(f.cfg.BuildSources, "marvin")
	paused := save(`{"id":"` + created.ID + `","name":"Changed","botId":"marvin","text":"/compare","due":9999,"every":60,"enabled":false,"call":true}`)
	created.Enabled = false
	if paused != created {
		t.Fatalf("pause with missing source changed more than enabled: %+v", paused)
	}
}
