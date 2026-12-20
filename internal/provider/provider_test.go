package provider_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"marvin/internal/provider"
)

const fixturePrelude = `: > "$LOG.args"
for a in "$@"; do printf '%s\n' "$a" >> "$LOG.args"; done
/bin/pwd > "$LOG.cwd"
/bin/ls -A "$(/bin/pwd)" > "$LOG.cwdlist"
/usr/bin/env > "$LOG.env"
/bin/cat > "$LOG.stdin"
`

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func genericScript(reply, stderr string, exit int) string {
	var b strings.Builder
	if stderr != "" {
		fmt.Fprintf(&b, "printf '%%s' %s >&2\n", shellQuote(stderr))
	}
	if reply != "" {
		fmt.Fprintf(&b, "printf '%%s' %s\n", shellQuote(reply))
	}
	fmt.Fprintf(&b, "exit %d\n", exit)
	return b.String()
}

func codexScript(reply, stderr string, exit int) string {
	var b strings.Builder
	b.WriteString(`out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
printf 'codex preamble\n'
if [ -n "$out" ]; then printf '%s' ` + shellQuote(reply) + ` > "$out"; fi
`)
	if stderr != "" {
		fmt.Fprintf(&b, "printf '%%s' %s >&2\n", shellQuote(stderr))
	}
	fmt.Fprintf(&b, "exit %d\n", exit)
	return b.String()
}

type fixture struct {
	t   *testing.T
	dir string
	tmp string
	log string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		t:   t,
		dir: t.TempDir(),
		tmp: t.TempDir(),
		log: filepath.Join(t.TempDir(), "fixture-log"),
	}
	t.Setenv("HOME", "/home/fixture")
	t.Setenv("PATH", f.dir)
	t.Setenv("USER", "fixture-user")
	t.Setenv("LOGNAME", "fixture-logname")
	t.Setenv("SHELL", "/bin/zsh")
	t.Setenv("TMPDIR", f.tmp)
	t.Setenv("TMP", f.tmp)
	t.Setenv("TEMP", f.tmp)
	t.Setenv("XDG_CONFIG_HOME", "/xdg/config")
	t.Setenv("XDG_DATA_HOME", "/xdg/data")
	t.Setenv("XDG_STATE_HOME", "/xdg/state")
	t.Setenv("XDG_CACHE_HOME", "/xdg/cache")
	t.Setenv("LANG", "en_US.UTF-8")
	t.Setenv("LC_ALL", "C.UTF-8")
	t.Setenv("CODEX_HOME", "/codex/home")
	t.Setenv("CLAUDE_CONFIG_DIR", "/claude/config")

	t.Setenv("MARVIN_MODEL", "")
	t.Setenv("MARVIN_SECRET", "marvin-secret-value")
	t.Setenv("MARVIN_ENABLE_AGY", "")
	t.Setenv("FIXTURE_SENTINEL", "blocked-value")
	t.Setenv("OPENCODE_API_KEY", "opencode-secret-value")
	t.Setenv("ANTHROPIC_API_KEY", "anthropic-secret-value")
	t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "claude-oauth-secret")
	t.Setenv("GEMINI_API_KEY", "gemini-secret-value")
	t.Setenv("GITHUB_TOKEN", "github-secret-value")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "aws-secret-value")
	t.Setenv("HTTPS_PROXY", "http://user:pass@proxy.invalid")
	t.Setenv("CODEX_SANDBOX", "1")
	t.Setenv("CLAUDECODE", "1")
	t.Setenv("CLAUDE_CODE_ENTRYPOINT", "cli")
	t.Setenv("PWD", "/stale/project")
	t.Setenv("OLDPWD", "/old/project")
	t.Setenv("INIT_CWD", "/init/project")
	t.Setenv("CLAUDE_PROJECT_DIR", "/claude/project")
	return f
}

func (f *fixture) install(name, body string) {
	f.t.Helper()
	script := "#!/bin/sh\nLOG=" + shellQuote(f.log) + "\n" + fixturePrelude + body + "\n"
	p := filepath.Join(f.dir, name)
	if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) installReply(name, reply string) {
	f.install(name, genericScript(reply, "", 0))
}

func (f *fixture) path(suffix string) string {
	return f.log + "." + suffix
}

func (f *fixture) read(suffix string) string {
	f.t.Helper()
	data, err := os.ReadFile(f.path(suffix))
	if err != nil {
		f.t.Fatalf("read fixture %s: %v", suffix, err)
	}
	return string(data)
}

func (f *fixture) called() bool {
	_, err := os.Stat(f.path("args"))
	return err == nil
}

