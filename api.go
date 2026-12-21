package main

import (
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
)

type invalid string

func (e invalid) Error() string { return string(e) }

type workflowDependency struct {
	invalid
	id string
}

var conflict = errors.New("This message ID already belongs to a different request")
var staleBotName = errors.New("Bot name changed. Review the current name and confirm again.")
var botInventoryConflict = errors.New("Bot contents changed. Review the current bot and confirm again before deleting it.")
var staleRoutineName = errors.New("This routine changed. Review it before deleting.")
var validID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)
var colorHex = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

func isLocal(host string) bool {
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return host == "localhost" || net.ParseIP(strings.Trim(host, "[]")).IsLoopback()
}

func replyJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func problem(w http.ResponseWriter, e error) {
	var bad invalid
	var dependency workflowDependency
	code := http.StatusBadRequest
	switch {
	case errors.As(e, &dependency):
		replyJSON(w, code, map[string]string{"error": e.Error(), "blockingFlowId": dependency.id})
		return
	case errors.As(e, &bad):
	case errors.Is(e, botInventoryConflict):
		replyJSON(w, http.StatusConflict, map[string]string{"error": e.Error(), "reason": "inventory"})
		return
	case errors.Is(e, conflict), errors.Is(e, flowConflict), errors.Is(e, staleFlowRemoval), errors.Is(e, staleBotName), errors.Is(e, staleRoutineName):
		code = http.StatusConflict
	case errors.Is(e, sql.ErrNoRows):
		code = 404
		e = errors.New("Item not found")
	default:
		log.Printf("request: %v", e)
		code = 500
		e = errors.New("Could not save or load data")
	}
	replyJSON(w, code, map[string]string{"error": e.Error()})
}

