// Package provider runs bounded text generation through signed-in agent CLIs.
package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"marvin/internal/cli"
)

const (
	DefaultID      = "opencode"
	DefaultModel   = "opencode-go/deepseek-v4.1-flash"
	DefaultTimeout = 120 * time.Second

	maxOutput    = 1 << 20
	maxStderr    = 8 << 10
	maxErrorSize = 400
)

// Available reports whether id is supported and its CLI is on PATH.
func Available(id string) bool {
	id, ok := normalizeID(id)
	if !ok {
		return false
	}
	if id == "agy" && !agyEnabled() {
		return false
	}
	_, err := exec.LookPath(id)
	return err == nil
}

// Generate returns one text response from provider id in an isolated temp dir.
func Generate(ctx context.Context, id, prompt string) (string, error) {
	rawID := id
	id, ok := normalizeID(id)
	if !ok {
		return "", fmt.Errorf("unknown provider %q", strings.TrimSpace(rawID))
	}
	if id == "agy" && !agyEnabled() {
		return "", errors.New("provider agy is disabled: set MARVIN_ENABLE_AGY=1 to opt in")
	}
	if strings.TrimSpace(prompt) == "" {
		return "", fmt.Errorf("provider %s: prompt is empty", id)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", contextFailure(id, err)
	}
	cliPath, err := exec.LookPath(id)
	if err != nil {
		return "", fmt.Errorf("provider %s is not available: %s CLI not found in PATH", id, id)
	}

	var model modelRef
	if id == "opencode" {
		model, err = openCodeModel()
		if err != nil {
			return "", err
		}
	}

	dir, err := os.MkdirTemp("", "marvin-provider-*")
	if err != nil {
		return "", fmt.Errorf("provider %s: create temp dir: %w", id, err)
	}
	defer os.RemoveAll(dir)

	var args []string
	var stdin string
	var outputFile string
	switch id {
	case "opencode":
		payload, err := json.Marshal(textRequest{Prompt: prompt, Model: model})
		if err != nil {
			return "", fmt.Errorf("provider opencode: encode request: %w", err)
		}
		args = []string{"api", "post", "/api/experimental/generate/text", "--data", string(payload)}
	case "claude":
		args = []string{
			"-p",
			"--output-format", "text",
			"--tools", "",
			"--strict-mcp-config",
			"--safe-mode",
			"--no-session-persistence",
			"--disable-slash-commands",
		}
		stdin = prompt
	case "codex":
		outputFile = filepath.Join(dir, "last-message.txt")
		args = []string{
			"exec",
			"--ephemeral",
			"--skip-git-repo-check",
			"--ignore-user-config",
			"--ignore-rules",
			"--sandbox", "read-only",
			"--disable", "shell_tool",
			"--disable", "unified_exec",
			"--disable", "view_image",
			"-c", `web_search="disabled"`,
			"--color", "never",
			"-C", dir,
			"-o", outputFile,
			"-",
		}
		stdin = prompt
	case "agy":
		args = []string{
			"--sandbox",
			"--mode", "plan",
			"--no-server",
			"--disable-slash-commands",
			"--output-format", "text",
			"-p",
		}
		stdin = prompt
	}

	runCtx, cancel := context.WithTimeout(ctx, DefaultTimeout)
	defer cancel()

	attempts := 1
	if id == "opencode" {
		attempts = 2
	}
	for attempt := 0; attempt < attempts; attempt++ {
		stdout := &limitedBuffer{limit: maxOutput}
		stderr := &limitedBuffer{limit: maxStderr}
		cmd := exec.CommandContext(runCtx, cliPath, args...)
		cmd.Dir = dir
		cmd.Env = isolatedEnv(dir)
		cmd.Stdin = strings.NewReader(stdin)
		cmd.Stdout = stdout
		cmd.Stderr = stderr
		cmd.WaitDelay = 2 * time.Second

		if err := cli.Run(runCtx, cmd); err != nil {
			if ctx.Err() != nil {
				return "", contextFailure(id, ctx.Err())
			}
			if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
				return "", fmt.Errorf("provider %s timed out after %s", id, DefaultTimeout)
			}
			if errors.Is(runCtx.Err(), context.Canceled) {
				return "", fmt.Errorf("provider %s canceled", id)
			}
			if stdout.overflow {
				return "", fmt.Errorf("provider %s output exceeded %d bytes", id, maxOutput)
			}
			if errors.Is(err, exec.ErrWaitDelay) {
				return "", fmt.Errorf("provider %s output incomplete: %w", id, err)
			}
			if id == "opencode" && openCodeModelNotFound(stdout.String()) {
				if attempt == 0 {
					continue
				}
				return "", errors.New(openCodeModelNotFoundError)
			}
			return "", exitFailure(id, err, stderr.String())
		}
		if stdout.overflow {
			return "", fmt.Errorf("provider %s output exceeded %d bytes", id, maxOutput)
		}

		var text string
		if outputFile != "" {
			text, err = readBoundedFile(outputFile, maxOutput)
			if err != nil {
				if errors.Is(err, errOutputTooLarge) {
					return "", fmt.Errorf("provider %s output exceeded %d bytes", id, maxOutput)
				}
				detail := sanitizeError(stderr.String())
				if detail == "" {
					return "", fmt.Errorf("provider %s returned no message", id)
				}
				return "", fmt.Errorf("provider %s returned no message: %s", id, detail)
			}
		} else {
			text = stdout.String()
		}

		if id == "opencode" {
			if openCodeModelNotFound(text) {
				if attempt == 0 {
					continue
				}
				return "", errors.New(openCodeModelNotFoundError)
			}
			var resp textResponse
			if err := json.Unmarshal([]byte(text), &resp); err != nil {
				return "", fmt.Errorf("provider opencode returned invalid JSON")
			}
			if resp.Data == nil {
				return "", fmt.Errorf("provider opencode response missing data.text")
			}
			text = resp.Data.Text
		}

		text = strings.TrimSpace(text)
		if text == "" {
			return "", fmt.Errorf("provider %s returned empty response", id)
		}
		return text, nil
	}
	return "", fmt.Errorf("provider %s failed", id)
}