func (f *fixture) args() []string {
	f.t.Helper()
	data := f.read("args")
	if data == "" {
		return nil
	}
	return strings.Split(strings.TrimSuffix(data, "\n"), "\n")
}

func (f *fixture) stdin() string {
	f.t.Helper()
	return f.read("stdin")
}

func (f *fixture) cwd() string {
	f.t.Helper()
	return strings.TrimSpace(f.read("cwd"))
}

func (f *fixture) cwdList() string {
	f.t.Helper()
	return f.read("cwdlist")
}

func (f *fixture) env() map[string]string {
	f.t.Helper()
	env := map[string]string{}
	for _, line := range strings.Split(f.read("env"), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if ok {
			env[k] = v
		}
	}
	return env
}

func assertIsolated(t *testing.T, f *fixture) string {
	t.Helper()
	cwd := f.cwd()
	if cwd == "" {
		t.Fatal("fixture did not log its working directory")
	}
	if !strings.HasPrefix(filepath.Base(cwd), "marvin-provider-") {
		t.Fatalf("working directory %q is not a marvin temp dir", cwd)
	}
	if list := strings.TrimSpace(f.cwdList()); list != "" {
		t.Fatalf("temporary working directory was not empty: %q", list)
	}
	if _, err := os.Stat(cwd); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary working directory %q still exists (err=%v)", cwd, err)
	}
	env := f.env()
	wantEnv := map[string]string{
		"HOME":              "/home/fixture",
		"PATH":              f.dir,
		"USER":              "fixture-user",
		"LOGNAME":           "fixture-logname",
		"SHELL":             "/bin/zsh",
		"TMPDIR":            f.tmp,
		"TMP":               f.tmp,
		"TEMP":              f.tmp,
		"XDG_CONFIG_HOME":   "/xdg/config",
		"XDG_DATA_HOME":     "/xdg/data",
		"XDG_STATE_HOME":    "/xdg/state",
		"XDG_CACHE_HOME":    "/xdg/cache",
		"LANG":              "en_US.UTF-8",
		"LC_ALL":            "C.UTF-8",
		"CODEX_HOME":        "/codex/home",
		"CLAUDE_CONFIG_DIR": "/claude/config",
	}
	for key, want := range wantEnv {
		if env[key] != want {
			t.Fatalf("child env %s = %q, want %q", key, env[key], want)
		}
	}
	for _, key := range []string{
		"MARVIN_MODEL", "MARVIN_SECRET", "MARVIN_ENABLE_AGY", "FIXTURE_SENTINEL",
		"OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "GEMINI_API_KEY",
		"GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "HTTPS_PROXY",
		"CODEX_SANDBOX", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT",
		"OLDPWD", "INIT_CWD", "CLAUDE_PROJECT_DIR",
	} {
		if _, ok := env[key]; ok {
			t.Fatalf("child env leaked %s", key)
		}
	}
	if canonicalPath(env["PWD"]) != canonicalPath(cwd) {
		t.Fatalf("child PWD = %q, want %q", env["PWD"], cwd)
	}
	return cwd
}

func canonicalPath(p string) string {
	if p == "" {
		return p
	}
	if resolved, err := filepath.EvalSymlinks(filepath.Dir(p)); err == nil {
		return filepath.Join(resolved, filepath.Base(p))
	}
	return p
}

func writeMarkerPrompt(t *testing.T) (string, string) {
	t.Helper()
	marker := filepath.Join(t.TempDir(), "shell-injected")
	prompt := "First line\n$(touch " + marker + "); `id`; \"double\" 'single' \\backslash $HOME\n- leading dash --flag\nlast"
	return prompt, marker
}

func assertMarkerAbsent(t *testing.T, marker string) {
	t.Helper()
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("prompt was interpolated by a shell; marker %s exists", marker)
	}
}

func TestAvailableUsesPATH(t *testing.T) {
	f := newFixture(t)

	for _, id := range []string{"", "opencode", "claude", "codex", "agy", "local", "unknown"} {
		if provider.Available(id) {
			t.Fatalf("Available(%q) = true with empty PATH", id)
		}
	}

	for _, name := range []string{"opencode", "claude", "codex", "agy"} {
		f.install(name, "printf 'should not run'\nexit 0\n")
	}
	for _, id := range []string{"", "opencode", "claude", "codex"} {
		if !provider.Available(id) {
			t.Fatalf("Available(%q) = false with fixture on PATH", id)
		}
	}
	if provider.Available("agy") {
		t.Fatal("Available(agy) = true without explicit opt-in")
	}
	if provider.Available("local") || provider.Available("unknown") || provider.Available("OpenCode") {
		t.Fatal("Available returned true for an unsupported id")
	}
	t.Setenv("MARVIN_ENABLE_AGY", "1")
	if !provider.Available("agy") {
		t.Fatal("Available(agy) = false with opt-in and fixture on PATH")
	}
	if f.called() {
		t.Fatal("Available executed a CLI instead of only checking PATH")
	}

	if err := os.Chmod(filepath.Join(f.dir, "claude"), 0o644); err != nil {
		t.Fatal(err)
	}
	if provider.Available("claude") {
		t.Fatal("Available returned true for a non-executable file")
	}
}

