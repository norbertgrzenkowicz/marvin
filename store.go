package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

type bot struct {
	ID        string  `json:"id"`
	Name      string  `json:"name"`
	Color     string  `json:"color"`
	Role      string  `json:"role"`
	Language  string  `json:"language"`
	Voice     string  `json:"voice"`
	Speed     float64 `json:"speed"`
	Provider  string  `json:"provider"`
	Notify    bool    `json:"notify"`
	Placement string  `json:"placement,omitempty"`
}

type submit struct {
	ID      string `json:"id"`
	BotID   string `json:"botId"`
	Text    string `json:"text"`
	Channel string `json:"channel"`
	FlowID  string `json:"flowId,omitempty"`
}

type job struct {
	submit
	Progress  string `json:"progress,omitempty"`
	Status    string `json:"status"`
	Error     string `json:"error"`
	At        int64  `json:"at"`
	Due       int64  `json:"due"`
	RoutineID string `json:"routineId,omitempty"`
	Delegate  string `json:"-"`
	Run       string `json:"-"`
}

const delegateAmbiguous = "?"

type message struct {
	Investigation json.RawMessage `json:"investigation,omitempty"`
	Spoken        string          `json:"spoken,omitempty"`
	Answer        json.RawMessage `json:"answer,omitempty"`
	ID            string          `json:"id"`
	BotID         string          `json:"botId"`
	Role          string          `json:"role"`
	Text          string          `json:"text"`
	At            int64           `json:"at"`
	JobID         string          `json:"jobId"`
	Channel       string          `json:"channel"`
}

type memory struct {
	ID     string `json:"id"`
	BotID  string `json:"botId"`
	Key    string `json:"key"`
	Text   string `json:"text"`
	Spoken bool   `json:"spoken,omitempty"`
}

type skill struct {
	ID    string `json:"id"`
	BotID string `json:"botId"`
	Name  string `json:"name"`
	Text  string `json:"text"`
}

type routine struct {
	ID          string `json:"id"`
	BotID       string `json:"botId"`
	Name        string `json:"name"`
	Text        string `json:"text"`
	Due         int64  `json:"due"`
	Every       int64  `json:"every"`
	Enabled     bool   `json:"enabled"`
	Call        bool   `json:"call"`
	OnlyChanges bool   `json:"onlyChanges"`
}

type flow struct {
	Investigate bool   `json:"investigate,omitempty"`
	Revision    string `json:"revision,omitempty"`
	ID          string `json:"id"`
	BotID       string `json:"botId"`
	Name        string `json:"name"`
	Nodes       []node `json:"nodes"`
}

type node struct {
	ID    string   `json:"id"`
	BotID string   `json:"botId"`
	Text  string   `json:"text"`
	After []string `json:"after"`
}

type tool struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	ReadOnly    bool   `json:"readOnly"`
	Computer    bool   `json:"computer"`
	call        func(context.Context, string, json.RawMessage) (string, error)
}

type providerInfo struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Available bool   `json:"available"`
}

type state struct {
	Whisper   bool           `json:"whisper,omitempty"`
	Bots      []bot          `json:"bots"`
	Messages  []message      `json:"messages"`
	Jobs      []job          `json:"jobs"`
	Memories  []memory       `json:"memories"`
	Skills    []skill        `json:"skills"`
	Routines  []routine      `json:"routines"`
	Flows     []flow         `json:"flows"`
	Providers []providerInfo `json:"providers"`
	Tools     []tool         `json:"tools"`
	Jacek     string         `json:"jacek,omitempty"`
}

type config struct {
	ConnectorRevision string
	RemoteReads       map[string]bool
	BuildSources      map[string]string
	Token             string
	DefaultProvider   string
	IVONAJacek        string
	Polly             bool
	AllowOtherVoices  bool
}

type app struct {
	db        *sql.DB
	lock      *os.File
	once      sync.Once
	cfg       config
	now       func() time.Time
	generate  func(context.Context, string, string) (string, error)
	host      func(context.Context, string, string) (string, string, error)
	tools     map[string]tool
	providers []providerInfo
	mu        sync.Mutex
	changed   chan struct{}
	active    map[string]context.CancelFunc
	screen    chan struct{}
	voice     voiceStream
}

