package main

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDatabaseAliasCannotOpenWhileLocked(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	f.post("message", `{"id":"live","botId":"marvin","text":"/help"}`, 200)
	j, err := f.claim()
	if err != nil || j.ID != "live" || j.Status != "running" {
		t.Fatalf("claim: %+v %v", j, err)
	}
	aliasDir := t.TempDir()
	symlink := filepath.Join(aliasDir, "symlink.db")
	if err := os.Symlink(path, symlink); err != nil {
		t.Fatal(err)
	}
	reject := func(name, openPath string) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			other, err := openApp(openPath, config{DefaultProvider: "local"})
			if err == nil {
				other.Close()
				t.Fatal("opened the same database through an alias")
			}
			var status string
			var dispatched int
			if err := f.db.QueryRow(`SELECT status,dispatched FROM jobs WHERE id='live'`).Scan(&status, &dispatched); err != nil {
				t.Fatal(err)
			}
			if status != "running" || dispatched != 0 {
				t.Fatalf("alias recovery changed a live job: %s dispatched=%d", status, dispatched)
			}
		})
	}
	reject("direct", path)
	reject("symlink", symlink)
	f.Close()
	reopened, err := openApp(symlink, config{DefaultProvider: "local"})
	if err != nil {
		t.Fatalf("reopen via symlink after close: %v", err)
	}
	var status string
	if err := reopened.db.QueryRow(`SELECT status FROM jobs WHERE id='live'`).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "queued" {
		t.Fatalf("reopened symlink did not recover live job: %s", status)
	}
	reopened.Close()
	hardlink := filepath.Join(aliasDir, "hardlink.db")
	if err := os.Link(path, hardlink); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, path string }{{"hardlink", hardlink}, {"original after link", path}} {
		t.Run(tc.name, func(t *testing.T) {
			other, err := openApp(tc.path, config{DefaultProvider: "local"})
			if err == nil {
				other.Close()
				t.Fatal("opened a hard-linked database")
			}
		})
	}
	if _, err := os.Stat(hardlink + ".lock"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("hardlink refusal created a lock file: %v", err)
	}
}

func TestSchedulingSignalReachesLiveSSEOnBusyBot(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	base := time.UnixMilli(1700000012345)
	at := base
	f := start(t, path)
	f.now = func() time.Time { return at }
	f.post("message", `{"id":"busy","botId":"marvin","text":"/help"}`, 200)
	busy, err := f.claim()
	if err != nil || busy.ID != "busy" || busy.Status != "running" {
		t.Fatalf("busy claim: %+v %v", busy, err)
	}
	routineID := f.post("routine", fmt.Sprintf(`{"name":"Once","botId":"marvin","text":"/note report","due":%d,"every":0,"enabled":true}`, base.Add(time.Minute).UnixMilli()), 200)
	at = base.Add(time.Minute)
	srv := httptest.NewServer(f)
	defer srv.Close()
	ctx, cancel := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	events := make(chan string, 4)
	go func() {
		reader := bufio.NewReader(resp.Body)
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			if strings.HasPrefix(line, "data:") {
				select {
				case events <- strings.TrimSpace(line):
				default:
				}
			}
		}
	}()
	waitEvent := func(stage string) {
		t.Helper()
		select {
		case <-events:
		case <-time.After(2 * time.Second):
			t.Fatalf("no SSE event: %s", stage)
		}
	}
	waitEvent("initial")
	if f.step(t.Context()) {
		t.Fatal("claimed work while bot was busy")
	}
	s := f.state()
	var queued, disabled bool
	for _, j := range s.Jobs {
		if j.RoutineID == routineID && j.Status == "queued" {
			queued = true
		}
	}
	for _, r := range s.Routines {
		if r.ID == routineID && !r.Enabled {
			disabled = true
		}
	}
	if !queued || !disabled {
		t.Fatalf("scheduling state missing: queued=%v disabled=%v jobs=%+v routines=%+v", queued, disabled, s.Jobs, s.Routines)
	}
	waitEvent("schedule change")
	ch := f.updates()
	for range 3 {
		if f.step(t.Context()) {
			t.Fatal("idle tick claimed work")
		}
	}
	if f.updates() != ch {
		t.Fatal("idle ticks signaled a change")
	}
	cancel()
}

func TestDowntimeRecoveredOccurrenceCoalesces(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	base := time.UnixMilli(1700000012345)
	at := base
	f := start(t, path)
	f.now = func() time.Time { return at }
	f.post("routine", fmt.Sprintf(`{"name":"Brief","botId":"scout","text":"/note report","due":%d,"every":60,"enabled":true}`, base.UnixMilli()), 200)
	j, err := f.claim()
	if err != nil || j.RoutineID == "" || j.Status != "running" {
		t.Fatalf("claim: %+v %v", j, err)
	}
	f.Close()
	at = base.Add(185 * time.Second)
	f = start(t, path)
	f.now = func() time.Time { return at }
	if !f.step(t.Context()) {
		t.Fatal("recovered occurrence did not run")
	}
	if f.step(t.Context()) {
		t.Fatal("recovered occurrence was repeated with missed intervals")
	}
	s := f.state()
	if len(s.Messages) != 1 || len(s.Jobs) != 1 || s.Jobs[0].Status != "done" {
		t.Fatalf("duplicate recovery: %+v", s)
	}
	wantDue := base.Add(240 * time.Second).UnixMilli()
	if len(s.Routines) != 1 || s.Routines[0].Due != wantDue || !s.Routines[0].Enabled {
		t.Fatalf("routine due=%v want %d enabled=%v", s.Routines, wantDue, len(s.Routines) == 1 && s.Routines[0].Enabled)
	}
}

