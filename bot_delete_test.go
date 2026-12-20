package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type removeResponse struct{ ID, Error, BlockingFlowID, Reason string }

func (f fixture) removeBot(id string, want int) string {
	f.t.Helper()
	return f.requestRemoval(id, want).Error
}

func (f fixture) requestRemoval(id string, want int) removeResponse {
	f.t.Helper()
	out := postRemoveJSON(f.t, f, fmt.Sprintf(`{"kind":"bot","id":%q}`, id), want)
	if want == 200 && out.ID != id {
		f.t.Fatalf("remove bot %q: unexpected ID %q", id, out.ID)
	}
	return out
}

func (f fixture) count(query string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.db.QueryRow(query, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f fixture) exec(query string) {
	f.t.Helper()
	if _, err := f.db.Exec(query); err != nil {
		f.t.Fatal(err)
	}
}

func deleteBotSnapshot(s state, id string) state {
	s.Bots = slices.DeleteFunc(s.Bots, func(b bot) bool { return b.ID != id })
	s.Messages = slices.DeleteFunc(s.Messages, func(m message) bool { return m.BotID != id })
	s.Jobs = slices.DeleteFunc(s.Jobs, func(j job) bool { return j.BotID != id })
	s.Memories = slices.DeleteFunc(s.Memories, func(m memory) bool { return m.BotID != id })
	s.Skills = slices.DeleteFunc(s.Skills, func(k skill) bool { return k.BotID != id })
	s.Routines = slices.DeleteFunc(s.Routines, func(r routine) bool { return r.BotID != id })
	s.Flows = slices.DeleteFunc(s.Flows, func(f flow) bool { return f.BotID != id })
	s.Providers, s.Tools, s.Jacek = nil, nil, ""
	return s
}

func deleteBotCounts(f fixture, id string) []int {
	var counts []int
	for _, query := range []string{
		`SELECT count(*) FROM records WHERE bot=?`,
		`SELECT count(*) FROM jobs WHERE bot=?`,
		`SELECT count(*) FROM messages WHERE bot=?`,
		`SELECT count(*) FROM answers a JOIN messages m ON m.id=a.message WHERE m.bot=?`,
		`SELECT count(*) FROM offers o JOIN messages m ON m.id=o.message WHERE m.bot=?`,
		`SELECT count(*) FROM investigations i JOIN messages m ON m.id=i.message WHERE m.bot=?`,
		`SELECT count(*) FROM observations o JOIN records r ON r.kind='routine' AND r.id=o.routine WHERE r.bot=?`,
		`SELECT count(*) FROM build_baselines b JOIN records r ON r.kind='routine' AND r.id=b.routine WHERE r.bot=?`,
	} {
		counts = append(counts, f.count(query, id))
	}
	for _, query := range []string{
		`SELECT count(*) FROM answers a LEFT JOIN messages m ON m.id=a.message WHERE m.id IS NULL`,
		`SELECT count(*) FROM offers o LEFT JOIN messages m ON m.id=o.message WHERE o.message IS NOT NULL AND m.id IS NULL`,
		`SELECT count(*) FROM investigations i LEFT JOIN messages m ON m.id=i.message LEFT JOIN jobs j ON j.id=i.job WHERE m.id IS NULL OR j.id IS NULL`,
		`SELECT count(*) FROM observations o LEFT JOIN records r ON r.kind='routine' AND r.id=o.routine WHERE r.id IS NULL`,
		`SELECT count(*) FROM build_baselines b LEFT JOIN records r ON r.kind='routine' AND r.id=b.routine WHERE r.id IS NULL`,
	} {
		counts = append(counts, f.count(query))
	}
	return counts
}

func deleteBotClean(t *testing.T, f fixture, id string) {
	t.Helper()
	counts := deleteBotCounts(f, id)
	for i, n := range counts {
		if n != 0 {
			t.Fatalf("count %d remains: %v", i, counts)
		}
	}
}

func checkDeleteBotForeignKeys(t *testing.T, f fixture) {
	t.Helper()
	if f.count(`PRAGMA foreign_keys`) != 1 {
		t.Fatal("foreign keys are not enforced")
	}
	if f.count(`SELECT count(*) FROM pragma_foreign_key_check`) != 0 {
		t.Fatal("foreign key violation")
	}
}

func deleteBotRichFixture(t *testing.T, path string) fixture {
	t.Helper()
	f := start(t, path)
	raw := pair
	sourceFixture(f, &raw)
	f.cfg.BuildSources["scout"] = "pair"
	f.now = func() time.Time { return time.Unix(1000, 0) }
	f.post("flow", `{"name":"Scout inspect","botId":"scout","investigate":true,"nodes":[{"id":"step","botId":"marvin","text":"/input pair","after":[]}]}`, 200)
	f.post("flow", `{"name":"Marvin inspect","botId":"marvin","investigate":true,"nodes":[{"id":"step","botId":"marvin","text":"/input pair","after":[]}]}`, 200)
	f.post("skill", `{"name":"Scout skill","botId":"scout","text":"Watch closely"}`, 200)
	f.post("skill", `{"name":"Marvin skill","botId":"marvin","text":"Stay steady"}`, 200)
	f.post("routine", `{"name":"Scout watch","botId":"scout","text":"/compare","due":1,"every":60,"enabled":true,"onlyChanges":true}`, 200)
	f.post("routine", `{"name":"Marvin watch","botId":"marvin","text":"/compare","due":1,"every":60,"enabled":true,"onlyChanges":true}`, 200)
	for range 2 {
		if !f.step(t.Context()) {
			t.Fatal("watch did not run")
		}
	}
	f.turn("scout-mem", "scout", "/remember secret=daisy")
	f.turn("marvin-mem", "marvin", "/remember public=rose")
	f.turn("scout-report", "scout", "/compare")
	f.turn("marvin-report", "marvin", "/compare")
	var offer, messageID, flowID string
	var target int
	if err := f.db.QueryRow(`SELECT o.id,o.message,o.flow,o.target FROM offers o
		JOIN messages m ON m.id=o.message WHERE m.bot='scout' LIMIT 1`).Scan(&offer, &messageID, &flowID, &target); err != nil {
		t.Fatal(err)
	}
	f.post("investigate", fmt.Sprintf(`{"id":"%s","messageId":"%s","flowId":"%s","botId":"scout","target":%d}`, offer, messageID, flowID, target), 200)
	f.post("cancel", fmt.Sprintf(`{"id":"%s"}`, offer), 200)
	return f
}

func TestDeleteBotGuards(t *testing.T) {
	t.Run("missing active and last bot", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		if msg := f.removeBot("ghost", 404); !strings.Contains(strings.ToLower(msg), "not found") {
			t.Fatalf("missing bot error: %q", msg)
		}
		f.post("message", `{"id":"own","botId":"scout","text":"/help"}`, 200)
		if msg := f.removeBot("scout", 400); !strings.Contains(msg, "Scout") || !strings.Contains(msg, "active task") {
			t.Fatalf("active task error: %q", msg)
		}
		if n := f.count(`SELECT count(*) FROM jobs WHERE id='own'`); n != 1 {
			t.Fatal("guard did not preserve the active job")
		}
		f.post("cancel", `{"id":"own"}`, 200)
		f.removeBot("scout", 200)
		if msg := f.removeBot("marvin", 400); !strings.Contains(msg, "at least one bot") || !strings.Contains(msg, "Marvin") {
			t.Fatalf("last bot error: %q", msg)
		}
		if s := f.state(); len(s.Bots) != 1 || s.Bots[0].ID != "marvin" {
			t.Fatalf("last bot lost: %+v", s.Bots)
		}
		f.removeBot("scout", 404)
	})
	for _, action := range []string{"edited", "removed"} {
		t.Run("delegated plan after workflow "+action, func(t *testing.T) {
			f := start(t, filepath.Join(t.TempDir(), "state.db"))
			flowID := f.post("flow", `{"name":"Review","botId":"scout","nodes":[{"id":"step","botId":"marvin","text":"/help","after":[]}]}`, 200)
			f.post("message", `{"id":"chain","botId":"scout","text":"go","flowId":"`+flowID+`"}`, 200)
			if action == "edited" {
				f.post("flow", `{"id":"`+flowID+`","name":"Later","botId":"scout","nodes":[{"id":"step","botId":"scout","text":"/help","after":[]}]}`, 200)
			} else {
				f.post("remove", fmt.Sprintf(`{"kind":"flow","id":"%s"}`, flowID), 200)
				if j, err := f.claim(); err != nil || j.Status != "running" {
					t.Fatalf("claim: %+v %v", j, err)
				}
			}
			msg := f.removeBot("marvin", 400)
			for _, want := range []string{"Scout", "Review", "Marvin", "active task"} {
				if !strings.Contains(msg, want) {
					t.Fatalf("delegated task error missing %q: %q", want, msg)
				}
			}
			f.post("cancel", `{"id":"chain"}`, 200)
			f.removeBot("marvin", 200)
		})
	}
	t.Run("saved workflow dependency and owned flow", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		flowID := f.post("flow", `{"name":"Review","botId":"scout","nodes":[{"id":"step","botId":"marvin","text":"/help","after":[]}]}`, 200)
		blocked := f.requestRemoval("marvin", 400)
		if blocked.BlockingFlowID != flowID {
			t.Fatalf("wrong workflow for reassignment: got %q want %q", blocked.BlockingFlowID, flowID)
		}
		msg := blocked.Error
		for _, want := range []string{"Scout", "Review", "Marvin"} {
			if !strings.Contains(msg, want) {
				t.Fatalf("saved workflow error missing %q: %q", want, msg)
			}
		}
		f.post("remove", fmt.Sprintf(`{"kind":"flow","id":"%s"}`, flowID), 200)
		flowID = f.post("flow", `{"name":"Owned","botId":"scout","nodes":[{"id":"step","botId":"marvin","text":"/help","after":[]}]}`, 200)
		f.removeBot("scout", 200)
		if n := f.count(`SELECT count(*) FROM records WHERE id=?`, flowID); n != 0 {
			t.Fatal("owned workflow survived its bot")
		}
	})
	t.Run("malformed active plan fails closed", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("message", `{"id":"bad","botId":"scout","text":"/help"}`, 200)
		f.exec(`UPDATE jobs SET plan='{broken' WHERE id='bad'`)
		f.removeBot("scout", 500)
	})
}

func TestDeleteBotIsolationRollbackAndRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := deleteBotRichFixture(t, path)
	tables := func() []int {
		var out []int
		for _, table := range []string{"records", "jobs", "messages", "answers", "offers", "investigations", "observations", "build_baselines"} {
			out = append(out, f.count(`SELECT count(*) FROM `+table))
		}
		return out
	}
	beforeTables := tables()
	f.exec(`CREATE TRIGGER reject_scout_delete BEFORE DELETE ON records WHEN OLD.bot='scout' BEGIN SELECT RAISE(ABORT,'delete blocked'); END`)
	f.removeBot("scout", 500)
	if after := tables(); !reflect.DeepEqual(beforeTables, after) {
		t.Fatalf("rollback left counts %v, want %v", after, beforeTables)
	}
	if len(f.state().Bots) != 2 {
		t.Fatal("bot removed despite rollback")
	}
	checkDeleteBotForeignKeys(t, f)
	f.exec(`DROP TRIGGER reject_scout_delete`)
	counts := deleteBotCounts(f, "scout")
	for i, n := range counts {
		if i < 8 && n == 0 || i >= 8 && n != 0 {
			t.Fatalf("fixture counts %v", counts)
		}
	}
	survivor := deleteBotSnapshot(f.state(), "marvin")
	if len(survivor.Bots) != 1 || len(survivor.Messages) == 0 || len(survivor.Jobs) == 0 || len(survivor.Memories) == 0 || len(survivor.Skills) == 0 || len(survivor.Routines) == 0 || len(survivor.Flows) == 0 {
		t.Fatalf("survivor fixture incomplete: %+v", survivor)
	}
	f.removeBot("scout", 200)
	if after := deleteBotSnapshot(f.state(), "marvin"); !reflect.DeepEqual(survivor, after) {
		t.Fatalf("survivor changed:\n before %+v\n after %+v", survivor, after)
	}
	deleteBotClean(t, f, "scout")
	checkDeleteBotForeignKeys(t, f)
	f.removeBot("scout", 404)
	f.post("message", `{"id":"late","botId":"scout","text":"/help"}`, 404)
	f.post("bot", `{"id":"scout","name":"Scout"}`, 404)
	f.post("flow", `{"name":"Stale","botId":"marvin","nodes":[{"id":"step","botId":"scout","text":"/help","after":[]}]}`, 404)
	f.post("speech", `{"botId":"scout","jobId":"scout-report"}`, 404)

	f.Close()
	f = start(t, path)
	f.now = func() time.Time { return time.Unix(1000, 0) }
	if replayed := deleteBotSnapshot(f.state(), "marvin"); !reflect.DeepEqual(survivor, replayed) {
		t.Fatalf("survivor changed on restart:\n before %+v\n after %+v", survivor, replayed)
	}
	deleteBotClean(t, f, "scout")
	if reply := f.turn("marvin-still-works", "marvin", "/recall"); !strings.Contains(reply, "rose") {
		t.Fatalf("marvin data no longer works: %q", reply)
	}
	custom := f.post("bot", `{"name":"Ada","provider":"local"}`, 200)
	f.removeBot("marvin", 200)
	f.Close()
	f = start(t, path)
	if s := f.state(); len(s.Bots) != 1 || s.Bots[0].ID != custom {
		t.Fatalf("deleted starter returned after restart: %+v", s.Bots)
	}
	if n := f.count(`SELECT count(*) FROM records WHERE bot IN ('marvin','scout')`); n != 0 {
		t.Fatalf("deleted starter records returned: %d", n)
	}
	if msg := f.removeBot(custom, 400); !strings.Contains(msg, "at least one bot") {
		t.Fatalf("last custom bot error: %q", msg)
	}
}