func TestGenerateAgyRequiresOptIn(t *testing.T) {
	f := newFixture(t)
	f.installReply("agy", "hello from agy")
	if provider.Available("agy") {
		t.Fatal("agy available without opt-in")
	}
	_, err := provider.Generate(context.Background(), "agy", "hello")
	if err == nil || !strings.Contains(err.Error(), "MARVIN_ENABLE_AGY") {
		t.Fatalf("error = %v, want opt-in error", err)
	}
	if f.called() {
		t.Fatal("agy launched without opt-in")
	}
	t.Setenv("MARVIN_ENABLE_AGY", "1")
	if !provider.Available("agy") {
		t.Fatal("agy not available with opt-in")
	}
	got, err := provider.Generate(context.Background(), "agy", "hello")
	if err != nil || got != "hello from agy" {
		t.Fatalf("Generate = %q, %v", got, err)
	}
	assertIsolated(t, f)
}

func TestGenerateRejectsInvalidInputBeforeLaunching(t *testing.T) {
	f := newFixture(t)
	f.installReply("opencode", "")
	f.installReply("claude", "")
	ctx := context.Background()

	if _, err := provider.Generate(ctx, "bogus", "hello"); err == nil || !strings.Contains(err.Error(), "unknown provider") {
		t.Fatalf("unknown provider error = %v", err)
	}
	for _, prompt := range []string{"", " \n\t "} {
		if _, err := provider.Generate(ctx, "claude", prompt); err == nil || !strings.Contains(err.Error(), "empty") {
			t.Fatalf("empty prompt error = %v", err)
		}
	}
	t.Setenv("MARVIN_MODEL", "missing-slash")
	if _, err := provider.Generate(ctx, "opencode", "hello"); err == nil || !strings.Contains(err.Error(), "MARVIN_MODEL") {
		t.Fatalf("invalid MARVIN_MODEL error = %v", err)
	}
	if f.called() {
		t.Fatal("invalid input launched a CLI")
	}

	t.Setenv("MARVIN_MODEL", "")
	t.Setenv("MARVIN_ENABLE_AGY", "1")
	t.Setenv("PATH", t.TempDir())
	for _, id := range []string{"opencode", "claude", "codex", "agy"} {
		_, err := provider.Generate(ctx, id, "hello")
		if err == nil || !strings.Contains(err.Error(), id) || !strings.Contains(err.Error(), "not available") {
			t.Fatalf("missing CLI error for %s = %v", id, err)
		}
	}
}

func TestGenerateOpenCodeDefaultModelAndRequest(t *testing.T) {
	f := newFixture(t)
	f.install("opencode", genericScript(`{"data":{"text":"  hello from opencode\n"}}`, "ignored on success", 0))
	prompt, marker := writeMarkerPrompt(t)

	got, err := provider.Generate(context.Background(), "", prompt)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if got != "hello from opencode" {
		t.Fatalf("text = %q, want trimmed assistant text", got)
	}
	assertIsolated(t, f)
	assertMarkerAbsent(t, marker)

	args := f.args()
	if len(args) != 5 || args[0] != "api" || args[1] != "post" || args[2] != "/api/experimental/generate/text" || args[3] != "--data" {
		t.Fatalf("opencode args = %#v", args)
	}
	var body struct {
		Prompt string `json:"prompt"`
		Model  struct {
			ID         string `json:"id"`
			ProviderID string `json:"providerID"`
		} `json:"model"`
	}
	if err := json.Unmarshal([]byte(args[4]), &body); err != nil {
		t.Fatalf("request JSON %q: %v", args[4], err)
	}
	if body.Prompt != prompt {
		t.Fatalf("request prompt = %q, want %q", body.Prompt, prompt)
	}
	if body.Model.ProviderID != "opencode-go" || body.Model.ID != "deepseek-v4.1-flash" {
		t.Fatalf("default model = %#v", body.Model)
	}
	if f.stdin() != "" {
		t.Fatalf("opencode stdin = %q, want empty", f.stdin())
	}
}