const openCodeModelNotFoundError = `provider opencode: ModelNotFoundError after retry; check MARVIN_MODEL or run "opencode models"`

func openCodeModelNotFound(stdout string) bool {
	var resp struct {
		Tag string `json:"_tag"`
	}
	return json.Unmarshal([]byte(stdout), &resp) == nil && resp.Tag == "ModelNotFoundError"
}

func normalizeID(id string) (string, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return DefaultID, true
	}
	switch id {
	case "opencode", "claude", "codex", "agy":
		return id, true
	}
	return "", false
}

type modelRef struct {
	ID         string `json:"id"`
	ProviderID string `json:"providerID"`
}

type textRequest struct {
	Prompt string   `json:"prompt"`
	Model  modelRef `json:"model"`
}

type textResponse struct {
	Data *struct {
		Text string `json:"text"`
	} `json:"data"`
}

func openCodeModel() (modelRef, error) {
	raw := strings.TrimSpace(os.Getenv("MARVIN_MODEL"))
	if raw == "" {
		raw = DefaultModel
	}
	providerID, modelID, ok := strings.Cut(raw, "/")
	providerID = strings.TrimSpace(providerID)
	modelID = strings.TrimSpace(modelID)
	if !ok || providerID == "" || modelID == "" {
		return modelRef{}, errors.New("invalid MARVIN_MODEL: expected provider/model")
	}
	return modelRef{ID: modelID, ProviderID: providerID}, nil
}

func agyEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("MARVIN_ENABLE_AGY"))) {
	case "1", "true", "yes":
		return true
	}
	return false
}

var allowedEnv = map[string]bool{
	"HOME":              true,
	"PATH":              true,
	"USER":              true,
	"LOGNAME":           true,
	"SHELL":             true,
	"TMPDIR":            true,
	"TMP":               true,
	"TEMP":              true,
	"LANG":              true,
	"LANGUAGE":          true,
	"TZ":                true,
	"TERM":              true,
	"COLORTERM":         true,
	"NO_COLOR":          true,
	"CODEX_HOME":        true,
	"CLAUDE_CONFIG_DIR": true,
}

