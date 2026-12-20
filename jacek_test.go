package main

import (
	"bytes"
	"encoding/binary"
	"encoding/xml"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func jacekShQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func jacekWriteScript(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte("#!/bin/sh\nset -eu\n"+body), 0755); err != nil {
		t.Fatal(err)
	}
}

func jacekBot(t *testing.T, f fixture, language, voice string, speed float64) {
	t.Helper()
	body := fmt.Sprintf(`{"id":"marvin","name":"Marvin","language":%q,"voice":%q,"speed":%v,"provider":"local"}`, language, voice, speed)
	f.post("bot", body, 200)
}

func jacekSetReply(t *testing.T, f fixture, jobID, text string) {
	t.Helper()
	res, err := f.db.Exec(`UPDATE messages SET text=? WHERE job=? AND bot='marvin' AND role='assistant'`, text, jobID)
	if err != nil {
		t.Fatal(err)
	}
	if n, _ := res.RowsAffected(); n != 1 {
		t.Fatalf("updated %d messages", n)
	}
}

func jacekReply(t *testing.T, f fixture, jobID, text string) {
	t.Helper()
	f.turn(jobID, "marvin", "/help")
	jacekSetReply(t, f, jobID, text)
}

type localJacekAdapter struct {
	path, stdin, argc, out, speed, env string
}

func newLocalJacekAdapter(t *testing.T, output []byte) localJacekAdapter {
	t.Helper()
	dir := t.TempDir()
	wav := filepath.Join(dir, "sample.wav")
	if err := os.WriteFile(wav, output, 0600); err != nil {
		t.Fatal(err)
	}
	a := localJacekAdapter{
		path:  filepath.Join(dir, "jacek-adapter"),
		stdin: filepath.Join(dir, "stdin"),
		argc:  filepath.Join(dir, "argc"),
		out:   filepath.Join(dir, "out"),
		speed: filepath.Join(dir, "speed"),
		env:   filepath.Join(dir, "env"),
	}
	jacekWriteScript(t, a.path, strings.Join([]string{
		"/bin/cat > " + jacekShQuote(a.stdin),
		`printf '%s' "$#" > ` + jacekShQuote(a.argc),
		`printf '%s' "$1" > ` + jacekShQuote(a.out),
		`printf '%s' "$2" > ` + jacekShQuote(a.speed),
		"/usr/bin/env > " + jacekShQuote(a.env),
		"/bin/cat " + jacekShQuote(wav) + ` > "$1"`,
	}, "\n")+"\n")
	return a
}

func newFailingJacekAdapter(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "broken-jacek")
	jacekWriteScript(t, path, "exit 7\n")
	return path
}

type pollyStub struct {
	dir, args, ssml, env, called string
}

func newPollyStub(t *testing.T, pcm []byte, fail bool) pollyStub {
	t.Helper()
	dir := t.TempDir()
	pcmPath := filepath.Join(dir, "pcm")
	if err := os.WriteFile(pcmPath, pcm, 0600); err != nil {
		t.Fatal(err)
	}
	s := pollyStub{
		dir:    dir,
		args:   filepath.Join(dir, "args"),
		ssml:   filepath.Join(dir, "ssml"),
		env:    filepath.Join(dir, "env"),
		called: filepath.Join(dir, "called"),
	}
	if fail {
		jacekWriteScript(t, filepath.Join(dir, "aws"), "printf called > "+jacekShQuote(s.called)+"\nexit 9\n")
		return s
	}
	jacekWriteScript(t, filepath.Join(dir, "aws"), strings.Join([]string{
		"printf called > " + jacekShQuote(s.called),
		`printf '%s\n' "$@" > ` + jacekShQuote(s.args),
		"out=''",
		"prev=''",
		`for arg in "$@"; do`,
		`  if [ "$prev" = "--text" ]; then`,
		`    path=${arg#file://}`,
		"/bin/cat \"$path\" > " + jacekShQuote(s.ssml),
		"  fi",
		`  prev="$arg"`,
		`  out="$arg"`,
		"done",
		"/usr/bin/env > " + jacekShQuote(s.env),
		"/bin/cat " + jacekShQuote(pcmPath) + ` > "$out"`,
		"exit 0",
	}, "\n")+"\n")
	return s
}