func TestDeleteBotCancelledWorkerCannotResurrect(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	f.post("bot", `{"id":"scout","name":"Scout","provider":"opencode"}`, 200)
	f.post("message", `{"id":"worker","botId":"scout","text":"think"}`, 200)
	started, release := make(chan struct{}), make(chan struct{})
	f.generate = func(context.Context, string, string) (string, error) {
		close(started)
		<-release
		return "late reply", nil
	}
	done := make(chan bool, 1)
	go func() { done <- f.step(t.Context()) }()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not start")
	}
	if msg := f.removeBot("scout", 400); !strings.Contains(msg, "active task") {
		t.Fatalf("running task error: %q", msg)
	}
	f.post("cancel", `{"id":"worker"}`, 200)
	f.removeBot("scout", 200)
	close(release)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not finish")
	}
	check := func(f fixture) {
		t.Helper()
		if s := f.state(); len(s.Bots) != 1 || s.Bots[0].ID != "marvin" || len(s.Jobs) != 0 || len(s.Messages) != 0 {
			t.Fatalf("worker resurrected deleted state: bots=%+v jobs=%+v messages=%+v", s.Bots, s.Jobs, s.Messages)
		}
		deleteBotClean(t, f, "scout")
	}
	check(f)
	f.Close()
	f = start(t, path)
	check(f)
}

