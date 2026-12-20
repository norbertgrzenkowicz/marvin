package host

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"marvin/internal/cli"
)

const (
	maxCommandRunes = 64 * 1024
	maxMessageRunes = 16 * 1024
	maxErrorRunes   = 300
	maxOutputRunes  = 4000
	maxIDListRunes  = 24000
	maxJSONBytes    = 4 * 1024 * 1024
	maxStderrBytes  = 16 * 1024
	maxCaptureBytes = 64 * 1024
	cliTimeout      = 15 * time.Second
	cliWaitDelay    = 500 * time.Millisecond
)

var (
	opencodeSessionIDRe = regexp.MustCompile(`^ses_[A-Za-z0-9][A-Za-z0-9_-]{3,63}$`)
	rexBlockIDRe        = regexp.MustCompile(`^block:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	rexSessionArgRe     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:._-]{2,127}$`)

	ansiRe         = regexp.MustCompile("\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|[@-_])")
	urlCredRe      = regexp.MustCompile(`(https?://)[^/\s:@]+:[^/\s@]+@`)
	bearerRe       = regexp.MustCompile(`(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]+`)
	jwtRe          = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)
	knownTokenRe   = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|rk-[A-Za-z0-9_-]{8,}|pk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`)
	secretAssignRe = regexp.MustCompile(`(?i)\b(authorization|proxy-authorization|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|credential)s?["']?\s*[:=]\s*["']?[^\s"',;]+`)
)

func Commands() []string {
	return []string{
		"/sessions [ids] - show recent OpenCode work in this project; add ids for session IDs",
		"/session <sessionID> - show status and latest message for an allowlisted OpenCode session (requires MARVIN_SESSIONS)",
		"/message <sessionID> <text> - send a message to an allowlisted OpenCode session (requires MARVIN_SESSIONS)",
		"/rex [ids] - show panes by Rex workspace; add ids for block IDs",
		"/capture <blockID> - read a Marvin terminal or a block in MARVIN_BLOCKS",
		"/send <blockID> <text> - send text and Enter to a Marvin terminal or a block in MARVIN_BLOCKS",
		"/terminal <label> - open a terminal in MARVIN_REX_SESSION",
		"/close <blockID> - close a terminal opened by this Marvin process",
	}
}

func Run(ctx context.Context, command string) (string, error) {
	text, _, err := Chat(ctx, command, "en-US")
	return text, err
}

func Chat(ctx context.Context, command, language string) (string, string, error) {
	if len([]rune(command)) > maxCommandRunes {
		return "", "", boundError(fmt.Sprintf("command too long (max %d characters)", maxCommandRunes))
	}
	cmd, rest := nextField(command)
	if cmd == "" {
		return "", "", boundError("empty command; try /sessions or /rex")
	}
	name := strings.TrimPrefix(cmd, "/")
	if name == "sessions" || name == "rex" {
		mode := strings.TrimSpace(rest)
		if mode != "" && mode != "ids" {
			return "", "", boundError("usage: /" + name + " [ids]")
		}
		list := listSessions
		if name == "rex" {
			list = listRexBlocks
		}
		view, err := list(ctx, locale(language))
		if err != nil {
			return "", "", boundError(err.Error())
		}
		if mode == "ids" {
			return truncateRunes(view.details, maxIDListRunes), view.details, nil
		}
		return truncateRunes(view.summary, maxOutputRunes), view.details, nil
	}
	text, err := runTarget(ctx, name, rest, command)
	return text, text, err
}

func runTarget(ctx context.Context, name, rest, command string) (string, error) {
	var out string
	var err error
	switch name {
	case "session":
		id, tail := nextField(rest)
		if id == "" || strings.TrimSpace(tail) != "" {
			return "", boundError("usage: /session <sessionID>")
		}
		out, err = sessionDetail(ctx, id)
	case "message":
		id, tail := nextField(rest)
		text := strings.TrimLeft(tail, " \t\r\n")
		if id == "" || text == "" {
			return "", boundError("usage: /message <sessionID> <text>")
		}
		if len([]rune(text)) > maxMessageRunes {
			return "", boundError(fmt.Sprintf("message too long (max %d characters)", maxMessageRunes))
		}
		out, err = sendMessage(ctx, id, text)
	case "capture":
		id, tail := nextField(rest)
		if id == "" || strings.TrimSpace(tail) != "" {
			return "", boundError("usage: /capture <blockID>")
		}
		out, err = captureBlock(ctx, id)
	case "send":
		id, tail := nextField(rest)
		text := strings.TrimLeft(tail, " \t\r\n")
		if id == "" || text == "" {
			return "", boundError("usage: /send <blockID> <text>")
		}
		if len([]rune(text)) > maxMessageRunes {
			return "", boundError(fmt.Sprintf("message too long (max %d characters)", maxMessageRunes))
		}
		out, err = sendToBlock(ctx, id, text)
	case "terminal", "close":
		return Workspace(ctx, command)
	default:
		return "", boundError(fmt.Sprintf("unknown command %q; supported: /sessions, /session, /message, /rex, /capture, /send, /terminal, /close", truncateRunes(cleanLine(name, 120), 40)))
	}
	if err != nil {
		return "", boundError(err.Error())
	}
	return out, nil
}

func nextField(s string) (string, string) {
	s = strings.TrimLeft(s, " \t\r\n")
	if s == "" {
		return "", ""
	}
	i := strings.IndexAny(s, " \t\r\n")
	if i < 0 {
		return s, ""
	}
	return s[:i], s[i:]
}

func ownSessionID() string {
	if v := strings.TrimSpace(os.Getenv("OPENCODE_SESSION_ID")); v != "" {
		return v
	}
	return strings.TrimSpace(os.Getenv("OPENCODE_SESSION"))
}

func ownBlockID() string {
	return strings.TrimSpace(os.Getenv("REX_BLOCK"))
}

func envAllowlist(name string) map[string]bool {
	set := map[string]bool{}
	for _, id := range strings.FieldsFunc(os.Getenv(name), func(r rune) bool {
		return r == ',' || r == ' ' || r == '\t' || r == '\r' || r == '\n'
	}) {
		if id != "" {
			set[id] = true
		}
	}
	return set
}

func authorizeSession(id string) error {
	if !opencodeSessionIDRe.MatchString(id) {
		return fmt.Errorf("invalid OpenCode session ID %q: use the full ses_... ID", truncateRunes(cleanLine(id, 120), 60))
	}
	if id == ownSessionID() {
		return errors.New("refusing target: own OpenCode session is excluded")
	}
	if !envAllowlist("MARVIN_SESSIONS")[id] {
		return errors.New("OpenCode session not permitted: add its full ID to MARVIN_SESSIONS")
	}
	return nil
}

func authorizeBlock(id string) error {
	if !rexBlockIDRe.MatchString(id) {
		return fmt.Errorf("invalid Rex block ID %q: use the full block:... ID", truncateRunes(cleanLine(id, 120), 60))
	}
	if id == ownBlockID() {
		return errors.New("refusing target: own Rex block is excluded")
	}
	if !OwnsBlock(id) && !envAllowlist("MARVIN_BLOCKS")[id] {
		return errors.New("Rex block not permitted: add its full ID to MARVIN_BLOCKS")
	}
	return nil
}

type sessionInfo struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Outcome  string `json:"outcome"`
	ParentID string `json:"parentID"`
	Time     struct {
		Created  int64 `json:"created"`
		Updated  int64 `json:"updated"`
		Archived int64 `json:"archived"`
	} `json:"time"`
	Location struct {
		Directory string `json:"directory"`
	} `json:"location"`
}

func unwrapData(raw []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("empty response")
	}
	if trimmed[0] != '{' {
		return trimmed, nil
	}
	var env struct {
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(env.Data)) > 0 && string(bytes.TrimSpace(env.Data)) != "null" {
		return env.Data, nil
	}
	return trimmed, nil
}

func parseSessions(raw []byte) ([]sessionInfo, error) {
	data, err := unwrapData(raw)
	if err != nil {
		return nil, errors.New("invalid sessions response")
	}
	var list []sessionInfo
	if err := json.Unmarshal(data, &list); err != nil {
		var wrapped struct {
			Sessions []sessionInfo `json:"sessions"`
		}
		if err := json.Unmarshal(data, &wrapped); err != nil || wrapped.Sessions == nil {
			return nil, errors.New("invalid sessions response")
		}
		list = wrapped.Sessions
	}
	return list, nil
}

func parseActive(raw []byte) (map[string]bool, error) {
	data, err := unwrapData(raw)
	if err != nil {
		return nil, errors.New("invalid active sessions response")
	}
	var entries map[string]json.RawMessage
	if err := json.Unmarshal(data, &entries); err != nil {
		return nil, errors.New("invalid active sessions response")
	}
	active := map[string]bool{}
	for id, value := range entries {
		var st struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(value, &st) == nil && st.Type != "" {
			active[id] = st.Type == "running"
			continue
		}
		active[id] = true
	}
	return active, nil
}

func listSessions(ctx context.Context, lang locale) (listing, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return listing{}, errors.New("cannot determine current project directory")
	}
	raw, err := runJSON(ctx, "opencode", []string{
		"api", "get", "/api/session?location[directory]=" + url.QueryEscape(cwd) +
			"&directory=" + url.QueryEscape(cwd) + "&limit=50&archived=false",
	})
	if err != nil {
		return listing{}, err
	}
	sessions, err := parseSessions(raw)
	if err != nil {
		return listing{}, err
	}
	activeRaw, err := runJSON(ctx, "opencode", []string{"api", "get", "/api/session/active"})
	if err != nil {
		return listing{}, err
	}
	active, err := parseActive(activeRaw)
	if err != nil {
		return listing{}, err
	}
	own := ownSessionID()
	cleanCWD := filepath.Clean(cwd)
	filtered := make([]sessionInfo, 0, len(sessions))
	for _, s := range sessions {
		if !opencodeSessionIDRe.MatchString(s.ID) || s.ID == own || s.Time.Archived > 0 {
			continue
		}
		if s.Location.Directory != "" && filepath.Clean(s.Location.Directory) != cleanCWD {
			continue
		}
		filtered = append(filtered, s)
	}
	sort.SliceStable(filtered, func(i, j int) bool {
		return filtered[i].Time.Updated > filtered[j].Time.Updated
	})
	if len(filtered) == 0 {
		msg := lang.say("No OpenCode sessions in this project.", "W tym projekcie nie ma sesji OpenCode.")
		return listing{msg, msg}, nil
	}
	var b strings.Builder
	for _, s := range filtered {
		status := "idle"
		if active[s.ID] {
			status = "running"
		} else if s.Outcome != "" {
			status = "idle (" + cleanLine(s.Outcome, 64) + ")"
		}
		title := cleanLine(s.Title, 100)
		if title == "" {
			title = "(untitled)"
		}
		fmt.Fprintf(&b, "%s  %s  %s\n", s.ID, status, title)
	}
	return listing{sessionSummary(filtered, active, lang), b.String()}, nil
}

type message struct {
	ID      string `json:"id"`
	Type    string `json:"type"`
	Text    string `json:"text"`
	Outcome string `json:"outcome"`
	Time    struct {
		Created int64 `json:"created"`
	} `json:"time"`
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func parseMessages(raw []byte) ([]message, error) {
	data, err := unwrapData(raw)
	if err != nil {
		return nil, errors.New("invalid messages response")
	}
	var list []message
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, errors.New("invalid messages response")
	}
	return list, nil
}

func messageText(m message) (string, string) {
	switch m.Type {
	case "assistant":
		var parts []string
		for _, c := range m.Content {
			if c.Type == "text" && strings.TrimSpace(c.Text) != "" {
				parts = append(parts, strings.TrimSpace(c.Text))
			}
		}
		return "assistant", strings.Join(parts, " ")
	case "user", "synthetic", "system":
		return m.Type, strings.TrimSpace(m.Text)
	default:
		return "", ""
	}
}

func sessionDetail(ctx context.Context, id string) (string, error) {
	if err := authorizeSession(id); err != nil {
		return "", err
	}
	infoRaw, err := runJSON(ctx, "opencode", []string{"api", "get", "/api/session/" + id})
	if err != nil {
		return "", err
	}
	infoData, err := unwrapData(infoRaw)
	if err != nil {
		return "", errors.New("invalid session response")
	}
	var info sessionInfo
	if err := json.Unmarshal(infoData, &info); err != nil {
		return "", errors.New("invalid session response")
	}
	activeRaw, err := runJSON(ctx, "opencode", []string{"api", "get", "/api/session/active"})
	if err != nil {
		return "", err
	}
	active, err := parseActive(activeRaw)
	if err != nil {
		return "", err
	}
	msgRaw, err := runJSON(ctx, "opencode", []string{
		"api", "get", "/api/session/" + id + "/message?limit=20&order=desc",
	})
	if err != nil {
		return "", err
	}
	msgs, err := parseMessages(msgRaw)
	if err != nil {
		return "", err
	}

	var latest *message
	var latestRole, latestText string
	var lastErr string
	var lastErrAt int64
	for i := range msgs {
		m := msgs[i]
		role, text := messageText(m)
		if text != "" && (latest == nil || m.Time.Created > latest.Time.Created) {
			copyMsg := m
			latest = &copyMsg
			latestRole = role
			latestText = text
		}
		if m.Error != nil && strings.TrimSpace(m.Error.Message) != "" && (lastErr == "" || m.Time.Created > lastErrAt) {
			lastErr = m.Error.Message
			lastErrAt = m.Time.Created
		}
	}
	if lastErr == "" {
		for _, m := range msgs {
			if m.Type == "idle" && strings.TrimSpace(m.Outcome) != "" && info.Outcome == "" {
				info.Outcome = m.Outcome
			}
		}
	}
	status := "idle"
	if active[id] {
		status = "running"
	} else if info.Outcome != "" {
		status = "idle (" + info.Outcome + ")"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "session: %s\nstatus: %s\n", id, status)
	if title := cleanLine(info.Title, 100); title != "" {
		fmt.Fprintf(&b, "title: %s\n", title)
	}
	if latest == nil {
		b.WriteString("latest: (no messages)\n")
	} else {
		fmt.Fprintf(&b, "latest (%s): %s\n", latestRole, cleanLine(latestText, 1200))
	}
	if lastErr != "" {
		fmt.Fprintf(&b, "last error: %s\n", cleanLine(lastErr, 300))
	}
	return boundedHead(b.String()), nil
}

type promptAck struct {
	ID        string `json:"id"`
	SessionID string `json:"sessionID"`
	Type      string `json:"type"`
	Delivery  string `json:"delivery"`
}

type ackState int

const (
	ackConfirmed ackState = iota
	ackRejected
	ackUncertain
)

func jsonString(raw json.RawMessage) string {
	var s string
	if len(raw) > 0 && json.Unmarshal(raw, &s) == nil {
		return s
	}
	return ""
}

func structuredFailure(obj map[string]json.RawMessage, allowMessage bool) (string, bool) {
	if raw, ok := obj["_tag"]; ok {
		if tag := jsonString(raw); tag != "" {
			if msg := jsonString(obj["message"]); msg != "" {
				return tag + ": " + msg, true
			}
			return tag, true
		}
	}
	if raw, ok := obj["error"]; ok {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) > 0 && string(trimmed) != "null" {
			if s := jsonString(raw); s != "" {
				return s, true
			}
			var nested struct {
				Message string `json:"message"`
			}
			if json.Unmarshal(raw, &nested) == nil && nested.Message != "" {
				return nested.Message, true
			}
			return "structured error response", true
		}
	}
	if allowMessage && len(obj["data"]) == 0 {
		if msg := jsonString(obj["message"]); msg != "" {
			return msg, true
		}
	}
	return "", false
}

func interpretPromptResponse(raw []byte, target string) (promptAck, ackState, string) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return promptAck{}, ackUncertain, "empty response"
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &top); err != nil {
		return promptAck{}, ackUncertain, "invalid JSON response"
	}
	if detail, bad := structuredFailure(top, true); bad {
		return promptAck{}, ackRejected, detail
	}
	rawData, ok := top["data"]
	if !ok || string(bytes.TrimSpace(rawData)) == "null" {
		return promptAck{}, ackUncertain, "missing data"
	}
	var dataObj map[string]json.RawMessage
	if err := json.Unmarshal(rawData, &dataObj); err != nil {
		return promptAck{}, ackUncertain, "invalid data"
	}
	if detail, bad := structuredFailure(dataObj, false); bad {
		return promptAck{}, ackRejected, detail
	}
	var ack promptAck
	if err := json.Unmarshal(rawData, &ack); err != nil {
		return promptAck{}, ackUncertain, "invalid data"
	}
	if ack.Type != "user" || ack.SessionID != target || !strings.HasPrefix(ack.ID, "msg_") ||
		(ack.Delivery != "steer" && ack.Delivery != "queue") {
		return promptAck{}, ackUncertain, "acknowledgment did not match the target session"
	}
	return ack, ackConfirmed, ""
}

func sendMessage(ctx context.Context, id, text string) (string, error) {
	if err := authorizeSession(id); err != nil {
		return "", err
	}
	body, err := json.Marshal(struct {
		Text string `json:"text"`
	}{Text: text})
	if err != nil {
		return "", errors.New("cannot encode message")
	}
	raw, err := runJSON(ctx, "opencode", []string{
		"api", "post", "/api/session/" + id + "/prompt", "--data", string(body),
	})
	if err != nil {
		if isAmbiguousCLI(err) {
			return "", fmt.Errorf("delivery uncertain: message may have been queued (%v)", err)
		}
		return "", err
	}
	ack, state, detail := interpretPromptResponse(raw, id)
	switch state {
	case ackConfirmed:
		return "Message queued for " + id + " (message " + ack.ID + ").", nil
	case ackRejected:
		return "", fmt.Errorf("opencode rejected message: %s", detail)
	default:
		return "", fmt.Errorf("delivery uncertain: opencode did not return a valid acknowledgment (%s); message may have been queued", detail)
	}
}

func listRexBlocks(ctx context.Context, lang locale) (listing, error) {
	raw, err := runJSON(ctx, "rex", []string{"ls", "--json", "--short=false"})
	if err != nil {
		return listing{}, err
	}
	type rexSession struct {
		SessionID string `json:"session_id"`
		Label     string `json:"label"`
	}
	data, err := unwrapData(raw)
	if err != nil {
		return listing{}, errors.New("invalid Rex sessions response")
	}
	var sessions []rexSession
	if err := json.Unmarshal(data, &sessions); err != nil {
		var wrapped struct {
			Sessions []rexSession `json:"sessions"`
		}
		if err := json.Unmarshal(data, &wrapped); err != nil || wrapped.Sessions == nil {
			return listing{}, errors.New("invalid Rex sessions response")
		}
		sessions = wrapped.Sessions
	}
	own := ownBlockID()
	var details strings.Builder
	var workspaces []string
	panes := 0
	var lastErr error
	for i, s := range sessions {
		if i >= 25 {
			break
		}
		if !rexSessionArgRe.MatchString(s.SessionID) || redactSecrets(s.SessionID) != s.SessionID {
			continue
		}
		blocksRaw, err := runJSON(ctx, "rex", []string{"block", "ls", "-s", s.SessionID, "--json", "--short=false"})
		if err != nil {
			lastErr = err
			continue
		}
		blockData, err := unwrapData(blocksRaw)
		if err != nil {
			lastErr = errors.New("invalid Rex blocks response")
			continue
		}
		type block struct {
			ID     string `json:"block_id"`
			Label  string `json:"label"`
			Flavor string `json:"flavor"`
		}
		var blocks []block
		if err := json.Unmarshal(blockData, &blocks); err != nil {
			var wrapped struct {
				Blocks []block `json:"blocks"`
			}
			if err := json.Unmarshal(blockData, &wrapped); err != nil || wrapped.Blocks == nil {
				lastErr = errors.New("invalid Rex blocks response")
				continue
			}
			blocks = wrapped.Blocks
		}
		name := cleanLine(s.Label, 60)
		if name == "" {
			name = lang.say("Unnamed workspace", "Obszar bez nazwy")
		}
		var labels []string
		for _, blk := range blocks {
			if !rexBlockIDRe.MatchString(blk.ID) || blk.ID == own {
				continue
			}
			label := cleanLine(blk.Label, 60)
			if label == "" {
				label = lang.say("(no label)", "(bez nazwy)")
			}
			if len(labels) == 0 {
				fmt.Fprintf(&details, "%s  %s\n", name, s.SessionID)
			}
			labels = append(labels, label)
			fmt.Fprintf(&details, "  %s  %s\n", label, blk.ID)
			panes++
			if panes >= 100 {
				break
			}
		}
		if len(labels) > 0 {
			workspaces = append(workspaces, workspaceSummary(name, labels))
		}
		if panes >= 100 {
			break
		}
	}
	if panes == 0 {
		if lastErr != nil {
			return listing{}, fmt.Errorf("could not list Rex blocks: %v", lastErr)
		}
		msg := lang.say("No Rex panes.", "W Rex nie ma otwartych paneli.")
		return listing{msg, msg}, nil
	}
	header := counted(panes, "pane")
	if lang == "pl-PL" {
		header = fmt.Sprintf("otwarte panele: %d", panes)
	}
	summary := "Rex · " + header + "\n" + strings.Join(workspaces, "\n")
	if lastErr != nil || len(sessions) > 25 || panes == 100 {
		warning := lang.say("Some panes may be missing.", "Lista paneli może być niepełna.")
		summary += "\n" + warning
		fmt.Fprintln(&details, warning)
	}
	return listing{summary + lang.say("\n\nShow IDs: /rex ids", "\n\nPokaż ID: /rex ids"), details.String()}, nil
}

func captureBlock(ctx context.Context, id string) (string, error) {
	if err := authorizeBlock(id); err != nil {
		return "", err
	}
	raw, err := runTailCapture(ctx, "rex", []string{"capture", "-b", id, "--trim", "--unwrap"})
	if err != nil {
		return "", err
	}
	return boundedTail(string(raw)), nil
}

func sendToBlock(ctx context.Context, id, text string) (string, error) {
	if err := authorizeBlock(id); err != nil {
		return "", err
	}
	unlock, err := lockBlock(ctx, id)
	if err != nil {
		return "", fmt.Errorf("send to %s was not started: %w", id, err)
	}
	defer unlock()
	if err := authorizeBlock(id); err != nil {
		return "", err
	}
	if _, err := runDiscard(ctx, "rex", []string{"send", "-b", id, "--", text}); err != nil {
		if isAmbiguousCLI(err) {
			return "", fmt.Errorf("delivery uncertain: rex send did not finish; text may be in block %s and Enter was not pressed: %v", id, err)
		}
		return "", err
	}
	if _, err := runDiscard(ctx, "rex", []string{"send-key", "-b", id, "enter"}); err != nil {
		if isAmbiguousCLI(err) {
			return "", fmt.Errorf("delivery uncertain: text was sent to %s, but pressing Enter timed out or was interrupted; command outcome is uncertain: %v", id, err)
		}
		return "", fmt.Errorf("text was sent to %s, but pressing Enter failed; command outcome is uncertain: %v", id, err)
	}
	return "Sent to " + id + " and pressed Enter.", nil
}

type headBuffer struct {
	buf      bytes.Buffer
	max      int
	overflow bool
}

func (h *headBuffer) Write(p []byte) (int, error) {
	n := len(p)
	remaining := h.max - h.buf.Len()
	if remaining > 0 {
		if n > remaining {
			h.buf.Write(p[:remaining])
			h.overflow = true
		} else {
			h.buf.Write(p)
		}
	} else if n > 0 {
		h.overflow = true
	}
	return n, nil
}

type tailBuffer struct {
	buf []byte
	max int
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	n := len(p)
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.max {
		t.buf = append([]byte(nil), t.buf[len(t.buf)-t.max:]...)
	}
	return n, nil
}

func (t *tailBuffer) String() string { return string(t.buf) }

type failureKind int

const (
	failureFailed failureKind = iota
	failureTimeout
	failureCanceled
	failureAmbiguous
	failureNotFound
)

type cliFailure struct {
	name   string
	kind   failureKind
	detail string
}

func (e *cliFailure) Error() string {
	switch e.kind {
	case failureTimeout:
		return e.name + " timed out"
	case failureCanceled:
		return e.name + " canceled"
	case failureAmbiguous:
		return e.name + " ended before confirming outcome: " + e.detail
	case failureNotFound:
		return e.name + " CLI not found in PATH"
	default:
		return e.name + " failed: " + e.detail
	}
}

func isAmbiguousCLI(err error) bool {
	var f *cliFailure
	if errors.As(err, &f) {
		return f.kind == failureTimeout || f.kind == failureCanceled || f.kind == failureAmbiguous
	}
	return false
}

func execCLI(ctx context.Context, name string, args []string, stdout io.Writer, stderr *headBuffer) error {
	tctx, cancel := context.WithTimeout(ctx, cliTimeout)
	defer cancel()
	cmd := exec.CommandContext(tctx, name, args...)
	cmd.Env = slices.DeleteFunc(os.Environ(), func(e string) bool { return strings.HasPrefix(e, "MARVIN_") })
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.WaitDelay = cliWaitDelay
	err := cli.Run(tctx, cmd)
	if err == nil {
		return nil
	}
	if errors.Is(tctx.Err(), context.DeadlineExceeded) {
		return &cliFailure{name: name, kind: failureTimeout}
	}
	if ctx.Err() != nil {
		return &cliFailure{name: name, kind: failureCanceled}
	}
	if errors.Is(err, exec.ErrWaitDelay) {
		return &cliFailure{name: name, kind: failureAmbiguous, detail: err.Error()}
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		var outText string
		if h, ok := stdout.(*headBuffer); ok {
			outText = h.buf.String()
		}
		detail := cliErrorDetail(outText, stderr.buf.String())
		if exitErr.ProcessState != nil && !exitErr.ProcessState.Exited() {
			return &cliFailure{name: name, kind: failureAmbiguous, detail: detail}
		}
		return &cliFailure{name: name, kind: failureFailed, detail: detail}
	}
	if errors.Is(err, exec.ErrNotFound) {
		return &cliFailure{name: name, kind: failureNotFound}
	}
	return &cliFailure{name: name, kind: failureFailed, detail: err.Error()}
}

func runJSON(ctx context.Context, name string, args []string) ([]byte, error) {
	out := &headBuffer{max: maxJSONBytes}
	errBuf := &headBuffer{max: maxStderrBytes}
	if err := execCLI(ctx, name, args, out, errBuf); err != nil {
		return nil, err
	}
	if out.overflow {
		return nil, fmt.Errorf("%s response too large", name)
	}
	return out.buf.Bytes(), nil
}

func runTailCapture(ctx context.Context, name string, args []string) ([]byte, error) {
	out := &tailBuffer{max: maxCaptureBytes}
	errBuf := &headBuffer{max: maxStderrBytes}
	if err := execCLI(ctx, name, args, out, errBuf); err != nil {
		return nil, err
	}
	return out.buf, nil
}

func runDiscard(ctx context.Context, name string, args []string) ([]byte, error) {
	errBuf := &headBuffer{max: maxStderrBytes}
	if err := execCLI(ctx, name, args, io.Discard, errBuf); err != nil {
		return nil, err
	}
	return nil, nil
}

func cliErrorDetail(stdout, stderr string) string {
	var msg string
	trimmedOut := strings.TrimSpace(stdout)
	if strings.HasPrefix(trimmedOut, "{") {
		var obj map[string]json.RawMessage
		if json.Unmarshal([]byte(trimmedOut), &obj) == nil {
			if raw, ok := obj["message"]; ok {
				var s string
				if json.Unmarshal(raw, &s) == nil {
					msg = s
				}
			}
			if msg == "" {
				if raw, ok := obj["error"]; ok {
					var s string
					if json.Unmarshal(raw, &s) == nil {
						msg = s
					} else {
						var nested struct {
							Message string `json:"message"`
						}
						if json.Unmarshal(raw, &nested) == nil {
							msg = nested.Message
						}
					}
				}
			}
		}
	}
	firstNonEmpty := func(s string) string {
		for _, line := range strings.Split(plainText(s), "\n") {
			line = strings.TrimSpace(line)
			if line != "" {
				return line
			}
		}
		return ""
	}
	errLine := firstNonEmpty(stderr)
	if msg == "" {
		msg = errLine
		if msg == "" {
			msg = firstNonEmpty(stdout)
		}
	} else if errLine != "" && !strings.Contains(errLine, msg) {
		msg = msg + " (" + errLine + ")"
	}
	if msg == "" {
		msg = "command exited with an error"
	}
	return msg
}

func redactSecrets(s string) string {
	s = urlCredRe.ReplaceAllString(s, "${1}<redacted>@")
	s = bearerRe.ReplaceAllString(s, "${1} <redacted>")
	s = jwtRe.ReplaceAllString(s, "<redacted>")
	s = knownTokenRe.ReplaceAllString(s, "<redacted>")
	s = secretAssignRe.ReplaceAllString(s, "${1}=<redacted>")
	return s
}

func stripANSI(s string) string {
	return ansiRe.ReplaceAllString(s, "")
}

func plainText(s string) string {
	s = strings.ToValidUTF8(s, "\uFFFD")
	s = stripANSI(s)
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == '\n' || r == '\t' {
			b.WriteRune(r)
			continue
		}
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func boundError(s string) error {
	s = redactSecrets(plainText(s))
	s = strings.Join(strings.Fields(s), " ")
	if s == "" {
		s = "command failed"
	}
	return errors.New(truncateRunes(s, maxErrorRunes))
}

func cleanLine(s string, max int) string {
	s = strings.Join(strings.Fields(redactSecrets(plainText(s))), " ")
	return truncateRunes(s, max)
}

func truncateRunes(s string, max int) string {
	if max <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	if max <= 3 {
		return string(runes[:max])
	}
	return string(runes[:max-3]) + "..."
}

func boundedHead(s string) string {
	s = redactSecrets(plainText(s))
	if len([]rune(s)) <= maxOutputRunes {
		return s
	}
	marker := fmt.Sprintf("[output truncated; showing first %d characters]\n", maxOutputRunes)
	keep := maxOutputRunes - len([]rune(marker))
	if keep < 0 {
		keep = 0
	}
	return marker + string([]rune(s)[:keep])
}

func boundedTail(s string) string {
	s = redactSecrets(plainText(s))
	runes := []rune(s)
	if len(runes) <= maxOutputRunes {
		return s
	}
	marker := fmt.Sprintf("[output truncated; showing last %d characters]\n", maxOutputRunes)
	keep := maxOutputRunes - len([]rune(marker))
	if keep < 0 {
		keep = 0
	}
	return marker + string(runes[len(runes)-keep:])
}