func jacekEnvMap(t *testing.T, path string) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		if key, value, ok := strings.Cut(line, "="); ok {
			env[key] = value
		}
	}
	return env
}

func jacekHasArg(args []string, want string) bool {
	for _, arg := range args {
		if arg == want {
			return true
		}
	}
	return false
}

func jacekReadFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func jacekPollyPCM() []byte {
	samples := make([]int16, 320)
	pcm := make([]byte, len(samples)*2)
	for i := range samples {
		samples[i] = int16(500 + 250*(i%5-2))
		binary.LittleEndian.PutUint16(pcm[2*i:], uint16(samples[i]))
	}
	return pcm
}

func jacekSpeech(t *testing.T, f fixture, jobID string, timeout time.Duration, find func() (speechTool, error)) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	f.speechWith(w, speechRequest(`{"botId":"marvin","jobId":"`+jobID+`"}`),
		find, make(chan struct{}, 1), timeout)
	return w
}

func TestJacekHostSettings(t *testing.T) {
	t.Setenv("MARVIN_IVONA_JACEK", " /opt/jacek ")
	t.Setenv("MARVIN_POLLY", "1")
	local, polly := jacekHostSettings()
	if local != "/opt/jacek" || !polly {
		t.Fatalf("settings = %q, %v", local, polly)
	}
	t.Setenv("MARVIN_POLLY", "true")
	local, polly = jacekHostSettings()
	if local != "/opt/jacek" || polly {
		t.Fatalf("non-1 opt-in = %q, %v", local, polly)
	}
	t.Setenv("MARVIN_IVONA_JACEK", "")
	t.Setenv("MARVIN_POLLY", "")
	local, polly = jacekHostSettings()
	if local != "" || polly {
		t.Fatalf("empty settings = %q, %v", local, polly)
	}
}

func TestJacekDiscoversInstalledAdapterAcrossBuilds(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("MARVIN_IVONA_JACEK", "")
	if err := os.Unsetenv("MARVIN_IVONA_JACEK"); err != nil {
		t.Fatal(err)
	}
	dir, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "Marvin", "ivona-jacek", "speak")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	jacekWriteScript(t, path, "exit 1")
	if local, _ := jacekHostSettings(); local != path {
		t.Fatalf("installed adapter not detected: %q", local)
	}
	t.Setenv("MARVIN_IVONA_JACEK", "/opt/custom")
	if local, _ := jacekHostSettings(); local != "/opt/custom" {
		t.Fatalf("explicit adapter ignored: %q", local)
	}
}

func TestJacekLocalAdapterRoutingAndData(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	root, _ := speechTestEnv(t)
	adapter := newLocalJacekAdapter(t, speechFixtureWav(speechFixtureSamples()))
	f.cfg.IVONAJacek = adapter.path
	f.cfg.Polly = true
	if got := f.state().Jacek; got != "local" {
		t.Fatalf("state.jacek = %q, want local", got)
	}
	jacekBot(t, f, "pl-PL", "ivona:jacek", 1.4)
	marker := filepath.Join(t.TempDir(), "pwned")
	reply := "Załatwione: 2 < 3 & gotowe; touch " + marker + " $(touch " + marker + ")"
	jacekReply(t, f, "job-local", reply)
	t.Setenv("AWS_PROFILE", "do-not-pass")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "do-not-pass")
	w := jacekSpeech(t, f, "job-local", 5*time.Second, func() (speechTool, error) {
		t.Error("system speech used instead of local adapter")
		return speechTool{}, errSpeechUnsupported
	})
	if w.Code != 200 {
		t.Fatalf("speech: %d: %s", w.Code, w.Body.String())
	}
	if got := w.Header().Get("X-Marvin-Voice"); got != "ivona:jacek" {
		t.Fatalf("X-Marvin-Voice = %q", got)
	}
	if w.Header().Get("Content-Type") != "audio/wav" {
		t.Fatalf("content type = %q", w.Header().Get("Content-Type"))
	}
	if !bytes.Equal(w.Body.Bytes(), speechFixtureWav(speechFixtureSamples())) {
		t.Fatal("audio did not come from local adapter")
	}
	if got := jacekReadFile(t, adapter.stdin); got != reply {
		t.Fatalf("adapter stdin = %q, want %q", got, reply)
	}
	if got := jacekReadFile(t, adapter.argc); got != "2" {
		t.Fatalf("adapter argc = %q, want 2", got)
	}
	if got := jacekReadFile(t, adapter.speed); got != "1.4" {
		t.Fatalf("adapter speed = %q, want 1.4", got)
	}
	if got := jacekReadFile(t, adapter.out); !strings.HasPrefix(got, root) || !strings.HasSuffix(got, ".wav") {
		t.Fatalf("adapter output path = %q, want temp wav", got)
	}
	env := jacekEnvMap(t, adapter.env)
	for _, key := range []string{"SPEECH_TEST_SECRET", "AWS_PROFILE", "AWS_SECRET_ACCESS_KEY", "MARVIN_TOKEN"} {
		if _, ok := env[key]; ok {
			t.Fatalf("local adapter received forbidden env %s", key)
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("reply text reached shell: %v", err)
	}
	assertDirEmpty(t, root)
}