func waitTest[T any](t *testing.T, ch <-chan T, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}
func check(t *testing.T, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(format, args...)
	}
}
func setBot(t *testing.T, f fixture, id, name string) {
	t.Helper()
	f.post("bot", fmt.Sprintf(`{"id":%q,"name":%q,"provider":"opencode"}`, id, name), 200)
}
func TestDeleteBotGuardsDirectDelegation(t *testing.T) {
	for _, form := range []struct{ name, text string }{
		{"ask command", "/ask scout /help"}, {"ask alias", "Ask Scout to check the build"},
		{"polish ask", "poproś Scout o sprawdzenie"}, {"polish question", "zapytaj Scout o wynik"},
		{"mention", "@Scout: check the build"},
	} {
		t.Run(form.name, func(t *testing.T) {
			f := start(t, filepath.Join(t.TempDir(), "state.db"))
			f.post("message", fmt.Sprintf(`{"id":"task","botId":"marvin","text":%q}`, form.text), 200)
			msg := f.removeBot("scout", 400)
			check(t, strings.Contains(msg, "Marvin") && strings.Contains(msg, "Scout") && strings.Contains(msg, "active task"), "queued delegation error: %q", msg)
			f.claim()
			msg = f.removeBot("scout", 400)
			check(t, strings.Contains(msg, "Marvin") && strings.Contains(msg, "Scout") && strings.Contains(msg, "active task"), "running delegation error: %q", msg)
			f.post("cancel", `{"id":"task"}`, 200)
			f.removeBot("scout", 200)
		})
	}
	t.Run("routine ask", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("message", `{"id":"busy","botId":"marvin","text":"/help"}`, 200)
		f.claim()
		f.exec(`INSERT INTO records(kind,id,bot,data) VALUES('routine','legacy-routine','marvin','{"id":"legacy-routine","botId":"marvin","name":"Ask","text":"/ask scout /help","due":1,"enabled":true}')`)
		_, err := f.claim()
		check(t, err == sql.ErrNoRows, "schedule routine: %v", err)
		msg := f.removeBot("scout", 400)
		check(t, strings.Contains(msg, "Scout") && strings.Contains(msg, "active task"), "routine delegation error: %q", msg)
	})
}
func TestDeleteBotDelegationSnapshotsTarget(t *testing.T) {
	t.Run("rename and duplicate", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		const original = "Ask Scout to check the build"
		f.post("message", fmt.Sprintf(`{"id":"hand","botId":"marvin","text":%q}`, original), 200)
		check(t, strings.Contains(f.removeBot("scout", 400), "active task"), "queued delegation not protected")
		setBot(t, f, "scout", "Researcher")
		f.post("bot", `{"name":"Scout","provider":"opencode"}`, 200)
		var prompt string
		f.generate = func(_ context.Context, _, p string) (string, error) { prompt = p; return "3 passed", nil }
		check(t, f.step(t.Context()), "delegated job did not run")
		var userText, reply string
		err := f.db.QueryRow(`SELECT (SELECT text FROM messages WHERE job='hand' AND role='user'),(SELECT text FROM messages WHERE job='hand' AND role='assistant')`).Scan(&userText, &reply)
		check(t, err == nil && reply == "Researcher\n3 passed" && userText == original && strings.Contains(prompt, `"bot":"Researcher"`), "wrong delegate: reply=%q user=%q prompt=%s", reply, userText, prompt)
	})
	t.Run("unresolved alias after restart", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "state.db")
		f := start(t, path)
		setBot(t, f, "marvin", "Marvin")
		f.post("message", `{"id":"later","botId":"marvin","text":"Ask Nobody to check the build"}`, 200)
		f.post("bot", `{"name":"Nobody","provider":"opencode"}`, 200)
		f.Close()
		f = start(t, path)
		var prompt string
		f.generate = func(_ context.Context, _, p string) (string, error) { prompt = p; return "model", nil }
		check(t, f.step(t.Context()), "unresolved alias did not run")
		msgs := f.state().Messages
		check(t, len(msgs) > 0 && msgs[len(msgs)-1].Text == "model" && strings.Contains(prompt, `"bot":"Marvin"`) && !strings.Contains(prompt, `"bot":"Nobody"`), "alias reassigned: prompt=%s", prompt)
	})
	t.Run("ambiguous name", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		dupe := f.post("bot", `{"name":"Scout","provider":"opencode"}`, 200)
		f.post("message", `{"id":"amb","botId":"marvin","text":"Ask Scout to check the build"}`, 200)
		f.removeBot(dupe, 200)
		calls := 0
		f.generate = func(context.Context, string, string) (string, error) { calls++; return "reassigned", nil }
		f.step(t.Context())
		var status, reason string
		err := f.db.QueryRow(`SELECT status,error FROM jobs WHERE id='amb'`).Scan(&status, &reason)
		check(t, err == nil && status == "failed" && strings.Contains(reason, "Two bots have this name") && calls == 0, "ambiguous changed target: %q %s %d", status, reason, calls)
	})
}