func (a *app) handler(assets fs.FS) http.Handler {
	transcribe := localTranscriber()
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(assets))
	mux.HandleFunc("GET /api/events", a.events)
	mux.HandleFunc("GET /api/state", func(w http.ResponseWriter, r *http.Request) {
		s, err := a.snapshot()
		if err != nil {
			problem(w, err)
			return
		}
		s.Whisper = transcribe != nil
		replyJSON(w, 200, s)
	})
	mux.HandleFunc("GET /api/history", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		msgs, err := readMessages(a.db, `WHERE bot=? AND rowid < (SELECT rowid FROM messages WHERE id=? AND bot=?) ORDER BY rowid DESC LIMIT 100`, q.Get("botId"), q.Get("before"), q.Get("botId"))
		if err != nil {
			problem(w, err)
			return
		}
		replyJSON(w, 200, msgs)
	})
	mux.HandleFunc("POST /api/speech", a.speech)
	if transcribe != nil {
		mux.HandleFunc("POST /api/transcribe", transcribe)
	}
	mux.HandleFunc("POST /api/speech/preview", a.speechPreview)
	mux.HandleFunc("POST /api/investigate", a.investigate)
	mux.HandleFunc("POST /api/{action}", a.mutate)
	guard := http.NewCrossOriginProtection()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'; img-src 'self' data:")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-store")
		if a.cfg.Token == "" && !isLocal(r.Host) || guard.Check(r) != nil || r.Header.Get("Sec-Fetch-Site") == "cross-site" && strings.HasPrefix(r.URL.Path, "/api/") {
			replyJSON(w, 403, map[string]string{"error": "Use the Marvin origin"})
			return
		}
		if a.cfg.Token != "" && strings.HasPrefix(r.URL.Path, "/api/") && subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+a.cfg.Token)) != 1 {
			replyJSON(w, 401, map[string]string{"error": "Enter your Marvin token"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func (a *app) events(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	tick := time.NewTicker(20 * time.Second)
	defer tick.Stop()
	event := "data: changed\n\n"
	for {
		next := a.updates()
		if _, err := io.WriteString(w, event); err != nil {
			return
		}
		if http.NewResponseController(w).Flush() != nil {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-tick.C:
			event = ": connected\n\n"
		case <-next:
			event = "data: changed\n\n"
		}
	}
}

func (a *app) mutate(w http.ResponseWriter, r *http.Request) {
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if ct != "application/json" {
		problem(w, invalid("Expected JSON"))
		return
	}
	var data json.RawMessage
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
	if dec.Decode(&data) != nil || dec.Decode(new(any)) != io.EOF || len(data) == 0 || data[0] != '{' {
		problem(w, invalid("Invalid request"))
		return
	}
	var id string
	var cancel []string
	action := r.PathValue("action")
	var revision string
	if action == "flow" {
		revision = uniqueID()
	}
	receipt := make(map[string]any)
	err := a.write(func(tx *sql.Tx) error {
		var err error
		id, cancel, err = a.change(tx, action, data, revision)
		if err == nil && action == "routine" {
			receipt["routine"], err = record[routine](tx, action, id)
		}
		return err
	})
	if err != nil {
		problem(w, err)
		return
	}
	a.mu.Lock()
	for _, run := range cancel {
		if stop := a.active[run]; stop != nil {
			stop()
		}
	}
	a.mu.Unlock()
	a.signal()
	receipt["id"] = id
	if revision != "" {
		receipt["revision"] = revision
	}
	replyJSON(w, 200, receipt)
}

func hasText(v string, n int) bool {
	return len(v) <= n && strings.TrimSpace(v) != "" && !strings.ContainsRune(v, 0)
}

var flowConflict = errors.New("Workflow changed. Review your edits before saving a copy.")
var staleFlowRemoval = errors.New("This workflow changed. Review it before deleting.")

func (a *app) change(tx *sql.Tx, kind string, data json.RawMessage, revision string) (string, []string, error) {
	var req struct {
		ID, Kind, BotID  string
		ExpectedName     json.RawMessage
		ExpectedCounts   json.RawMessage
		ExpectedRevision json.RawMessage
	}
	if json.Unmarshal(data, &req) != nil || req.ID != "" && !validID.MatchString(req.ID) {
		return "", nil, invalid("Invalid ID")
	}
	if kind == "message" {
		var s struct {
			submit
			ExpectedNodes []node `json:"expectedNodes"`
		}
		if json.Unmarshal(data, &s) != nil || !validID.MatchString(s.ID) || strings.HasPrefix(s.ID, "act_") || !hasText(s.Text, 24000) {
			return "", nil, invalid("A message and submission ID are required")
		}
		if s.Channel == "" {
			s.Channel = "chat"
		}
		if !slices.Contains([]string{"chat", "voice", "computer"}, s.Channel) {
			return "", nil, invalid("Unknown channel")
		}
		return s.ID, nil, a.enqueue(tx, s.submit, "", a.now().UnixMilli(), s.ExpectedNodes)
	}
	if kind == "cancel" {
		var run string
		err := tx.QueryRow(`UPDATE jobs SET status='cancelled'
			WHERE id=? AND (?='' OR bot=?) AND status IN ('queued','running') RETURNING run`, req.ID, req.BotID, req.BotID).Scan(&run)
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil, invalid("That task has already stopped")
		}
		if err != nil {
			return "", nil, err
		}
		if err := a.recordInvestigationElapsed(tx, req.ID); err != nil {
			return "", nil, err
		}
		if run == "" {
			return req.ID, nil, nil
		}
		return req.ID, []string{run}, nil
	}
	if kind == "remove" {
		if req.ID == "" {
			return "", nil, invalid("An item ID is required")
		}
		if req.Kind == "bot" || req.Kind == "routine" {
			var expected *string
			if req.ExpectedName != nil && (json.Unmarshal(req.ExpectedName, &expected) != nil || expected == nil) {
				return "", nil, invalid("Expected " + req.Kind + " name must be a string")
			}
			if req.Kind == "bot" {
				return req.ID, nil, removeBot(tx, req.ID, expected, req.ExpectedCounts)
			}
			if expected != nil {
				saved, err := record[routine](tx, "routine", req.ID)
				if err != nil {
					return "", nil, err
				}
				if *expected != saved.Name {
					return "", nil, staleRoutineName
				}
			}
		} else if req.Kind == "flow" {
			var expected *string
			if req.ExpectedRevision != nil && (json.Unmarshal(req.ExpectedRevision, &expected) != nil || expected == nil) {
				return "", nil, invalid("Expected workflow revision must be a string")
			}
			if expected != nil {
				saved, err := record[flow](tx, "flow", req.ID)
				if err != nil {
					return "", nil, err
				}
				if *expected != saved.Revision {
					return "", nil, staleFlowRemoval
				}
			}
		} else if !slices.Contains([]string{"memory", "skill"}, req.Kind) {
			return "", nil, invalid("Unknown item")
		}
		if _, err := tx.Exec(`DELETE FROM records WHERE kind=? AND id=?`, req.Kind, req.ID); err != nil {
			return "", nil, err
		}
		if req.Kind == "routine" {
			ids, err := invalidateRoutine(tx, req.ID)
			return req.ID, ids, err
		}
		return req.ID, nil, nil
	}
	if kind == "placement" {
		var req struct {
			ID        string
			Placement string
		}
		if json.Unmarshal(data, &req) != nil || req.ID == "" {
			return "", nil, invalid("A bot ID is required")
		}
		if req.Placement != "pinned" && req.Placement != "hidden" && req.Placement != "normal" {
			return "", nil, invalid("Unknown placement")
		}
		b, err := record[bot](tx, "bot", req.ID)
		if err != nil {
			return "", nil, err
		}
		if req.Placement == "normal" {
			req.Placement = ""
		}
		b.Placement = req.Placement
		return b.ID, nil, put(tx, "bot", b.ID, b.ID, b)
	}
	id := req.ID
	if id == "" {
		id = uniqueID()
	} else {
		var owner string
		if err := tx.QueryRow(`SELECT bot FROM records WHERE kind=? AND id=?`, kind, id).Scan(&owner); err != nil {
			return "", nil, err
		}
		if kind != "bot" && req.BotID != owner {
			return "", nil, invalid("Owner cannot change")
		}
	}
	if kind == "bot" {
		b := bot{Color: "#b098ff", Language: "en-US", Voice: jacekVoiceID, Speed: 1, Provider: a.cfg.DefaultProvider, Notify: true}
		if req.ID != "" {
			prev, err := record[bot](tx, "bot", id)
			if err != nil {
				return "", nil, err
			}
			b = prev
		}
		placement := b.Placement
		if json.Unmarshal(data, &b) != nil || !hasText(b.Name, 100) || !colorHex.MatchString(b.Color) || len(b.Role) > 4096 || len(b.Voice) > 256 || !a.providerKnown(b.Provider) || b.Speed < 0.6 || b.Speed > 1.6 || b.Language != "pl-PL" && b.Language != "en-US" {
			return "", nil, invalid("Check the bot name, color, language, speed and provider")
		}
		b.ID = id
		b.Placement = placement
		b.Name = strings.TrimSpace(b.Name)
		return id, nil, put(tx, kind, id, id, b)
	}
	if _, err := record[bot](tx, "bot", req.BotID); err != nil {
		return "", nil, err
	}
	switch kind {
	case "memory":
		var m memory
		if json.Unmarshal(data, &m) != nil {
			return "", nil, invalid("Invalid memory")
		}
		m.ID = id
		err := saveMemory(tx, &m)
		return m.ID, nil, err
	case "skill":
		var s skill
		if json.Unmarshal(data, &s) != nil || !hasText(s.Name, 120) || !hasText(s.Text, 6000) {
			return "", nil, invalid("Give this skill a name and instructions")
		}
		s.ID = id
		return id, nil, put(tx, kind, id, s.BotID, s)
	case "routine":
		var x routine
		if json.Unmarshal(data, &x) != nil || !hasText(x.Name, 120) || !hasText(x.Text, 12000) || x.Due <= 0 || x.Due > 253402300799999 || x.Every != 0 && (x.Every < 60 || x.Every > 31536000) {
			return "", nil, invalid("Use a valid time and repeat at most once per minute")
		}
		x.ID = id
		x.Text = strings.TrimSpace(x.Text)
		if err := a.checkRoutine(x); err != nil {
			saved, readErr := record[routine](tx, kind, id)
			if readErr != nil || x.Enabled || x.BotID != saved.BotID || x.Text != saved.Text {
				return "", nil, err
			}
			x = saved
			x.Enabled = false
		}
		ids, err := invalidateRoutine(tx, id)
		if err != nil {
			return "", nil, err
		}
		return id, ids, put(tx, kind, id, x.BotID, x)
	case "flow":
		var edit struct {
			flow
			ExpectedRevision *string `json:"expectedRevision"`
		}
		if json.Unmarshal(data, &edit) != nil || !hasText(edit.Name, 120) {
			return "", nil, invalid("Name your workflow")
		}
		if edit.ExpectedRevision != nil {
			previous, err := record[flow](tx, "flow", id)
			if err != nil {
				return "", nil, err
			}
			if previous.Revision != *edit.ExpectedRevision {
				return "", nil, flowConflict
			}
		}
		f := edit.flow
		if _, err := f.order(); err != nil {
			return "", nil, err
		}
		for i, n := range f.Nodes {
			if _, err := record[bot](tx, "bot", n.BotID); err != nil {
				return "", nil, err
			}
			if n.After == nil {
				f.Nodes[i].After = []string{}
			}
		}
		f.ID = id
		f.Revision = revision
		return id, nil, put(tx, kind, id, f.BotID, f)
	}
	return "", nil, invalid("Unknown action")
}

func invalidateRoutine(tx *sql.Tx, id string) ([]string, error) {
	if id == "" {
		return nil, invalid("A routine ID is required")
	}
	if _, err := tx.Exec(`DELETE FROM build_baselines WHERE routine=?`, id); err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`DELETE FROM observations WHERE routine=?`, id); err != nil {
		return nil, err
	}
	rows, err := tx.Query(`UPDATE jobs SET status='cancelled' WHERE routine=? AND status IN ('queued','running') RETURNING run`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var runs []string
	for rows.Next() {
		var run string
		if err := rows.Scan(&run); err != nil {
			return nil, err
		}
		if run != "" {
			runs = append(runs, run)
		}
	}
	return runs, rows.Err()
}

func saveMemory(tx *sql.Tx, m *memory) error {
	m.Key = strings.TrimSpace(m.Key)
	m.Text = strings.TrimSpace(m.Text)
	if !hasText(m.Key, 120) || !hasText(m.Text, 4000) {
		return invalid("Give the rule a short name and a value")
	}
	memories, err := list[memory](tx, "memory", m.BotID)
	if err != nil {
		return err
	}
	if m.Spoken && m.ID == "" && !openingRule.MatchString(m.Text) {
		for _, item := range memories {
			if item.Spoken && item.Text == m.Text {
				return nil
			}
		}
		base := m.Key
		for i := 2; slices.ContainsFunc(memories, func(x memory) bool { return strings.EqualFold(x.Key, m.Key) }); i++ {
			m.Key = fmt.Sprintf("%s (%d)", base, i)
		}
	}
	for _, item := range memories {
		if strings.EqualFold(m.Key, item.Key) {
			if m.ID != item.ID && slices.ContainsFunc(memories, func(x memory) bool { return x.ID == m.ID }) {
				return invalid("Another rule has that name")
			}
			m.ID = item.ID
		}
	}
	if m.ID == "" {
		m.ID = uniqueID()
	}
	return put(tx, "memory", m.ID, m.BotID, m)
}

func (f flow) order() ([]node, error) {
	if len(f.Nodes) < 1 || len(f.Nodes) > 16 {
		return nil, invalid("Use 1 to 16 steps")
	}
	pending := map[string]bool{}
	for _, n := range f.Nodes {
		if !validID.MatchString(n.ID) || pending[n.ID] || !hasText(n.Text, 4000) {
			return nil, invalid("Each step needs a unique ID and instructions")
		}
		pending[n.ID] = true
	}
	for _, n := range f.Nodes {
		for _, p := range n.After {
			if !pending[p] {
				return nil, invalid(fmt.Sprintf("Missing input for %s", n.ID))
			}
		}
	}
	var ordered []node
	for len(pending) > 0 {
		before := len(pending)
		for _, n := range f.Nodes {
			if pending[n.ID] && !slices.ContainsFunc(n.After, func(id string) bool { return pending[id] }) {
				ordered = append(ordered, n)
				delete(pending, n.ID)
			}
		}
		if len(pending) == before {
			return nil, invalid("A workflow cannot loop back to itself")
		}
	}
	return ordered, nil
}