func TestJacekNonPolishIsolation(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.AllowOtherVoices = true
	adapter := newLocalJacekAdapter(t, speechFixtureWav(speechFixtureSamples()))
	f.cfg.IVONAJacek = adapter.path
	jacekBot(t, f, "en-US", "ivona:jacek", 1)
	reply := jacekReplyText(t, f, "job-english")
	root, capture := speechTestEnv(t)
	tool := speechTestTool(capture, "wav")
	w := jacekSpeech(t, f, "job-english", 5*time.Second,
		func() (speechTool, error) { return tool, nil })
	if w.Code != 200 {
		t.Fatalf("speech: %d: %s", w.Code, w.Body.String())
	}
	if got := w.Header().Get("X-Marvin-Voice"); got != "system" {
		t.Fatalf("X-Marvin-Voice = %q, want system", got)
	}
	if got := readSpeechCapture(t, capture).Stdin; got != reply {
		t.Fatalf("system stdin = %q, want %q", got, reply)
	}
	if _, err := os.Stat(adapter.stdin); !os.IsNotExist(err) {
		t.Fatalf("local adapter ran for English bot: %v", err)
	}
	assertDirEmpty(t, root)
}

func jacekReplyText(t *testing.T, f fixture, jobID string) string {
	t.Helper()
	return f.turn(jobID, "marvin", "/help")
}

func assertNoSubstitute(t *testing.T, w *httptest.ResponseRecorder, status int, capture string) {
	t.Helper()
	if w.Code != status || w.Header().Get("X-Marvin-Voice") != "" || !strings.Contains(w.Body.String(), "Jacek") {
		t.Fatalf("unexpected Jacek response: %d %v %.128q", w.Code, w.Header(), w.Body.String())
	}
	if _, err := os.Stat(capture); !os.IsNotExist(err) {
		t.Fatalf("a substitute voice was invoked: %v", err)
	}
}

func TestJacekMissingEnginesNeverUseSystem(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	raw := httptest.NewRecorder()
	f.ServeHTTP(raw, httptest.NewRequest("GET", "http://127.0.0.1/api/state", nil))
	if strings.Contains(raw.Body.String(), `"jacek"`) {
		t.Fatalf("absent jacek state leaked: %s", raw.Body.String())
	}
	jacekBot(t, f, "pl-PL", "ivona:jacek", 1.1)
	jacekReplyText(t, f, "job-system")
	root, capture := speechTestEnv(t)
	t.Setenv("PATH", t.TempDir())
	tool := speechTestTool(capture, "wav")
	w := jacekSpeech(t, f, "job-system", 5*time.Second,
		func() (speechTool, error) { return tool, nil })
	assertNoSubstitute(t, w, http.StatusNotImplemented, capture)
	assertDirEmpty(t, root)
}