func TestDeleteBotRecoversQueuedDelegationOnUpgrade(t *testing.T) {
	for _, tc := range []struct {
		name, text, status, want string
		generate                 bool
	}{
		{"queued alias", "Ask Scout to check legacy", "queued", "Researcher\nrecovered", true},
		{"queued ask", "/ask scout /help", "queued", "Researcher\nSave a rule", false},
		{"running alias", "Ask Scout to check legacy", "running", "Researcher\nrecovered", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "state.db")
			f := start(t, path)
			f.post("message", fmt.Sprintf(`{"id":"legacy","botId":"marvin","text":%q}`, tc.text), 200)
			if tc.status == "running" {
				j, err := f.claim()
				check(t, err == nil && j.ID == "legacy", "claim: %+v %v", j, err)
			}
			f.exec(`ALTER TABLE jobs DROP COLUMN delegate; ALTER TABLE jobs DROP COLUMN run`)
			f.Close()
			f = start(t, path)
			setBot(t, f, "scout", "Researcher")
			f.post("bot", `{"name":"Scout","provider":"opencode"}`, 200)
			check(t, strings.Contains(f.removeBot("scout", 400), "active task"), "recovered delegation not protected")
			var prompt string
			f.generate = func(_ context.Context, _, p string) (string, error) { prompt = p; return "recovered", nil }
			check(t, f.step(t.Context()), "recovered job did not run")
			var text, reply string
			err := f.db.QueryRow(`SELECT (SELECT text FROM jobs WHERE id='legacy'),(SELECT text FROM messages WHERE job='legacy' AND role='assistant')`).Scan(&text, &reply)
			check(t, err == nil && text == tc.text && strings.HasPrefix(reply, tc.want) && (!tc.generate || strings.Contains(prompt, `"bot":"Researcher"`)), "recovered delegation text=%q reply=%q prompt=%s", text, reply, prompt)
		})
	}
}