func TestGenerateOpenCodeModelEnv(t *testing.T) {
	tests := []struct {
		env        string
		providerID string
		modelID    string
	}{
		{"anthropic/claude-sonnet-4-5", "anthropic", "claude-sonnet-4-5"},
		{"openrouter/anthropic/claude-sonnet-4-5", "openrouter", "anthropic/claude-sonnet-4-5"},
	}
	for _, tc := range tests {
		t.Run(tc.env, func(t *testing.T) {
			f := newFixture(t)
			f.installReply("opencode", `{"data":{"text":"ok"}}`)
			t.Setenv("MARVIN_MODEL", tc.env)

			if _, err := provider.Generate(context.Background(), "opencode", "hello"); err != nil {
				t.Fatalf("Generate: %v", err)
			}
			args := f.args()
			if len(args) != 5 {
				t.Fatalf("args = %#v", args)
			}
			var body struct {
				Model struct {
					ID         string `json:"id"`
					ProviderID string `json:"providerID"`
				} `json:"model"`
			}
			if err := json.Unmarshal([]byte(args[4]), &body); err != nil {
				t.Fatal(err)
			}
			if body.Model.ProviderID != tc.providerID || body.Model.ID != tc.modelID {
				t.Fatalf("model = %#v, want %s/%s", body.Model, tc.providerID, tc.modelID)
			}
		})
	}
}

func TestGenerateOpenCodeBadResponses(t *testing.T) {
	tests := []struct {
		name  string
		reply string
		want  string
	}{
		{"not json", "plain text", "invalid JSON"},
		{"missing data", `{}`, "missing data.text"},
		{"empty text", `{"data":{"text":"  \n"}}`, "empty response"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.installReply("opencode", tc.reply)
			_, err := provider.Generate(context.Background(), "opencode", "hello")
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("error = %v, want containing %q", err, tc.want)
			}
		})
	}
}

func TestGenerateClaudeConstrainedInvocation(t *testing.T) {
	f := newFixture(t)
	f.install("claude", genericScript("  hello from claude\n", "diagnostic on success", 0))
	prompt, marker := writeMarkerPrompt(t)

	got, err := provider.Generate(context.Background(), "claude", prompt)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if got != "hello from claude" {
		t.Fatalf("text = %q", got)
	}
	assertIsolated(t, f)
	assertMarkerAbsent(t, marker)
	if f.stdin() != prompt {
		t.Fatalf("stdin = %q, want prompt verbatim", f.stdin())
	}
	args := f.args()
	for _, want := range []string{"-p", "--tools", "--strict-mcp-config", "--safe-mode", "--no-session-persistence", "--disable-slash-commands"} {
		if !contains(args, want) {
			t.Fatalf("claude args %#v missing %q", args, want)
		}
	}
	if !containsSequence(args, "--tools", "") {
		t.Fatalf("claude args %#v do not disable all tools with empty value", args)
	}
	if !containsSequence(args, "--output-format", "text") {
		t.Fatalf("claude args %#v do not request text output", args)
	}
	for _, forbidden := range []string{"--dangerously-skip-permissions", "--permission-mode", "bypassPermissions", "--add-dir"} {
		if contains(args, forbidden) {
			t.Fatalf("claude args %#v contain unsafe flag %q", args, forbidden)
		}
	}
	if len(args) < 1 || args[0] != "-p" {
		t.Fatalf("claude args = %#v", args)
	}
}

func TestGenerateCodexConstrainedInvocation(t *testing.T) {
	f := newFixture(t)
	f.install("codex", codexScript("  hello from codex\n", "", 0))
	prompt, marker := writeMarkerPrompt(t)

	got, err := provider.Generate(context.Background(), "codex", prompt)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if got != "hello from codex" {
		t.Fatalf("text = %q, want last message file text, not stdout", got)
	}
	cwd := assertIsolated(t, f)
	assertMarkerAbsent(t, marker)
	if f.stdin() != prompt {
		t.Fatalf("stdin = %q, want prompt verbatim", f.stdin())
	}
	args := f.args()
	if len(args) != 22 {
		t.Fatalf("codex args = %#v", args)
	}
	wantPrefix := []string{
		"exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
		"--sandbox", "read-only",
		"--disable", "shell_tool",
		"--disable", "unified_exec",
		"--disable", "view_image",
		"-c", `web_search="disabled"`,
		"--color", "never", "-C",
	}
	for i, want := range wantPrefix {
		if args[i] != want {
			t.Fatalf("codex args[%d] = %q, want %q (args=%#v)", i, args[i], want, args)
		}
	}
	if args[18] != cwd {
		t.Fatalf("codex -C = %q, want %q", args[18], cwd)
	}
	if args[19] != "-o" || args[21] != "-" {
		t.Fatalf("codex args tail = %#v", args[19:])
	}
	if filepath.Dir(args[20]) != cwd {
		t.Fatalf("codex -o path %q is not inside temp dir %q", args[20], cwd)
	}
	for _, forbidden := range []string{"danger-full-access", "workspace-write", "--dangerously-bypass-approvals-and-sandbox", "--approve-for-me", "--trust"} {
		if contains(args, forbidden) {
			t.Fatalf("codex args %#v contain unsafe value %q", args, forbidden)
		}
	}
}