func TestJacekBrokenLocalNeverUsesSystemOrPolly(t *testing.T) {
	shortStereo := speechFixtureWav([]int16{0x1234})
	binary.LittleEndian.PutUint16(shortStereo[22:24], 2)
	binary.LittleEndian.PutUint16(shortStereo[32:34], 4)
	binary.LittleEndian.PutUint32(shortStereo[28:32], 22050*4)
	for _, tc := range []struct {
		name string
		make func(*testing.T) string
	}{
		{"exit", func(t *testing.T) string { return newFailingJacekAdapter(t) }},
		{"garbage", func(t *testing.T) string { return newLocalJacekAdapter(t, []byte("not a wave")).path }},
		{"silent", func(t *testing.T) string {
			return newLocalJacekAdapter(t, speechFixtureWav(make([]int16, 441))).path
		}},
		{"short-stereo", func(t *testing.T) string { return newLocalJacekAdapter(t, shortStereo).path }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := start(t, filepath.Join(t.TempDir(), "state.db"))
			f.cfg.IVONAJacek = tc.make(t)
			f.cfg.Polly = true
			if got := f.state().Jacek; got != "local" {
				t.Fatalf("state.jacek = %q, want local", got)
			}
			jacekBot(t, f, "pl-PL", "ivona:jacek", 1)
			jacekReplyText(t, f, "job-broken")
			stub := newPollyStub(t, jacekPollyPCM(), false)
			root, capture := speechTestEnv(t)
			t.Setenv("PATH", stub.dir)
			t.Setenv("AWS_PROFILE", "fixture")
			tool := speechTestTool(capture, "wav")
			w := jacekSpeech(t, f, "job-broken", 5*time.Second,
				func() (speechTool, error) { return tool, nil })
			assertNoSubstitute(t, w, http.StatusBadGateway, capture)
			if _, err := os.Stat(stub.called); !os.IsNotExist(err) {
				t.Fatalf("broken local adapter fell back to Polly: %v", err)
			}
			assertDirEmpty(t, root)
		})
	}
}

func TestJacekLocalTimeoutRespectsContext(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	adapter := filepath.Join(t.TempDir(), "slow-jacek")
	jacekWriteScript(t, adapter, "exec /bin/sleep 10\n")
	f.cfg.IVONAJacek = adapter
	jacekBot(t, f, "pl-PL", "ivona:jacek", 1)
	jacekReplyText(t, f, "job-slow")
	root, _ := speechTestEnv(t)
	started := time.Now()
	w := jacekSpeech(t, f, "job-slow", 150*time.Millisecond, func() (speechTool, error) {
		t.Error("system fallback ran after timeout")
		return speechTool{}, errSpeechUnsupported
	})
	if w.Code != http.StatusGatewayTimeout {
		t.Fatalf("timeout: %d: %s", w.Code, w.Body.String())
	}
	if time.Since(started) > 3*time.Second {
		t.Fatalf("timeout took %v", time.Since(started))
	}
	assertDirEmpty(t, root)
}

func TestJacekLocalFifoOutputDoesNotBlock(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	adapter := filepath.Join(t.TempDir(), "fifo-jacek")
	jacekWriteScript(t, adapter, "/usr/bin/mkfifo \"$1\"\n")
	f.cfg.IVONAJacek = adapter
	jacekBot(t, f, "pl-PL", "ivona:jacek", 1)
	jacekReplyText(t, f, "job-fifo")
	root, capture := speechTestEnv(t)
	tool := speechTestTool(capture, "wav")
	slots := make(chan struct{}, 2)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		w := httptest.NewRecorder()
		f.speechWith(w, speechRequest(`{"botId":"marvin","jobId":"job-fifo"}`),
			func() (speechTool, error) { return tool, nil }, slots, 5*time.Second)
		done <- w
	}()
	select {
	case w := <-done:
		assertNoSubstitute(t, w, http.StatusBadGateway, capture)
		if len(slots) != 0 {
			t.Fatalf("speech slot was not released: %d", len(slots))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("local adapter fifo output blocked speech")
	}
	assertDirEmpty(t, root)
}

func TestJacekLocalHungAdapterStopsBeforeParentTimeout(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	adapter := filepath.Join(t.TempDir(), "hung-jacek")
	jacekWriteScript(t, adapter, "exec /bin/sleep 10\n")
	f.cfg.IVONAJacek = adapter
	jacekBot(t, f, "pl-PL", "ivona:jacek", 1)
	jacekReplyText(t, f, "job-hung")
	root, capture := speechTestEnv(t)
	tool := speechTestTool(capture, "wav")
	w := jacekSpeech(t, f, "job-hung", 6*time.Second, func() (speechTool, error) {
		return tool, nil
	})
	assertNoSubstitute(t, w, http.StatusGatewayTimeout, capture)
	assertDirEmpty(t, root)
}