func TestDeleteBotReusedJobIDIsolated(t *testing.T) {
	for _, tc := range []struct {
		name              string
		oldAction, cancel bool
	}{
		{"stale finish", false, false}, {"stale dispatch", true, false}, {"cancellation registry", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := start(t, filepath.Join(t.TempDir(), "state.db"))
			setBot(t, f, "scout", "Scout")
			setBot(t, f, "marvin", "Marvin")
			calls := 0
			text, channel, oldReply := "old work", "chat", "late reply"
			if tc.oldAction {
				text, channel, oldReply = "do action", "computer", `{"tool":"act","args":{}}`
				f.tools["act"] = tool{Name: "act", Description: "act", Computer: true, call: func(context.Context, string, json.RawMessage) (string, error) {
					calls++
					return "acted", nil
				}}
			}
			f.post("message", fmt.Sprintf(`{"id":"shared","botId":"scout","text":%q,"channel":%q}`, text, channel), 200)
			oldStarted, newStarted := make(chan struct{}), make(chan struct{})
			oldRelease, newRelease := make(chan struct{}), make(chan struct{})
			releaseOld, releaseNew := sync.OnceFunc(func() { close(oldRelease) }), sync.OnceFunc(func() { close(newRelease) })
			startOld, startNew := sync.OnceFunc(func() { close(oldStarted) }), sync.OnceFunc(func() { close(newStarted) })
			defer releaseOld()
			defer releaseNew()
			f.generate = func(ctx context.Context, _, prompt string) (string, error) {
				if strings.Contains(prompt, `"bot":"Scout"`) {
					startOld()
					<-oldRelease
					return oldReply, nil
				}
				startNew()
				select {
				case <-ctx.Done():
					return "", ctx.Err()
				case <-newRelease:
					return "new reply", nil
				}
			}
			oldDone := make(chan bool, 1)
			go func() { oldDone <- f.step(t.Context()) }()
			waitTest(t, oldStarted, "old worker")
			f.post("cancel", `{"id":"shared"}`, 200)
			f.removeBot("scout", 200)
			f.post("message", `{"id":"shared","botId":"marvin","text":"new work"}`, 200)
			newDone := make(chan bool, 1)
			go func() { newDone <- f.step(t.Context()) }()
			waitTest(t, newStarted, "new worker")
			releaseOld()
			waitTest(t, oldDone, "old worker finish")
			check(t, !tc.oldAction || calls == 0 && f.count(`SELECT dispatched FROM jobs WHERE id='shared'`) == 0, "stale action leaked: calls=%d", calls)
			if tc.cancel {
				f.post("cancel", `{"id":"shared"}`, 200)
				waitTest(t, newDone, "new worker cancel")
			} else {
				s := f.state()
				check(t, len(s.Bots) == 1 && len(s.Jobs) == 1 && s.Jobs[0].Status == "running" && s.Jobs[0].BotID == "marvin", "stale finish changed reused job: bots=%+v jobs=%+v", s.Bots, s.Jobs)
				for _, m := range s.Messages {
					check(t, m.BotID != "scout" && m.Role != "assistant", "stale finish stored reply: %+v", m)
				}
				releaseNew()
				waitTest(t, newDone, "new worker finish")
				s = f.state()
				check(t, len(s.Jobs) == 1 && s.Jobs[0].Status == "done" && len(s.Messages) == 2 && s.Messages[1].BotID == "marvin" && s.Messages[1].Text == "new reply", "final state: jobs=%+v messages=%+v", s.Jobs, s.Messages)
			}
			s := f.state()
			check(t, len(s.Bots) == 1 && s.Bots[0].ID == "marvin" && (!tc.cancel || len(s.Jobs) == 1 && s.Jobs[0].Status == "cancelled" && len(s.Messages) == 1), "reused job final state: bots=%+v jobs=%+v messages=%+v", s.Bots, s.Jobs, s.Messages)
			deleteBotClean(t, f, "scout")
		})
	}
}

func postRemoveJSON(t *testing.T, f fixture, body string, want int) removeResponse {
	t.Helper()
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/remove", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	f.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("remove %s: %d want %d: %s", body, w.Code, want, w.Body.String())
	}
	var out removeResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("remove %s: %s: %v", body, w.Body.String(), err)
	}
	return out
}