func TestGenerateCodexMissingOrOversizedMessage(t *testing.T) {
	t.Run("missing message file", func(t *testing.T) {
		f := newFixture(t)
		f.install("codex", "printf 'only logs\\n'\nexit 0\n")
		_, err := provider.Generate(context.Background(), "codex", "hello")
		if err == nil || !strings.Contains(err.Error(), "codex") || !strings.Contains(strings.ToLower(err.Error()), "message") {
			t.Fatalf("error = %v", err)
		}
	})

	t.Run("oversized message file", func(t *testing.T) {
		f := newFixture(t)
		f.install("codex", `out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-o" ]; then out="$a"; fi
  prev="$a"
done
i=0
while [ "$i" -lt 1100 ]; do printf '%01000d' 0 >> "$out"; i=$((i+1)); done
exit 0
`)
		_, err := provider.Generate(context.Background(), "codex", "hello")
		if err == nil || !strings.Contains(err.Error(), "codex") || !strings.Contains(strings.ToLower(err.Error()), "output") {
			t.Fatalf("error = %v", err)
		}
	})
}

func TestGenerateAgyConstrainedInvocation(t *testing.T) {
	f := newFixture(t)
	t.Setenv("MARVIN_ENABLE_AGY", "1")
	f.install("agy", genericScript("  hello from agy\n", "warning: plan mode note", 0))
	prompt, marker := writeMarkerPrompt(t)

	got, err := provider.Generate(context.Background(), "agy", prompt)
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if got != "hello from agy" {
		t.Fatalf("text = %q", got)
	}
	assertIsolated(t, f)
	assertMarkerAbsent(t, marker)
	if f.stdin() != prompt {
		t.Fatalf("stdin = %q, want prompt verbatim", f.stdin())
	}
	args := f.args()
	want := []string{"--sandbox", "--mode", "plan", "--no-server", "--disable-slash-commands", "--output-format", "text", "-p"}
	if len(args) != len(want) {
		t.Fatalf("agy args = %#v, want %#v", args, want)
	}
	for i := range want {
		if args[i] != want[i] {
			t.Fatalf("agy args = %#v, want %#v", args, want)
		}
	}
	for _, forbidden := range []string{"--dangerously-skip-permissions", "auto", "accept-edits", "--add-dir"} {
		if contains(args, forbidden) {
			t.Fatalf("agy args %#v contain unsafe value %q", args, forbidden)
		}
	}
}

func TestGenerateErrorsAreBoundedAndRedacted(t *testing.T) {
	secretEnv := "supersecret-env-value-123456"
	stderr := "auth failed key=" + secretEnv +
		" Authorization: Bearer abc123" +
		" Authorization: Basic dXNlcjpwYXNz" +
		" token=sk-ant-abcdefghijklmnop Bearer tok_abcdefghijklmnop" +
		" url=https://alice:hunter2@example.com/x " + strings.Repeat("z", 12000)
	for _, id := range []string{"opencode", "claude", "codex", "agy"} {
		t.Run(id, func(t *testing.T) {
			f := newFixture(t)
			if id == "agy" {
				t.Setenv("MARVIN_ENABLE_AGY", "1")
			}
			if id == "codex" {
				f.install("codex", codexScript("", stderr, 3))
			} else {
				f.install(id, genericScript("", stderr, 3))
			}
			t.Setenv("OPENCODE_API_KEY", secretEnv)

			_, err := provider.Generate(context.Background(), id, "hello")
			if err == nil {
				t.Fatal("expected an error")
			}
			msg := err.Error()
			if !strings.Contains(msg, "provider "+id) || !strings.Contains(msg, "status 3") {
				t.Fatalf("error lacks provider/exit context: %q", msg)
			}
			if !strings.Contains(msg, "[REDACTED]") {
				t.Fatalf("error lacks redaction marker: %q", msg)
			}
			for _, secret := range []string{secretEnv, "abc123", "dXNlcjpwYXNz", "sk-ant-abcdefghijklmnop", "tok_abcdefghijklmnop", "hunter2", "alice:"} {
				if strings.Contains(msg, secret) {
					t.Fatalf("error leaked secret %q: %q", secret, msg)
				}
			}
			if len(msg) > 600 {
				t.Fatalf("error is not bounded: len=%d", len(msg))
			}
		})
	}
}