func uniqueID() string {
	var b [16]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func canonicalDBPath(path string) (string, bool, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return "", false, err
	}
	if err = os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
		return "", false, err
	}
	if _, err = os.Lstat(abs); err == nil {
		resolved, err := filepath.EvalSymlinks(abs)
		if err != nil {
			return "", false, err
		}
		return resolved, true, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", false, err
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(abs))
	if err != nil {
		return "", false, err
	}
	return filepath.Join(dir, filepath.Base(abs)), false, nil
}

func rejectHardLinks(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok && stat.Nlink > 1 {
		return errors.New("open the database through its original path, not a hard link")
	}
	return nil
}

func openApp(path string, cfg config) (*app, error) {
	path, exists, err := canonicalDBPath(path)
	if err != nil {
		return nil, err
	}
	if exists {
		if err = rejectHardLinks(path); err != nil {
			return nil, err
		}
	}
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("cannot acquire exclusive Marvin database lock: %w", err)
	}
	if !exists {
		file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
		if err != nil && !errors.Is(err, os.ErrExist) {
			lock.Close()
			return nil, err
		}
		if err == nil {
			file.Close()
		}
	}
	if err = rejectHardLinks(path); err != nil {
		lock.Close()
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: path, RawQuery: "_journal_mode=WAL&_foreign_keys=on&_busy_timeout=5000&_synchronous=FULL&_txlock=immediate"}
	db, err := sql.Open("sqlite3", u.String())
	if err != nil {
		lock.Close()
		return nil, err
	}
	db.SetMaxOpenConns(1)
	a := &app{db: db, lock: lock, cfg: cfg, now: time.Now, tools: map[string]tool{}, changed: make(chan struct{}), active: map[string]context.CancelFunc{}, screen: make(chan struct{}, 1)}
	a.providers = []providerInfo{{"opencode", "OpenCode", false}, {"codex", "Codex", false}, {"claude", "Claude Code", false}, {"agy", "Antigravity", false}, {"local", "Local commands", true}}
	if !a.providerKnown(cfg.DefaultProvider) {
		a.Close()
		return nil, errors.New("unknown default provider")
	}
	err = a.write(func(tx *sql.Tx) error {
		_, err := tx.Exec(`
CREATE TABLE IF NOT EXISTS records(kind TEXT, id TEXT, bot TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
CREATE UNIQUE INDEX IF NOT EXISTS memory_keys ON records(bot,lower(json_extract(data,'$.key'))) WHERE kind='memory';
CREATE INDEX IF NOT EXISTS schedules ON records(kind,json_extract(data,'$.due')) WHERE kind='routine';
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, bot TEXT NOT NULL, text TEXT, channel TEXT, flow TEXT, routine TEXT, at INTEGER, due INTEGER, status TEXT, error TEXT DEFAULT '', dispatched INTEGER DEFAULT 0, plan TEXT DEFAULT '', delegate TEXT NOT NULL DEFAULT '', run TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS queue ON jobs(status,due);
CREATE INDEX IF NOT EXISTS by_routine ON jobs(routine,status);
CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, job TEXT, bot TEXT, role TEXT, text TEXT, channel TEXT, at INTEGER, context INTEGER DEFAULT 1, UNIQUE(job,role));
CREATE INDEX IF NOT EXISTS history ON messages(bot,at);
CREATE TABLE IF NOT EXISTS observations(routine TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS build_baselines(routine TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answers(message TEXT PRIMARY KEY REFERENCES messages(id), spoken TEXT NOT NULL, detail TEXT NOT NULL, checksum TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS offers(id TEXT PRIMARY KEY, message TEXT REFERENCES messages(id), flow TEXT, target INTEGER, revision TEXT, evidence TEXT, input TEXT);
CREATE TABLE IF NOT EXISTS investigations(message TEXT PRIMARY KEY REFERENCES messages(id), job TEXT UNIQUE REFERENCES jobs(id), progress TEXT DEFAULT '', elapsed INTEGER);`)
		if err != nil {
			return err
		}
		addedDelegate := false
		for _, field := range []struct{ table, column, definition string }{
			{"jobs", "delegate", `TEXT NOT NULL DEFAULT ''`},
			{"jobs", "run", `TEXT NOT NULL DEFAULT ''`},
			{"investigations", "elapsed", "INTEGER"},
		} {
			var count int
			if err := tx.QueryRow(`SELECT count(*) FROM pragma_table_info(?) WHERE name=?`, field.table, field.column).Scan(&count); err != nil {
				return err
			}
			if count == 0 {
				if _, err := tx.Exec(`ALTER TABLE ` + field.table + ` ADD COLUMN ` + field.column + ` ` + field.definition); err != nil {
					return err
				}
				addedDelegate = addedDelegate || field.column == "delegate"
			}
		}
		_, err = tx.Exec(`UPDATE jobs SET status='queued',run='' WHERE status='running' AND dispatched=0;
UPDATE jobs SET status='failed',error='The service stopped during an action. Check its result before retrying.' WHERE status='running' AND dispatched=1;
INSERT OR IGNORE INTO messages(id,job,bot,role,text,channel,at,context)
 SELECT lower(hex(randomblob(16))),id,bot,'assistant',error,channel,?,0 FROM jobs WHERE status='failed' AND dispatched=1;`, a.now().UnixMilli())
		if err != nil {
			return err
		}
		if addedDelegate {
			if err = backfillDelegates(tx); err != nil {
				return err
			}
		}
		var bots int
		if err := tx.QueryRow(`SELECT count(*) FROM records WHERE kind='bot'`).Scan(&bots); err != nil {
			return err
		}
		if bots == 0 {
			for _, b := range []bot{
				{"marvin", "Marvin", "#ff8766", "Personal assistant", "en-US", jacekVoiceID, 1, cfg.DefaultProvider, true, ""},
				{"scout", "Scout", "#65cdb1", "Research and verification", "en-US", jacekVoiceID, 1, cfg.DefaultProvider, true, ""},
			} {
				if err := put(tx, "bot", b.ID, b.ID, b); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil {
		a.Close()
		return nil, err
	}
	return a, nil
}

func backfillDelegates(tx *sql.Tx) error {
	rows, err := tx.Query(`SELECT id,bot,text,COALESCE(routine,'') FROM jobs WHERE status='queued' AND COALESCE(flow,'')=''`)
	if err != nil {
		return err
	}
	type queued struct{ id, bot, text, routine string }
	var jobs []queued
	for rows.Next() {
		var j queued
		if err := rows.Scan(&j.id, &j.bot, &j.text, &j.routine); err != nil {
			rows.Close()
			return err
		}
		jobs = append(jobs, j)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, j := range jobs {
		delegate, err := delegationTarget(tx, j.bot, j.text, j.routine)
		if err != nil {
			return err
		}
		if delegate != "" {
			if _, err := tx.Exec(`UPDATE jobs SET delegate=? WHERE id=?`, delegate, j.id); err != nil {
				return err
			}
		}
	}
	return nil
}

func (a *app) Close() {
	a.once.Do(func() { a.voice.close(); a.db.Close(); a.lock.Close() })
}

func (a *app) providerKnown(id string) bool {
	return slices.ContainsFunc(a.providers, func(p providerInfo) bool { return p.ID == id })
}

func (a *app) write(fn func(*sql.Tx) error) error {
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *app) signal() {
	a.mu.Lock()
	defer a.mu.Unlock()
	close(a.changed)
	a.changed = make(chan struct{})
}

func (a *app) updates() <-chan struct{} {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.changed
}

type reader interface {
	Query(string, ...any) (*sql.Rows, error)
	QueryRow(string, ...any) *sql.Row
}

func record[T any](db reader, kind, id string) (T, error) {
	var v T
	var raw string
	err := db.QueryRow("SELECT data FROM records WHERE kind=? AND id=?", kind, id).Scan(&raw)
	if err != nil {
		return v, err
	}
	return v, json.Unmarshal([]byte(raw), &v)
}

func list[T any](db reader, kind, owner string) ([]T, error) {
	out := []T{}
	rows, err := db.Query(`SELECT data FROM records WHERE kind=? AND (?='' OR bot=?) ORDER BY rowid`, kind, owner, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var data []byte
		if err := rows.Scan(&data); err != nil {
			return nil, err
		}
		var v T
		if err := json.Unmarshal(data, &v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func put(tx *sql.Tx, kind, id, owner string, v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	r, err := tx.Exec(`INSERT INTO records VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data WHERE bot=excluded.bot`, kind, id, owner, string(raw))
	if err != nil {
		return err
	}
	if n, _ := r.RowsAffected(); n != 1 {
		return invalid("Owner cannot change")
	}
	return nil
}

func checkBotCounts(tx *sql.Tx, id string, raw json.RawMessage) error {
	var expected map[string]*int64
	kinds := [...]string{"memory", "skill", "routine", "flow"}
	if json.Unmarshal(raw, &expected) != nil || len(expected) != len(kinds) {
		return invalid("Expected counts must include memory, skill, routine and flow")
	}
	for _, kind := range kinds {
		if expected[kind] == nil || *expected[kind] < 0 {
			return invalid(fmt.Sprintf("Expected %s count must be a nonnegative integer", kind))
		}
	}
	var actual [len(kinds)]int64
	err := tx.QueryRow(`SELECT count(*) FILTER (WHERE kind='memory'), count(*) FILTER (WHERE kind='skill'),
		count(*) FILTER (WHERE kind='routine'), count(*) FILTER (WHERE kind='flow')
		FROM records WHERE bot=?`, id).Scan(&actual[0], &actual[1], &actual[2], &actual[3])
	if err != nil {
		return err
	}
	for i, kind := range kinds {
		if actual[i] != *expected[kind] {
			return botInventoryConflict
		}
	}
	return nil
}

func removeBot(tx *sql.Tx, id string, expectedName *string, expectedCounts json.RawMessage) error {
	target, err := record[bot](tx, "bot", id)
	if err != nil {
		return err
	}
	if expectedName != nil && *expectedName != target.Name {
		return fmt.Errorf("%w It is now %q.", staleBotName, target.Name)
	}
	if expectedCounts != nil {
		if err := checkBotCounts(tx, id, expectedCounts); err != nil {
			return err
		}
	}
	var bots int
	if err := tx.QueryRow(`SELECT count(*) FROM records WHERE kind='bot'`).Scan(&bots); err != nil {
		return err
	}
	if bots <= 1 {
		return invalid(fmt.Sprintf("Keep at least one bot. Create another bot before deleting %s.", target.Name))
	}
	var owner, workflow string
	err = tx.QueryRow(`SELECT COALESCE(json_extract(b.data,'$.name'),j.bot),COALESCE(json_extract(NULLIF(j.plan,''),'$.name'),'')
		FROM jobs j LEFT JOIN records b ON b.kind='bot' AND b.id=j.bot
		WHERE j.status IN ('queued','running') AND (j.bot=?1 OR j.delegate=?1 OR EXISTS (
			SELECT 1 FROM json_each(NULLIF(j.plan,''),'$.nodes') n WHERE json_extract(n.value,'$.botId')=?1))
		ORDER BY j.rowid LIMIT 1`, id).Scan(&owner, &workflow)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil {
		if workflow != "" {
			workflow = fmt.Sprintf(" in %q", workflow)
		}
		return invalid(fmt.Sprintf("Wait for %s’s active task%s to finish or stop it before deleting %s.", owner, workflow, target.Name))
	}
	var flowID string
	err = tx.QueryRow(`SELECT COALESCE(json_extract(b.data,'$.name'),f.bot),json_extract(f.data,'$.name'),f.id
		FROM records f LEFT JOIN records b ON b.kind='bot' AND b.id=f.bot
		WHERE f.kind='flow' AND f.bot<>?1 AND EXISTS (
			SELECT 1 FROM json_each(f.data,'$.nodes') n WHERE json_extract(n.value,'$.botId')=?1)
		ORDER BY f.rowid LIMIT 1`, id).Scan(&owner, &workflow, &flowID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil {
		return workflowDependency{
			invalid: invalid(fmt.Sprintf("Open %s → Workflows → %q and reassign %s’s steps first.", owner, workflow, target.Name)),
			id:      flowID,
		}
	}
	for _, statement := range []string{
		`DELETE FROM answers WHERE message IN (SELECT id FROM messages WHERE bot=?1)`,
		`DELETE FROM offers WHERE message IN (SELECT id FROM messages WHERE bot=?1)`,
		`DELETE FROM investigations WHERE message IN (SELECT id FROM messages WHERE bot=?1) OR job IN (SELECT id FROM jobs WHERE bot=?1)`,
		`DELETE FROM observations WHERE routine IN (SELECT id FROM records WHERE kind='routine' AND bot=?1)`,
		`DELETE FROM build_baselines WHERE routine IN (SELECT id FROM records WHERE kind='routine' AND bot=?1)`,
		`DELETE FROM messages WHERE bot=?1`,
		`DELETE FROM jobs WHERE bot=?1`,
		`DELETE FROM records WHERE bot=?1`,
	} {
		if _, err := tx.Exec(statement, id); err != nil {
			return err
		}
	}
	return nil
}

func readMessages(db reader, query string, args ...any) ([]message, error) {
	out := []message{}
	rows, err := db.Query(`SELECT id,bot,role,text,at,job,channel,
		COALESCE((SELECT spoken FROM answers WHERE message=messages.id),''),
		COALESCE((SELECT detail FROM answers WHERE message=messages.id),''),
		COALESCE((SELECT checksum FROM answers WHERE message=messages.id),''),
		COALESCE((SELECT json_patch(json_object('id',jobs.id,'status',jobs.status,'progress',i.progress),json_object('elapsedMs',i.elapsed))
		FROM investigations i JOIN jobs ON jobs.id=i.job WHERE i.message=messages.id AND jobs.bot=messages.bot),'')
		FROM messages `+query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var m message
		var detail, checksum, run string
		if err := rows.Scan(&m.ID, &m.BotID, &m.Role, &m.Text, &m.At, &m.JobID, &m.Channel, &m.Spoken, &detail, &checksum, &run); err != nil {
			return nil, err
		}
		if run != "" {
			m.Investigation = json.RawMessage(run)
		}
		if detail != "" && len(detail) <= maxDetail && digest(detail) == checksum && json.Valid([]byte(detail)) {
			m.Answer = json.RawMessage(detail)
		}
		out = append(out, m)
	}
	slices.Reverse(out)
	return out, rows.Err()
}

const jobFields = "id,bot,text,channel,flow,routine,at,due,status,error,COALESCE((SELECT progress FROM investigations WHERE job=jobs.id),''),delegate,run"

func (j *job) scan(row interface{ Scan(...any) error }) error {
	return row.Scan(&j.ID, &j.BotID, &j.Text, &j.Channel, &j.FlowID, &j.RoutineID, &j.At, &j.Due, &j.Status, &j.Error, &j.Progress, &j.Delegate, &j.Run)
}

func (a *app) snapshot() (s state, err error) {
	s.Providers = a.providers
	s.Jacek = a.jacekMode()
	s.Tools = []tool{}
	for _, t := range a.tools {
		s.Tools = append(s.Tools, t)
	}
	slices.SortFunc(s.Tools, func(x, y tool) int { return strings.Compare(x.Name, y.Name) })
	s.Jobs = []job{}
	s.Messages = []message{}
	tx, err := a.db.Begin()
	if err != nil {
		return s, err
	}
	defer tx.Rollback()
	if s.Bots, err = list[bot](tx, "bot", ""); err != nil {
		return s, err
	}
	if s.Memories, err = list[memory](tx, "memory", ""); err != nil {
		return s, err
	}
	if s.Skills, err = list[skill](tx, "skill", ""); err != nil {
		return s, err
	}
	if s.Routines, err = list[routine](tx, "routine", ""); err != nil {
		return s, err
	}
	if s.Flows, err = list[flow](tx, "flow", ""); err != nil {
		return s, err
	}
	for _, b := range s.Bots {
		msgs, e := readMessages(tx, `WHERE bot=? ORDER BY at DESC,rowid DESC LIMIT 100`, b.ID)
		if e != nil {
			return s, e
		}
		s.Messages = append(s.Messages, msgs...)
	}
	slices.SortStableFunc(s.Messages, func(x, y message) int { return int(x.At - y.At) })
	rows, err := tx.Query(`SELECT ` + jobFields + ` FROM jobs WHERE status IN ('queued','running') OR rowid IN (SELECT rowid FROM jobs ORDER BY rowid DESC LIMIT 80) ORDER BY rowid DESC`)
	if err != nil {
		return s, err
	}
	defer rows.Close()
	for rows.Next() {
		var j job
		if err = j.scan(rows); err != nil {
			return s, err
		}
		s.Jobs = append(s.Jobs, j)
	}
	return s, rows.Err()
}