func TestDeleteBotInventoryGuard(t *testing.T) {
	t.Run("zero to one stale counts conflict and fresh counts delete", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		zero := `{"kind":"bot","id":"scout","expectedCounts":{"memory":0,"skill":0,"routine":0,"flow":0}}`
		f.post("memory", `{"botId":"scout","key":"rule","text":"Keep me"}`, 200)
		before := f.state()
		out := postRemoveJSON(t, f, zero, 409)
		if out.Reason != "inventory" {
			t.Fatalf("zero to one inventory reason: %q", out.Reason)
		}
		for _, want := range []string{"review", "confirm"} {
			if !strings.Contains(strings.ToLower(out.Error), want) {
				t.Fatalf("zero to one error missing %q: %q", want, out.Error)
			}
		}
		if after := f.state(); !reflect.DeepEqual(before, after) {
			t.Fatalf("zero to one mismatch mutated state:\n before %+v\n after %+v", before, after)
		}
		postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedCounts":{"memory":1,"skill":0,"routine":0,"flow":0}}`, 200)
		deleteBotClean(t, f, "scout")
	})
	t.Run("stale owned counts conflict with guidance and preserve state", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("memory", `{"botId":"scout","key":"rule","text":"Keep me"}`, 200)
		f.post("skill", `{"name":"Scout skill","botId":"scout","text":"Watch closely"}`, 200)
		f.post("routine", `{"name":"Scout routine","botId":"scout","text":"/note hi","due":1,"every":0,"enabled":false}`, 200)
		f.post("flow", `{"name":"Scout workflow","botId":"scout","nodes":[{"id":"step","botId":"scout","text":"/help","after":[]}]}`, 200)
		before := f.state()
		out := postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedCounts":{"memory":0,"skill":0,"routine":0,"flow":0}}`, 409)
		if out.Reason != "inventory" {
			t.Fatalf("inventory mismatch reason: %q", out.Reason)
		}
		if after := f.state(); !reflect.DeepEqual(before, after) {
			t.Fatalf("inventory mismatch mutated state:\n before %+v\n after %+v", before, after)
		}
		fresh := `{"kind":"bot","id":"scout","expectedCounts":{"memory":1,"skill":1,"routine":1,"flow":1}}`
		postRemoveJSON(t, f, fresh, 200)
		if s := f.state(); len(s.Bots) != 1 || s.Bots[0].ID != "marvin" {
			t.Fatalf("fresh counts did not delete scout: %+v", s.Bots)
		}
		deleteBotClean(t, f, "scout")
	})
	t.Run("same total different kind conflicts", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("skill", `{"name":"Scout skill","botId":"scout","text":"Watch closely"}`, 200)
		before := f.state()
		out := postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedCounts":{"memory":1,"skill":0,"routine":0,"flow":0}}`, 409)
		if out.Reason != "inventory" {
			t.Fatalf("kind mismatch reason: %q", out.Reason)
		}
		if after := f.state(); !reflect.DeepEqual(before, after) {
			t.Fatalf("kind mismatch mutated state:\n before %+v\n after %+v", before, after)
		}
		fresh := `{"kind":"bot","id":"scout","expectedCounts":{"memory":0,"skill":1,"routine":0,"flow":0}}`
		postRemoveJSON(t, f, fresh, 200)
		deleteBotClean(t, f, "scout")
	})
	t.Run("malformed counts rejected untouched", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("memory", `{"botId":"scout","key":"rule","text":"Keep me"}`, 200)
		before := f.state()
		for _, counts := range []string{
			`null`,
			`[]`,
			`"zero"`,
			`{}`,
			`{"memory":0,"skill":0,"routine":0}`,
			`{"memory":0,"skill":0,"routine":0,"flow":0,"extra":0}`,
			`{"memory":null,"skill":0,"routine":0,"flow":0}`,
			`{"memory":-1,"skill":0,"routine":0,"flow":0}`,
			`{"memory":1.0,"skill":0,"routine":0,"flow":0}`,
			`{"memory":1.5,"skill":0,"routine":0,"flow":0}`,
			`{"memory":1e0,"skill":0,"routine":0,"flow":0}`,
			`{"memory":"0","skill":0,"routine":0,"flow":0}`,
			`{"memory":true,"skill":0,"routine":0,"flow":0}`,
			`{"memory":999999999999999999999999999999,"skill":0,"routine":0,"flow":0}`,
			`{"memory":0,"skill":0,"routine":0,"flow":0} trailing`,
		} {
			body := fmt.Sprintf(`{"kind":"bot","id":"scout","expectedCounts":%s}`, counts)
			postRemoveJSON(t, f, body, 400)
			if after := f.state(); !reflect.DeepEqual(before, after) {
				t.Fatalf("malformed counts %s mutated state:\n before %+v\n after %+v", counts, before, after)
			}
		}
		postRemoveJSON(t, f, `{"kind":"bot","id":"ghost","expectedCounts":null}`, 404)
		postRemoveJSON(t, f, `{"kind":"bot","id":"ghost","expectedCounts":{"memory":0,"skill":0,"routine":0,"flow":0}}`, 404)
		fresh := `{"kind":"bot","id":"scout","expectedCounts":{"memory":1,"skill":0,"routine":0,"flow":0}}`
		postRemoveJSON(t, f, fresh, 200)
		deleteBotClean(t, f, "scout")
	})
	t.Run("other owners excluded from counts", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("memory", `{"botId":"marvin","key":"marvin-rule","text":"Keep"}`, 200)
		f.post("skill", `{"name":"Marvin skill","botId":"marvin","text":"Stay steady"}`, 200)
		f.post("routine", `{"name":"Marvin routine","botId":"marvin","text":"/note hi","due":1,"every":0,"enabled":false}`, 200)
		f.post("flow", `{"name":"Marvin workflow","botId":"marvin","nodes":[{"id":"step","botId":"marvin","text":"/help","after":[]}]}`, 200)
		f.post("memory", `{"botId":"scout","key":"scout-rule","text":"Keep"}`, 200)
		before := f.state()
		postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedCounts":{"memory":1,"skill":0,"routine":0,"flow":0}}`, 200)
		if after := deleteBotSnapshot(f.state(), "marvin"); !reflect.DeepEqual(deleteBotSnapshot(before, "marvin"), after) {
			t.Fatalf("other owner's records changed:\n before %+v\n after %+v", deleteBotSnapshot(before, "marvin"), after)
		}
		if len(before.Memories) < 2 || len(before.Skills) != 1 || len(before.Routines) != 1 || len(before.Flows) != 1 {
			t.Fatalf("fixture incomplete: %+v", before)
		}
		deleteBotClean(t, f, "scout")
	})
	t.Run("name mismatch takes precedence over stale counts", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("bot", `{"id":"scout","name":"Researcher","provider":"local"}`, 200)
		f.post("memory", `{"botId":"scout","key":"rule","text":"Keep me"}`, 200)
		before := f.state()
		out := postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedName":"Scout","expectedCounts":{"memory":0,"skill":0,"routine":0,"flow":0}}`, 409)
		if out.Reason != "" || out.BlockingFlowID != "" {
			t.Fatalf("name mismatch changed response: %+v", out)
		}
		for _, want := range []string{"Researcher", "review", "confirm"} {
			if !strings.Contains(strings.ToLower(out.Error), strings.ToLower(want)) {
				t.Fatalf("name mismatch error missing %q: %q", want, out.Error)
			}
		}
		if after := f.state(); !reflect.DeepEqual(before, after) {
			t.Fatalf("name mismatch mutated state:\n before %+v\n after %+v", before, after)
		}
		fresh := `{"kind":"bot","id":"scout","expectedName":"Researcher","expectedCounts":{"memory":1,"skill":0,"routine":0,"flow":0}}`
		postRemoveJSON(t, f, fresh, 200)
		deleteBotClean(t, f, "scout")
	})
}