func TestGenerateBoundsOutput(t *testing.T) {
	f := newFixture(t)
	f.install("claude", `i=0
while [ "$i" -lt 1100 ]; do printf '%01000d' 0; i=$((i+1)); done
exit 0
`)
	_, err := provider.Generate(context.Background(), "claude", "hello")
	if err == nil || !strings.Contains(err.Error(), "claude") || !strings.Contains(strings.ToLower(err.Error()), "output") {
		t.Fatalf("error = %v", err)
	}
}

func TestGenerateEmptyResponseIsError(t *testing.T) {
	f := newFixture(t)
	f.install("claude", genericScript(" \n\t ", "", 0))
	_, err := provider.Generate(context.Background(), "claude", "hello")
	if err == nil || !strings.Contains(err.Error(), "empty response") {
		t.Fatalf("error = %v", err)
	}
}

func TestGenerateTimeoutKillsProcessGroupAndCleansUp(t *testing.T) {
	f := newFixture(t)
	f.install("claude", "/bin/sleep 10\nprintf 'late'\nexit 0\n")
	ctx, cancel := context.WithTimeout(context.Background(), 700*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := provider.Generate(ctx, "claude", "hello")
	elapsed := time.Since(start)
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("error = %v, want timeout", err)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("timeout took %s; process was not killed promptly", elapsed)
	}
	cwd := f.cwd()
	if _, statErr := os.Stat(cwd); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("temp dir %q left behind after timeout", cwd)
	}
}

func TestGenerateTimeoutKillsDrainingDescendant(t *testing.T) {
	f := newFixture(t)
	markers := t.TempDir()
	ready := filepath.Join(markers, "ready")
	late := filepath.Join(markers, "late")
	f.install("claude", "printf 'dummy'\n( : > "+shellQuote(ready)+"; /bin/sleep 1; : > "+shellQuote(late)+" ) &\nexit 0\n")
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	start := time.Now()
	got, err := provider.Generate(ctx, "claude", "hello")
	elapsed := time.Since(start)
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("Generate = %q, %v after %s; want timeout despite draining descendant", got, err, elapsed)
	}
	if got != "" {
		t.Fatalf("Generate text = %q, want empty on timeout", got)
	}
	if elapsed > 1500*time.Millisecond {
		t.Fatalf("timeout took %s; late descendant delayed return", elapsed)
	}
	time.Sleep(time.Until(start.Add(1200 * time.Millisecond)))
	if _, statErr := os.Stat(late); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("late descendant survived cancellation and wrote %s (err=%v)", late, statErr)
	}
	cwd := f.cwd()
	if _, statErr := os.Stat(cwd); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("temp dir %q left behind after timeout", cwd)
	}
}

func TestGenerateOpenCodeCanceledLateOutputDoesNotRetry(t *testing.T) {
	f := newFixture(t)
	ready := filepath.Join(t.TempDir(), "ready")
	body := counterPrelude() + `if [ "$n" = "1" ]; then
printf '%s' ` + shellQuote(modelNotFoundJSON) + `
( : > ` + shellQuote(ready) + `; /bin/sleep 1; printf 'late' ) &
exit 0
fi
printf 'should not retry'
exit 0
`
	f.install("opencode", body)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan struct {
		text string
		err  error
	}, 1)
	go func() {
		text, err := provider.Generate(ctx, "opencode", "hello")
		result <- struct {
			text string
			err  error
		}{text, err}
	}()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, statErr := os.Stat(ready); statErr == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("fixture descendant never started")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	select {
	case got := <-result:
		if got.err == nil || !strings.Contains(got.err.Error(), "canceled") {
			t.Fatalf("Generate = %q, %v; want canceled", got.text, got.err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Generate did not stop after cancellation")
	}
	if count := strings.TrimSpace(f.read("count")); count != "1" {
		t.Fatalf("attempts = %q, want 1 after cancellation", count)
	}
	cwd := f.cwd()
	if _, statErr := os.Stat(cwd); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("temp dir %q left behind after cancel", cwd)
	}
}