func TestJacekPollyStandardAndSSML(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.AllowOtherVoices = true
	f.cfg.Polly = true
	if got := f.state().Jacek; got != "polly" {
		t.Fatalf("state.jacek = %q, want polly", got)
	}
	jacekBot(t, f, "pl-PL", "ivona:jacek", 1.4)
	reply := `Zrobiłem <raport> & "cytaty" 'teraz'.`
	jacekReply(t, f, "job-polly", reply)
	pcm := jacekPollyPCM()
	stub := newPollyStub(t, pcm, false)
	root, _ := speechTestEnv(t)
	t.Setenv("PATH", stub.dir)
	t.Setenv("AWS_PROFILE", "speech-fixture")
	t.Setenv("AWS_REGION", "eu-central-1")
	t.Setenv("AWS_ENDPOINT_URL", "http://127.0.0.1:9")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "fixture-aws-secret")
	t.Setenv("AWS_MAX_ATTEMPTS", "9")
	t.Setenv("AWS_PAGER", "less")
	w := jacekSpeech(t, f, "job-polly", 5*time.Second, func() (speechTool, error) {
		t.Error("system speech used instead of opted-in Polly")
		return speechTool{}, errSpeechUnsupported
	})
	if w.Code != 200 {
		t.Fatalf("speech: %d: %s", w.Code, w.Body.String())
	}
	if got := w.Header().Get("X-Marvin-Voice"); got != "polly:jacek" {
		t.Fatalf("X-Marvin-Voice = %q", got)
	}
	body := w.Body.Bytes()
	if len(body) != 44+len(pcm) || string(body[:4]) != "RIFF" || string(body[8:12]) != "WAVE" ||
		binary.LittleEndian.Uint16(body[20:22]) != 1 || binary.LittleEndian.Uint16(body[22:24]) != 1 ||
		binary.LittleEndian.Uint32(body[24:28]) != 16000 || binary.LittleEndian.Uint32(body[28:32]) != 32000 ||
		binary.LittleEndian.Uint16(body[32:34]) != 2 || binary.LittleEndian.Uint16(body[34:36]) != 16 ||
		binary.LittleEndian.Uint32(body[40:44]) != uint32(len(pcm)) || !bytes.Equal(body[44:], pcm) {
		t.Fatalf("Polly audio is not 16 kHz mono 16-bit PCM WAV: % x", body[:min(len(body), 44)])
	}
	if _, err := os.Stat(stub.called); err != nil {
		t.Fatalf("Polly CLI was not called: %v", err)
	}
	argsRaw := jacekReadFile(t, stub.args)
	args := strings.Split(strings.TrimSuffix(argsRaw, "\n"), "\n")
	if len(args) < 2 || args[0] != "polly" || args[1] != "synthesize-speech" {
		t.Fatalf("aws args: %q", args)
	}
	wants := map[string]string{
		"--engine":        "standard",
		"--language-code": "pl-PL",
		"--voice-id":      "Jacek",
		"--output-format": "pcm",
		"--sample-rate":   "16000",
		"--text-type":     "ssml",
	}
	for flag, want := range wants {
		if got := speechArg(args, flag); got != want {
			t.Fatalf("aws %s = %q, want %q (args %q)", flag, got, want, args)
		}
	}
	textArg := speechArg(args, "--text")
	if !strings.HasPrefix(textArg, "file://") {
		t.Fatalf("aws --text = %q, want file://", textArg)
	}
	if !jacekHasArg(args, "--no-cli-pager") {
		t.Fatalf("aws args must disable pager: %q", args)
	}
	for _, flag := range []string{"--cli-connect-timeout", "--cli-read-timeout"} {
		value := speechArg(args, flag)
		if len(value) != 1 || value[0] < '1' || value[0] > '5' {
			t.Fatalf("aws %s = %q, want short timeout", flag, value)
		}
	}
	for _, forbidden := range []string{reply, "<raport>", "fixture-aws-secret", "Zrobiłem"} {
		if strings.Contains(argsRaw, forbidden) {
			t.Fatalf("aws args leaked %q: %q", forbidden, argsRaw)
		}
	}
	var escaped bytes.Buffer
	if err := xml.EscapeText(&escaped, []byte(reply)); err != nil {
		t.Fatal(err)
	}
	wantSSML := `<speak><prosody rate="140%">` + escaped.String() + `</prosody></speak>`
	if got := jacekReadFile(t, stub.ssml); got != wantSSML {
		t.Fatalf("SSML = %q, want %q", got, wantSSML)
	}
	env := jacekEnvMap(t, stub.env)
	for key, want := range map[string]string{
		"AWS_PROFILE":      "speech-fixture",
		"AWS_REGION":       "eu-central-1",
		"AWS_ENDPOINT_URL": "http://127.0.0.1:9",
	} {
		if env[key] != want {
			t.Fatalf("Polly env %s = %q, want %q", key, env[key], want)
		}
	}
	if env["AWS_PROFILE"] != "speech-fixture" {
		t.Fatalf("Polly env AWS_PROFILE = %q", env["AWS_PROFILE"])
	}
	if env["AWS_MAX_ATTEMPTS"] != "1" {
		t.Fatalf("Polly env AWS_MAX_ATTEMPTS = %q, want 1", env["AWS_MAX_ATTEMPTS"])
	}
	if pager, ok := env["AWS_PAGER"]; !ok || pager != "" {
		t.Fatalf("Polly env AWS_PAGER = %q, want empty", pager)
	}
	if _, ok := env["SPEECH_TEST_SECRET"]; ok {
		t.Fatal("unrelated secret env passed to Polly CLI")
	}
	assertDirEmpty(t, root)
}