func TestDowntimeMissedIntervalsRunOnceOnCadence(t *testing.T) {
	base := time.UnixMilli(1700000012345)
	for _, tc := range []struct {
		name     string
		downtime time.Duration
		periods  int
	}{
		{"partial", 125 * time.Second, 3},
		{"boundary", 180 * time.Second, 4},
		{"reported", 185 * time.Second, 4},
		{"many", 305 * time.Second, 6},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "state.db")
			at := base
			f := start(t, path)
			f.now = func() time.Time { return at }
			f.post("routine", fmt.Sprintf(`{"name":"Brief","botId":"scout","text":"/note report","due":%d,"every":60,"enabled":true}`, base.UnixMilli()), 200)
			f.Close()
			at = base.Add(tc.downtime)
			f = start(t, path)
			f.now = func() time.Time { return at }
			if !f.step(t.Context()) {
				t.Fatal("due occurrence did not run")
			}
			if f.step(t.Context()) {
				t.Fatal("missed intervals replayed")
			}
			s := f.state()
			if len(s.Messages) != 1 || len(s.Jobs) != 1 {
				t.Fatalf("want one occurrence: %+v", s)
			}
			wantDue := base.Add(time.Duration(tc.periods) * 60 * time.Second).UnixMilli()
			if len(s.Routines) != 1 || s.Routines[0].Due != wantDue || !s.Routines[0].Enabled {
				t.Fatalf("routine due want %d: %+v", wantDue, s.Routines)
			}
		})
	}
}

func TestSchedulePersistsWhenNoJobClaimed(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	base := time.UnixMilli(1700000012345)
	at := base
	f := start(t, path)
	f.now = func() time.Time { return at }
	f.post("routine", fmt.Sprintf(`{"name":"Brief","botId":"scout","text":"/note report","due":%d,"every":60,"enabled":true}`, base.UnixMilli()), 200)
	j, err := f.claim()
	if err != nil || j.RoutineID == "" {
		t.Fatalf("claim: %+v %v", j, err)
	}
	at = base.Add(185 * time.Second)
	if _, err = f.claim(); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected no claimable job, got %v", err)
	}
	r, err := record[routine](f.db, "routine", j.RoutineID)
	if err != nil {
		t.Fatal(err)
	}
	wantDue := base.Add(240 * time.Second).UnixMilli()
	if r.Due != wantDue || !r.Enabled {
		t.Fatalf("schedule not persisted: due=%d want %d enabled=%v", r.Due, wantDue, r.Enabled)
	}
	if err := f.finish(j, result{text: "report"}, nil); err != nil {
		t.Fatal(err)
	}
	if f.step(t.Context()) {
		t.Fatal("finished recovered occurrence triggered a catch-up report")
	}
	s := f.state()
	if len(s.Jobs) != 1 || len(s.Messages) != 1 {
		t.Fatalf("want only the recovered occurrence: %+v", s)
	}
}

func TestScheduleSurvivesClaimRollback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	base := time.UnixMilli(1700000012345)
	at := base
	f := start(t, path)
	f.now = func() time.Time { return at }
	f.post("routine", fmt.Sprintf(`{"name":"Brief","botId":"scout","text":"/note report","due":%d,"every":60,"enabled":true}`, base.UnixMilli()), 200)
	j, err := f.claim()
	if err != nil || j.RoutineID == "" {
		t.Fatalf("claim: %+v %v", j, err)
	}
	f.post("message", `{"id":"queued","botId":"marvin","text":"/help"}`, 200)
	at = base.Add(185 * time.Second)
	if _, err := f.db.Exec(`CREATE TRIGGER reject_claim BEFORE UPDATE ON jobs WHEN NEW.status='running' BEGIN SELECT RAISE(ABORT,'claim blocked'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.claim(); err == nil {
		t.Fatal("claim should have been rolled back")
	}
	if _, err := f.db.Exec(`DROP TRIGGER reject_claim`); err != nil {
		t.Fatal(err)
	}
	r, err := record[routine](f.db, "routine", j.RoutineID)
	if err != nil {
		t.Fatal(err)
	}
	wantDue := base.Add(240 * time.Second).UnixMilli()
	if r.Due != wantDue || !r.Enabled {
		t.Fatalf("schedule lost on rollback: due=%d want %d enabled=%v", r.Due, wantDue, r.Enabled)
	}
	if err := f.finish(j, result{text: "report"}, nil); err != nil {
		t.Fatal(err)
	}
	next, err := f.claim()
	if err != nil || next.ID != "queued" {
		t.Fatalf("next claim: %+v %v", next, err)
	}
	var count int
	if err := f.db.QueryRow(`SELECT count(*) FROM jobs WHERE routine=?`, j.RoutineID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("routine catch-up job was recreated after rollback: %d", count)
	}
}