func TestGenerateCancellation(t *testing.T) {
	t.Run("pre-canceled", func(t *testing.T) {
		f := newFixture(t)
		f.installReply("claude", "hello")
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := provider.Generate(ctx, "claude", "hello")
		if err == nil || !strings.Contains(err.Error(), "canceled") {
			t.Fatalf("error = %v, want canceled", err)
		}
		if f.called() {
			t.Fatal("pre-canceled context launched a CLI")
		}
	})

	t.Run("in-flight", func(t *testing.T) {
		f := newFixture(t)
		f.install("claude", "/bin/sleep 10\nprintf 'late'\nexit 0\n")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan error, 1)
		go func() {
			_, err := provider.Generate(ctx, "claude", "hello")
			done <- err
		}()
		deadline := time.Now().Add(3 * time.Second)
		for {
			if _, statErr := os.Stat(f.path("stdin")); statErr == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("fixture never started")
			}
			time.Sleep(10 * time.Millisecond)
		}
		cancel()
		select {
		case err := <-done:
			if err == nil || !strings.Contains(err.Error(), "canceled") {
				t.Fatalf("error = %v, want canceled", err)
			}
		case <-time.After(4 * time.Second):
			t.Fatal("Generate did not stop after cancel")
		}
		cwd := f.cwd()
		if _, statErr := os.Stat(cwd); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("temp dir %q left behind after cancel", cwd)
		}
	})
}

const modelNotFoundJSON = `{"_tag":"ModelNotFoundError","providerID":"opencode-go","modelID":"deepseek-v4.1-flash","message":"model not found"}`

func counterPrelude() string {
	return `n=0
if [ -f "$LOG.count" ]; then n=$(/bin/cat "$LOG.count"); fi
n=$((n+1))
printf '%s' "$n" > "$LOG.count"
/bin/cat "$LOG.cwd" > "$LOG.cwd.$n"
/bin/cat "$LOG.args" > "$LOG.args.$n"
/bin/cat "$LOG.cwdlist" > "$LOG.cwdlist.$n"
`
}

func (f *fixture) installCounted(name, stdout, stderr string, exit int) {
	body := counterPrelude()
	if stdout != "" {
		body += fmt.Sprintf("printf '%%s' %s\n", shellQuote(stdout))
	}
	if stderr != "" {
		body += fmt.Sprintf("printf '%%s' %s >&2\n", shellQuote(stderr))
	}
	body += fmt.Sprintf("exit %d\n", exit)
	f.install(name, body)
}

func TestGenerateOpenCodeRetriesModelNotFoundOnce(t *testing.T) {
	f := newFixture(t)
	t.Setenv("MARVIN_MODEL", "anthropic/claude-test")
	f.install("opencode", counterPrelude()+`if [ "$n" = "1" ]; then
printf '%s' `+shellQuote(modelNotFoundJSON)+`
printf '%s' 'HTTP 404 Not Found\n' >&2
exit 1
fi
printf '%s' '{"data":{"text":"  recovered\n"}}'
exit 0
`)

	got, err := provider.Generate(context.Background(), "opencode", "hello")
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if got != "recovered" {
		t.Fatalf("text = %q", got)
	}
	if count := strings.TrimSpace(f.read("count")); count != "2" {
		t.Fatalf("attempts = %q, want 2", count)
	}
	cwd1, cwd2 := strings.TrimSpace(f.read("cwd.1")), strings.TrimSpace(f.read("cwd.2"))
	if cwd1 == "" || cwd1 != cwd2 {
		t.Fatalf("attempt dirs differ: %q vs %q", cwd1, cwd2)
	}
	args1, args2 := f.read("args.1"), f.read("args.2")
	if args1 != args2 {
		t.Fatalf("attempt args differ:\n%s\n%s", args1, args2)
	}
	if list := strings.TrimSpace(f.read("cwdlist.1")); list != "" {
		t.Fatalf("first attempt temp dir was not empty: %q", list)
	}
	lines := strings.Split(strings.TrimSuffix(args2, "\n"), "\n")
	if len(lines) != 5 {
		t.Fatalf("args = %#v", lines)
	}
	var body struct {
		Prompt string `json:"prompt"`
		Model  struct {
			ID         string `json:"id"`
			ProviderID string `json:"providerID"`
		} `json:"model"`
	}
	if err := json.Unmarshal([]byte(lines[4]), &body); err != nil {
		t.Fatalf("request JSON: %v", err)
	}
	if body.Prompt != "hello" || body.Model.ProviderID != "anthropic" || body.Model.ID != "claude-test" {
		t.Fatalf("retry changed request: %#v", body)
	}
	assertIsolated(t, f)
	cwd := f.cwd()
	if _, statErr := os.Stat(cwd); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("temp dir %q left behind", cwd)
	}
}