func TestJacekPollyTextLimitUsesCharacters(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.AllowOtherVoices = true
	f.cfg.Polly = true
	jacekBot(t, f, "pl-PL", "ivona:jacek", 1)
	pcm := jacekPollyPCM()
	stub := newPollyStub(t, pcm, false)
	root, capture := speechTestEnv(t)
	t.Setenv("PATH", stub.dir)
	jacekReply(t, f, "job-limit", strings.Repeat("ż", maxPollyText))
	w := jacekSpeech(t, f, "job-limit", 5*time.Second, func() (speechTool, error) {
		t.Error("system speech used for Polish Jacek")
		return speechTool{}, errSpeechUnsupported
	})
	if w.Code != 200 || w.Header().Get("X-Marvin-Voice") != "polly:jacek" {
		t.Fatalf("3000 characters: %d %q: %s", w.Code, w.Header().Get("X-Marvin-Voice"), w.Body.String())
	}
	if err := os.Remove(stub.called); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(stub.args); err != nil {
		t.Fatal(err)
	}
	tooLong := strings.Repeat("ż", maxPollyText+1)
	jacekSetReply(t, f, "job-limit", tooLong)
	tool := speechTestTool(capture, "wav")
	w = jacekSpeech(t, f, "job-limit", 5*time.Second, func() (speechTool, error) {
		return tool, nil
	})
	assertNoSubstitute(t, w, http.StatusRequestEntityTooLarge, capture)
	if _, err := os.Stat(stub.called); !os.IsNotExist(err) {
		t.Fatalf("Polly called for reply above 3000 characters: %v", err)
	}
	assertDirEmpty(t, root)
}

func TestJacekPollyFailuresNeverUseSystem(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*testing.T) pollyStub
	}{
		{"missing", func(t *testing.T) pollyStub {
			dir := t.TempDir()
			return pollyStub{dir: dir, called: filepath.Join(dir, "called")}
		}},
		{"exit", func(t *testing.T) pollyStub { return newPollyStub(t, jacekPollyPCM(), true) }},
		{"silent", func(t *testing.T) pollyStub { return newPollyStub(t, make([]byte, 128), false) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := start(t, filepath.Join(t.TempDir(), "state.db"))
			f.cfg.AllowOtherVoices = true
			f.cfg.Polly = true
			jacekBot(t, f, "pl-PL", "ivona:jacek", 1)
			jacekReplyText(t, f, "job-polly-fail")
			stub := tc.setup(t)
			root, capture := speechTestEnv(t)
			t.Setenv("PATH", stub.dir)
			tool := speechTestTool(capture, "wav")
			w := jacekSpeech(t, f, "job-polly-fail", 5*time.Second,
				func() (speechTool, error) { return tool, nil })
			assertNoSubstitute(t, w, http.StatusBadGateway, capture)
			if tc.name == "missing" {
				if _, err := os.Stat(stub.called); !os.IsNotExist(err) {
					t.Fatalf("missing stub was called: %v", err)
				}
			}
			assertDirEmpty(t, root)
		})
	}
}