func TestDeleteBotExpectedName(t *testing.T) {
	t.Run("rename race requires confirmation", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("bot", `{"id":"scout","name":"Scout","provider":"local"}`, 200)
		f.post("bot", `{"id":"scout","name":"Researcher","provider":"local"}`, 200)
		for _, stale := range []string{"Scout", "scout", " Researcher", "Researcher "} {
			out := postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"bot","id":"scout","expectedName":%q}`, stale), 409)
			for _, want := range []string{"Researcher", "review", "confirm"} {
				if !strings.Contains(strings.ToLower(out.Error), strings.ToLower(want)) {
					t.Fatalf("stale name %q error missing %q: %q", stale, want, out.Error)
				}
			}
			if s := f.state(); len(s.Bots) != 2 || f.count(`SELECT count(*) FROM records WHERE kind='bot' AND id='scout'`) != 1 {
				t.Fatalf("stale name %q deleted bot: %+v", stale, s.Bots)
			}
		}
		postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedName":"Researcher"}`, 200)
		if s := f.state(); len(s.Bots) != 1 || s.Bots[0].ID != "marvin" {
			t.Fatalf("confirmed name did not delete: %+v", s.Bots)
		}
		postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedName":"Researcher"}`, 404)
	})
	t.Run("optional omits field backward compatible", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("bot", `{"id":"scout","name":"Scout","provider":"local"}`, 200)
		postRemoveJSON(t, f, `{"kind":"bot","id":"scout"}`, 200)
		if s := f.state(); len(s.Bots) != 1 || s.Bots[0].ID != "marvin" {
			t.Fatalf("omitted expectedName did not delete: %+v", s.Bots)
		}
	})
	t.Run("malformed supplied name rejected", func(t *testing.T) {
		f := start(t, filepath.Join(t.TempDir(), "state.db"))
		f.post("bot", `{"id":"scout","name":"Scout","provider":"local"}`, 200)
		for _, field := range []string{`null`, `true`, `1`, `{}`, `[]`} {
			postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"bot","id":"scout","expectedName":%s}`, field), 400)
			if s := f.state(); len(s.Bots) != 2 || f.count(`SELECT count(*) FROM records WHERE kind='bot' AND id='scout'`) != 1 {
				t.Fatalf("expectedName %s mutated bots: %+v", field, s.Bots)
			}
		}
		postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedName":""}`, 409)
		if s := f.state(); len(s.Bots) != 2 || f.count(`SELECT count(*) FROM records WHERE kind='bot' AND id='scout'`) != 1 {
			t.Fatalf("empty expectedName mutated bots: %+v", s.Bots)
		}
		postRemoveJSON(t, f, `{"kind":"bot","id":"ghost","expectedName":"Ghost"}`, 404)
		postRemoveJSON(t, f, `{"kind":"bot","id":"ghost","expectedName":null}`, 400)
		postRemoveJSON(t, f, `{"kind":"bot","id":"scout","expectedName":"Scout"}`, 200)
	})
}