func isolatedEnv(dir string) []string {
	base := os.Environ()
	env := make([]string, 0, 16)
	for _, kv := range base {
		key, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		upper := strings.ToUpper(key)
		if allowedEnv[upper] || strings.HasPrefix(upper, "XDG_") || strings.HasPrefix(upper, "LC_") {
			env = append(env, kv)
		}
	}
	return append(env, "PWD="+dir)
}

type limitedBuffer struct {
	buf      bytes.Buffer
	limit    int
	overflow bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.limit - b.buf.Len(); room > 0 {
		if len(p) <= room {
			b.buf.Write(p)
		} else {
			b.buf.Write(p[:room])
			b.overflow = true
		}
	} else if len(p) > 0 {
		b.overflow = true
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string {
	return b.buf.String()
}

var errOutputTooLarge = errors.New("output too large")

func readBoundedFile(path string, limit int) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, int64(limit)+1))
	if err != nil {
		return "", err
	}
	if len(data) > limit {
		return "", errOutputTooLarge
	}
	return string(data), nil
}

func contextFailure(id string, err error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("provider %s timed out: %w", id, err)
	}
	return fmt.Errorf("provider %s canceled: %w", id, err)
}

func exitFailure(id string, err error, rawStderr string) error {
	status := 0
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		status = exitErr.ExitCode()
	}
	var msg string
	if status > 0 {
		msg = fmt.Sprintf("provider %s exited with status %d", id, status)
	} else {
		msg = fmt.Sprintf("provider %s failed", id)
	}
	detail := sanitizeError(rawStderr)
	if detail == "" && status <= 0 {
		detail = sanitizeError(err.Error())
	}
	if detail != "" {
		msg += ": " + detail
	}
	return errors.New(msg)
}

func sanitizeError(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	s := redactSecrets(raw, sensitiveEnvValues())
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\r' || r == '\t':
			return ' '
		case r < 0x20 || r == 0x7f:
			return -1
		default:
			return r
		}
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > maxErrorSize {
		cut := maxErrorSize
		for cut > 0 && s[cut]&0xc0 == 0x80 {
			cut--
		}
		s = s[:cut] + "..."
	}
	return s
}

var (
	rePrivateKey = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	reURLUser    = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)[^/\s:@]+:[^/\s@]+@`)
	reJSONSecret = regexp.MustCompile(`(?i)("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)"\s*:\s*")[^"]*(")`)
	reTokenValue = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization)\b(\s*[:=]\s*)([^\s"',;}\]]+)`)
	reBearer     = regexp.MustCompile(`(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]+`)
	reBasic      = regexp.MustCompile(`(?i)\b(basic)\s+[A-Za-z0-9+/=]{4,}`)
	reKnownKey   = regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*)\b`)
)

func redactSecrets(s string, envSecrets []string) string {
	s = rePrivateKey.ReplaceAllString(s, "[REDACTED]")
	s = reURLUser.ReplaceAllString(s, "${1}[REDACTED]@")
	s = reBearer.ReplaceAllString(s, "${1} [REDACTED]")
	s = reBasic.ReplaceAllString(s, "${1} [REDACTED]")
	s = reJSONSecret.ReplaceAllString(s, "${1}[REDACTED]${2}")
	s = reTokenValue.ReplaceAllString(s, "${1}${2}[REDACTED]")
	s = reKnownKey.ReplaceAllString(s, "[REDACTED]")
	for _, value := range envSecrets {
		s = strings.ReplaceAll(s, value, "[REDACTED]")
	}
	return s
}

func sensitiveEnvValues() []string {
	var values []string
	seen := map[string]bool{}
	for _, kv := range os.Environ() {
		key, value, ok := strings.Cut(kv, "=")
		if !ok || len(value) < 8 {
			continue
		}
		upper := strings.ToUpper(key)
		sensitive := false
		for _, word := range []string{"KEY", "TOKEN", "SECRET", "PASS", "CREDENTIAL", "AUTH", "COOKIE"} {
			if strings.Contains(upper, word) {
				sensitive = true
				break
			}
		}
		if !sensitive || seen[value] {
			continue
		}
		seen[value] = true
		values = append(values, value)
	}
	sort.Slice(values, func(i, j int) bool { return len(values[i]) > len(values[j]) })
	return values
}