func TestGenerateOpenCodeIncompleteOrOverflowedOutputDoesNotRetry(t *testing.T) {
	t.Run("truncated stdout keeps draining descendant", func(t *testing.T) {
		for _, exit := range []int{0, 1} {
			t.Run(fmt.Sprintf("exit %d", exit), func(t *testing.T) {
				f := newFixture(t)
				t.Setenv("MARVIN_MODEL", "anthropic/claude-test")
				body := counterPrelude() + `if [ "$n" = "1" ]; then
printf '%s' ` + shellQuote(modelNotFoundJSON) + `
( /bin/sleep 5; printf 'trailer' ) &
exit ` + fmt.Sprintf("%d", exit) + `
fi
printf '%s' '{"data":{"text":"recovered"}}'
exit 0
`
				f.install("opencode", body)
				got, err := provider.Generate(context.Background(), "opencode", "hello")
				if err == nil {
					t.Fatalf("Generate = %q, want incomplete output error", got)
				}
				if !strings.Contains(err.Error(), "provider opencode") || !strings.Contains(err.Error(), "incomplete") {
					t.Fatalf("error = %v, want incomplete output error", err)
				}
				if count := strings.TrimSpace(f.read("count")); count != "1" {
					t.Fatalf("attempts = %q, want 1", count)
				}
			})
		}
	})

	t.Run("overflowed model-not-found", func(t *testing.T) {
		f := newFixture(t)
		t.Setenv("MARVIN_MODEL", "anthropic/claude-test")
		body := counterPrelude() + `if [ "$n" = "1" ]; then
printf '%s' ` + shellQuote(modelNotFoundJSON) + `
i=0
while [ "$i" -lt 1100 ]; do printf '%1000s' ''; i=$((i+1)); done
exit 1
fi
printf '%s' '{"data":{"text":"recovered"}}'
exit 0
`
		f.install("opencode", body)
		got, err := provider.Generate(context.Background(), "opencode", "hello")
		if err == nil {
			t.Fatalf("Generate = %q, want overflow error", got)
		}
		if !strings.Contains(err.Error(), "provider opencode") || !strings.Contains(strings.ToLower(err.Error()), "output") {
			t.Fatalf("error = %v, want output error", err)
		}
		if count := strings.TrimSpace(f.read("count")); count != "1" {
			t.Fatalf("attempts = %q, want 1", count)
		}
	})
}

func TestGenerateOpenCodePersistentModelNotFound(t *testing.T) {
	f := newFixture(t)
	f.installCounted("opencode", modelNotFoundJSON, "HTTP 404 Not Found\n", 1)

	_, err := provider.Generate(context.Background(), "opencode", "hello")
	if err == nil {
		t.Fatal("expected an error")
	}
	msg := err.Error()
	if !strings.Contains(msg, "provider opencode") || !strings.Contains(msg, "ModelNotFoundError") ||
		!strings.Contains(msg, "MARVIN_MODEL") || !strings.Contains(msg, "opencode models") {
		t.Fatalf("error = %q, want actionable persistent model-not-found error", msg)
	}
	if count := strings.TrimSpace(f.read("count")); count != "2" {
		t.Fatalf("attempts = %q, want exactly 2", count)
	}
	cwd1, cwd2 := strings.TrimSpace(f.read("cwd.1")), strings.TrimSpace(f.read("cwd.2"))
	if cwd1 == "" || cwd1 != cwd2 {
		t.Fatalf("attempt dirs differ: %q vs %q", cwd1, cwd2)
	}
	if _, statErr := os.Stat(cwd1); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("temp dir %q left behind", cwd1)
	}
}

func TestGenerateOpenCodeUnrelatedErrorsDoNotRetry(t *testing.T) {
	tests := []struct {
		name   string
		id     string
		stdout string
		stderr string
	}{
		{"other tag", "opencode", `{"_tag":"ProviderRequestError","message":"boom"}`, "HTTP 500"},
		{"stderr 404 without tag", "opencode", "plain failure", "HTTP 404 Not Found"},
		{"malformed json", "opencode", `{"_tag":`, "HTTP 404 Not Found"},
		{"other provider tag", "claude", modelNotFoundJSON, "HTTP 404 Not Found"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.installCounted(tc.id, tc.stdout, tc.stderr, 1)
			_, err := provider.Generate(context.Background(), tc.id, "hello")
			if err == nil {
				t.Fatal("expected an error")
			}
			if !strings.Contains(err.Error(), "provider "+tc.id) || !strings.Contains(err.Error(), "status 1") {
				t.Fatalf("error = %v", err)
			}
			if count := strings.TrimSpace(f.read("count")); count != "1" {
				t.Fatalf("attempts = %q, want 1", count)
			}
		})
	}
}

func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

func containsSequence(list []string, seq ...string) bool {
	for i := 0; i+len(seq) <= len(list); i++ {
		match := true
		for j := range seq {
			if list[i+j] != seq[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}
