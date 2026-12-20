package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

type speechHelperCapture struct {
	Stdin string            `json:"stdin"`
	Env   map[string]string `json:"env"`
	Lang  string            `json:"lang"`
	Speed string            `json:"speed"`
}

func speechHelperConfig(args []string) map[string]string {
	for i, arg := range args {
		if arg != "--" {
			continue
		}
		cfg := map[string]string{}
		for _, item := range args[i+1:] {
			key, value, ok := strings.Cut(item, "=")
			if !ok || !strings.HasPrefix(key, "helper-") {
				return nil
			}
			cfg[strings.TrimPrefix(key, "helper-")] = value
		}
		if cfg["mode"] != "" {
			return cfg
		}
	}
	return nil
}

func speechFixtureSamples() []int16 {
	samples := make([]int16, 441)
	for i := range samples {
		samples[i] = int16(1000 + 500*(i%7-3))
	}
	return samples
}

func speechFixtureWav(samples []int16) []byte {
	dataLen := len(samples) * 2
	out := make([]byte, 44+dataLen)
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], uint32(36+dataLen))
	copy(out[8:12], "WAVE")
	copy(out[12:16], "fmt ")
	binary.LittleEndian.PutUint32(out[16:20], 16)
	binary.LittleEndian.PutUint16(out[20:22], 1)
	binary.LittleEndian.PutUint16(out[22:24], 1)
	binary.LittleEndian.PutUint32(out[24:28], 22050)
	binary.LittleEndian.PutUint32(out[28:32], 44100)
	binary.LittleEndian.PutUint16(out[32:34], 2)
	binary.LittleEndian.PutUint16(out[34:36], 16)
	copy(out[36:40], "data")
	binary.LittleEndian.PutUint32(out[40:44], uint32(dataLen))
	for i, sample := range samples {
		binary.LittleEndian.PutUint16(out[44+2*i:], uint16(sample))
	}
	return out
}

func TestSpeechHelperProcess(t *testing.T) {
	cfg := speechHelperConfig(os.Args)
	if cfg == nil {
		return
	}
	text, err := io.ReadAll(os.Stdin)
	if err != nil {
		t.Fatal(err)
	}
	env := map[string]string{}
	for _, item := range os.Environ() {
		key, value, ok := strings.Cut(item, "=")
		if ok {
			env[key] = value
		}
	}
	capture, _ := json.Marshal(speechHelperCapture{Stdin: string(text), Env: env, Lang: cfg["lang"], Speed: cfg["speed"]})
	if cfg["capture"] != "" {
		if err := os.WriteFile(cfg["capture"], capture, 0600); err != nil {
			t.Fatal(err)
		}
	}
	out := cfg["out"]
	switch cfg["mode"] {
	case "wav":
		if err := os.WriteFile(out, speechFixtureWav(speechFixtureSamples()), 0600); err != nil {
			t.Fatal(err)
		}
	case "silent":
		if err := os.WriteFile(out, speechFixtureWav(make([]int16, 441)), 0600); err != nil {
			t.Fatal(err)
		}
	case "empty":
		if err := os.WriteFile(out, nil, 0600); err != nil {
			t.Fatal(err)
		}
	case "garbage":
		if err := os.WriteFile(out, []byte("not a wave file"), 0600); err != nil {
			t.Fatal(err)
		}
	case "truncated":
		audio := speechFixtureWav(speechFixtureSamples())
		if err := os.WriteFile(out, audio[:len(audio)-8], 0600); err != nil {
			t.Fatal(err)
		}
	case "fail":
		os.Exit(2)
	case "sleep":
		time.Sleep(10 * time.Second)
	default:
		t.Fatalf("unknown helper mode %q", cfg["mode"])
	}
}

func speechTestEnv(t *testing.T) (string, string) {
	t.Helper()
	base := t.TempDir()
	root := filepath.Join(base, "tmp")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	capture := filepath.Join(base, "capture.json")
	t.Setenv("TMPDIR", root)
	t.Setenv("SPEECH_TEST_SECRET", "do-not-leak")
	return root, capture
}

func speechTestTool(capture, mode string) speechTool {
	return speechTool{
		name: os.Args[0],
		args: func(b bot, out string) []string {
			return []string{
				"-test.run=^TestSpeechHelperProcess$",
				"--",
				"helper-mode=" + mode,
				"helper-out=" + out,
				"helper-capture=" + capture,
				"helper-lang=" + b.Language,
				"helper-speed=" + strconv.FormatFloat(b.Speed, 'g', -1, 64),
			}
		},
	}
}

func speechRequest(body string) *http.Request {
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/speech", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	return r
}

func speechPost(f fixture, body string) *httptest.ResponseRecorder {
	f.t.Helper()
	w := httptest.NewRecorder()
	f.ServeHTTP(w, speechRequest(body))
	return w
}

func speechPostWith(t *testing.T, f fixture, botID, jobID, mode, capture string, timeout time.Duration) *httptest.ResponseRecorder {
	t.Helper()
	f.cfg.AllowOtherVoices = true
	tool := speechTestTool(capture, mode)
	w := httptest.NewRecorder()
	f.speechWith(w, speechRequest(`{"botId":"`+botID+`","jobId":"`+jobID+`"}`),
		func() (speechTool, error) { return tool, nil }, make(chan struct{}, 1), timeout)
	return w
}

func readSpeechCapture(t *testing.T, path string) speechHelperCapture {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var capture speechHelperCapture
	if err := json.Unmarshal(raw, &capture); err != nil {
		t.Fatal(err)
	}
	return capture
}

func assertDirEmpty(t *testing.T, path string) {
	t.Helper()
	entries, err := os.ReadDir(path)
	if err != nil || len(entries) != 0 {
		t.Fatalf("temp files left behind: %v %v", entries, err)
	}
}

func TestSpeechReturnsKnownNonSilentWav(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.post("bot", `{"id":"marvin","name":"Marvin","language":"en-US","speed":1.4,"provider":"local"}`, 200)
	reply := f.turn("job-audio", "marvin", "/help")
	root, capture := speechTestEnv(t)
	w := speechPostWith(t, f, "marvin", "job-audio", "wav", capture, 5*time.Second)
	if w.Code != 200 {
		t.Fatalf("speech: %d: %s", w.Code, w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); ct != "audio/wav" {
		t.Fatalf("content type %q", ct)
	}
	expected := speechFixtureWav(speechFixtureSamples())
	if !bytes.Equal(w.Body.Bytes(), expected) {
		t.Fatalf("unexpected audio: %d bytes, want %d", w.Body.Len(), len(expected))
	}
	if bytes.Equal(w.Body.Bytes()[44:], make([]byte, len(expected)-44)) {
		t.Fatal("audio payload is silent")
	}
	got := readSpeechCapture(t, capture)
	if got.Stdin != reply {
		t.Fatalf("stdin %q, want %q", got.Stdin, reply)
	}
	if got.Lang != "en-US" || got.Speed != "1.4" {
		t.Fatalf("bot routing: %+v", got)
	}
	allowed := map[string]bool{"HOME": true, "LANG": true, "LC_ALL": true, "LC_CTYPE": true, "PATH": true, "TMPDIR": true}
	for key := range got.Env {
		if !allowed[key] {
			t.Fatalf("unexpected environment passed to child: %s", key)
		}
	}
	if _, ok := got.Env["SPEECH_TEST_SECRET"]; ok {
		t.Fatal("secret environment passed to child")
	}
	assertDirEmpty(t, root)
}

func TestSpeechPreviewUsesDraftWithoutSavingOrSending(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.IVONAJacek = newFailingJacekAdapter(t)
	preview := func(body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := speechRequest(body)
		r.URL.Path = "/api/speech/preview"
		f.ServeHTTP(w, r)
		return w
	}
	const draft = `{"language":"pl-PL","voice":"ivona:jacek","speed":1.4}`
	f.cfg.Token = "test"
	if got := preview(draft).Code; got != 401 {
		t.Fatalf("anonymous preview: %d", got)
	}
	f.cfg.Token = ""
	for _, invalid := range []string{
		`{"language":"pl-PL","voice":"ivona:jacek","speed":1,"text":"custom text"}`,
		`{"language":"pl-PL","speed":0.5}`, `{"language":"en-US","speed":1.7}`,
		`{"language":"de-DE","speed":1}`, `{"language":"en-US","speed":1,"voice":"ivona:jacek"}`,
		`{"language":"en-US","speed":1,"voice":"Samantha"}`, `{"language":"pl-PL","speed":1,"voice":"Jan"}`,
		`{"botId":"marvin","jobId":"old"}`, draft + `{}`,
	} {
		if got := preview(invalid).Code; got != 400 {
			t.Errorf("preview accepted %s: %d", invalid, got)
		}
	}
	if w := preview(draft); w.Code != 502 || !strings.Contains(w.Body.String(), "Jacek") {
		t.Errorf("failed preview: %d %.100q", w.Code, w.Body.String())
	}
	adapter := newLocalJacekAdapter(t, speechFixtureWav(speechFixtureSamples()))
	f.cfg.IVONAJacek = adapter.path
	before := f.state()
	w := preview(draft)
	if w.Code != 200 || w.Header().Get("X-Marvin-Voice") != "ivona:jacek" || !isPCMWav(w.Body.Bytes()) {
		t.Fatalf("preview: %d %.100q", w.Code, w.Body.String())
	}
	if text := jacekReadFile(t, adapter.stdin); !strings.Contains(text, "zamówić pizzę") || jacekReadFile(t, adapter.speed) != "1.4" {
		t.Fatalf("wrong preview: %q, speed %q", text, jacekReadFile(t, adapter.speed))
	}
	if after := f.state(); len(after.Bots) != len(before.Bots) || after.Bots[0] != before.Bots[0] ||
		len(after.Jobs) != len(before.Jobs) || len(after.Messages) != len(before.Messages) {
		t.Fatal("preview changed the bot, jobs or chat")
	}
}

func TestSpeechDefaultsNewBotsToJacekAndKeepsSavedPreferences(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	f := start(t, path)
	f.post("bot", `{"name":"Jaca"}`, 200)
	for _, b := range f.state().Bots {
		if b.Voice != "ivona:jacek" || b.Language != "en-US" {
			t.Errorf("new %s: voice %q, listening language %q", b.Name, b.Voice, b.Language)
		}
	}
	jacekBot(t, f, "en-US", "Samantha", 1)
	f.Close()
	f = start(t, path)
	f.post("bot", `{"id":"marvin","language":"pl-PL","speed":1.2}`, 200)
	b, err := record[bot](f.db, "bot", "marvin")
	if err != nil || b.Voice != "Samantha" || b.Language != "pl-PL" || b.Speed != 1.2 {
		t.Errorf("edited profile lost its inactive preference: %+v, %v", b, err)
	}
}

func TestSpeechOnlyLocalIvonaCanSpeakForAnySavedBot(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	adapter := newLocalJacekAdapter(t, speechFixtureWav(speechFixtureSamples()))
	f.cfg.IVONAJacek = adapter.path
	jacekReply(t, f, "job-polish", "Dzień dobry.")
	for _, selection := range [][2]string{{"pl-PL", ""}, {"pl-PL", "Zosia"}, {"pl-PL", "com.apple.voice.compact.pl-PL.Zosia"},
		{"pl-PL", "Jan"}, {"en-US", "Samantha"}, {"en-US", ""}} {
		jacekBot(t, f, selection[0], selection[1], 1.2)
		before := f.state().Bots
		w := jacekSpeech(t, f, "job-polish", 5*time.Second, func() (speechTool, error) {
			t.Error("attempted system speech")
			return speechTool{}, errSpeechUnsupported
		})
		if w.Code != 200 || w.Header().Get("X-Marvin-Voice") != "ivona:jacek" || jacekReadFile(t, adapter.stdin) != "Dzień dobry." ||
			jacekReadFile(t, adapter.speed) != "1.2" || f.state().Bots[0] != before[0] {
			t.Errorf("saved settings %v: %d %v", selection, w.Code, w.Header())
		}
	}
	f.cfg.IVONAJacek = ""
	f.cfg.Polly = true
	if mode := f.state().Jacek; mode != "" {
		t.Errorf("disabled Polly was advertised: %q", mode)
	}
	if w := speechPost(f, `{"botId":"marvin","jobId":"job-polish"}`); w.Code != 501 || !strings.Contains(w.Body.String(), "Jacek") {
		t.Errorf("missing IVONA: %d %v", w.Code, w.Header())
	}
}

func TestSpeechNamesTheSystemVoiceThatProducedTheAudio(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.AllowOtherVoices = true
	f.turn("job-fallback", "marvin", "/help")
	dir := t.TempDir()
	wav := filepath.Join(dir, "sample.wav")
	if err := os.WriteFile(wav, speechFixtureWav(speechFixtureSamples()), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		binary, voice, label string
		args                 func(bot, string) []string
	}{
		{"say", "Samantha", "Samantha", sayArgs},
		{"espeak-ng", "en-us", "eSpeak NG", espeakArgs},
		{"espeak", "en-us", "eSpeak", espeakArgs},
	} {
		t.Run(tc.binary, func(t *testing.T) {
			path := filepath.Join(dir, tc.binary)
			jacekWriteScript(t, path, `
while [ "$#" -gt 0 ]; do
  case "$1" in
    -v) voice="$2" ;;
    -o|-w) out="$2" ;;
  esac
  shift
done
[ "$voice" = `+tc.voice+` ]
/bin/cat >/dev/null
/bin/cp `+jacekShQuote(wav)+` "$out"`)
			w := jacekSpeech(t, f, "job-fallback", 5*time.Second, func() (speechTool, error) {
				return speechTool{name: path, args: tc.args}, nil
			})
			if w.Code != 200 || w.Header().Get("X-Marvin-Voice") != "system" || w.Header().Get("X-Marvin-Voice-Name") != tc.label {
				t.Fatalf("unexpected speech response: %d %v", w.Code, w.Header())
			}
		})
	}
}

func TestSpeechOnlyStoredReplyForMatchingBotAndJob(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	root, capture := speechTestEnv(t)
	f.post("bot", `{"id":"marvin","name":"Marvin","provider":"opencode"}`, 200)
	f.generate = func(context.Context, string, string) (string, error) { return "Private answer 42.", nil }
	f.post("message", `{"id":"job-model","botId":"marvin","text":"question"}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("no job")
	}
	f.generate = func(context.Context, string, string) (string, error) {
		t.Error("speech called the model")
		return "", nil
	}
	f.post("message", `{"id":"job-pending","botId":"marvin","text":"/help"}`, 200)
	var logs bytes.Buffer
	old := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(old)
	w := speechPostWith(t, f, "marvin", "job-model", "wav", capture, 5*time.Second)
	if w.Code != 200 {
		t.Fatalf("speech: %d: %s", w.Code, w.Body.String())
	}
	if got := readSpeechCapture(t, capture); got.Stdin != "Private answer 42." {
		t.Fatalf("stdin %q", got.Stdin)
	}
	if strings.Contains(logs.String(), "Private answer") {
		t.Fatalf("reply text was logged: %q", logs.String())
	}
	assertDirEmpty(t, root)
	if err := os.Remove(capture); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{
		`{"botId":"scout","jobId":"job-model"}`,
		`{"botId":"marvin","jobId":"missing"}`,
		`{"botId":"marvin","jobId":"job-pending"}`,
	} {
		w = speechPost(f, body)
		if w.Code != 404 {
			t.Fatalf("%s: %d: %s", body, w.Code, w.Body.String())
		}
		var got struct{ Error string }
		if json.Unmarshal(w.Body.Bytes(), &got) != nil || strings.TrimSpace(got.Error) == "" {
			t.Fatalf("missing error: %q", w.Body.String())
		}
	}
	for _, body := range []string{
		`{"botId":"marvin"}`,
		`{"jobId":"job-model"}`,
		`{"botId":"bad id","jobId":"job-model"}`,
		`{"botId":"marvin","jobId":"job-model","text":"arbitrary words"}`,
		`not json`,
	} {
		w = speechPost(f, body)
		if w.Code != 400 {
			t.Fatalf("%s: %d: %s", body, w.Code, w.Body.String())
		}
	}
	if _, err := os.Stat(capture); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rejected request still ran speech: %v", err)
	}
}

func TestSpeechIncludesIncomingReport(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.post("routine", `{"name":"Brief","botId":"marvin","text":"/note Build is green.","due":1,"every":0,"enabled":true,"call":true}`, 200)
	if !f.step(t.Context()) {
		t.Fatal("no job")
	}
	var report message
	for _, m := range f.state().Messages {
		if m.Role == "assistant" && m.Channel == "call" {
			report = m
		}
	}
	if report.JobID == "" {
		t.Fatal("missing report message")
	}
	root, capture := speechTestEnv(t)
	w := speechPostWith(t, f, "marvin", report.JobID, "wav", capture, 5*time.Second)
	if w.Code != 200 {
		t.Fatalf("speech: %d: %s", w.Code, w.Body.String())
	}
	if got := readSpeechCapture(t, capture); got.Stdin != report.Text || !strings.Contains(got.Stdin, "Build is green.") {
		t.Fatalf("report stdin %q, want %q", got.Stdin, report.Text)
	}
	assertDirEmpty(t, root)
}

func TestSpeechUsesExistingAuth(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.Token = "access"
	srv := httptest.NewServer(f)
	defer srv.Close()
	do := func(method, token, site string) (int, http.Header, string) {
		r, _ := http.NewRequest(method, srv.URL+"/api/speech", strings.NewReader(`{"botId":"marvin"}`))
		r.Header.Set("Content-Type", "application/json")
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		if site != "" {
			r.Header.Set("Sec-Fetch-Site", site)
		}
		resp, err := srv.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, resp.Header, string(body)
	}
	if code, _, _ := do("POST", "", ""); code != 401 {
		t.Fatalf("anonymous: %d", code)
	}
	if code, _, _ := do("POST", "access", "cross-site"); code != 403 {
		t.Fatalf("cross-site: %d", code)
	}
	code, header, body := do("POST", "access", "")
	var got struct{ Error string }
	if code != 400 || json.Unmarshal([]byte(body), &got) != nil || got.Error != "A bot and job are required" {
		t.Fatalf("authorized speech route: %d: %s", code, body)
	}
	if header.Get("Cache-Control") != "no-store" {
		t.Fatalf("cache control %q", header.Get("Cache-Control"))
	}
	if code, _, _ := do("GET", "access", ""); code == http.StatusOK {
		t.Fatal("GET speech succeeded")
	}
}

func TestSpeechMalformedOutputCleansUp(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.turn("job-errors", "marvin", "/help")
	for _, mode := range []string{"silent", "empty", "garbage", "truncated", "fail"} {
		t.Run(mode, func(t *testing.T) {
			root, capture := speechTestEnv(t)
			w := speechPostWith(t, f, "marvin", "job-errors", mode, capture, 5*time.Second)
			if w.Code != http.StatusBadGateway {
				t.Fatalf("speech: %d: %s", w.Code, w.Body.String())
			}
			var got struct{ Error string }
			if json.Unmarshal(w.Body.Bytes(), &got) != nil || strings.TrimSpace(got.Error) == "" {
				t.Fatalf("missing error: %q", w.Body.String())
			}
			if ct := w.Header().Get("Content-Type"); ct != "application/json" {
				t.Fatalf("content type %q", ct)
			}
			assertDirEmpty(t, root)
		})
	}
}

func TestSpeechUnsupportedAndBusy(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.AllowOtherVoices = true
	f.turn("job-state", "marvin", "/help")
	w := httptest.NewRecorder()
	f.speechWith(w, speechRequest(`{"botId":"marvin","jobId":"job-state"}`),
		func() (speechTool, error) { return speechTool{}, errSpeechUnsupported }, make(chan struct{}, 1), time.Second)
	if w.Code != http.StatusNotImplemented || !strings.Contains(w.Body.String(), "not supported") {
		t.Fatalf("unsupported: %d: %s", w.Code, w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("unsupported content type %q", ct)
	}

	root, capture := speechTestEnv(t)
	slots := make(chan struct{}, 1)
	slots <- struct{}{}
	tool := speechTestTool(capture, "wav")
	w = httptest.NewRecorder()
	f.speechWith(w, speechRequest(`{"botId":"marvin","jobId":"job-state"}`),
		func() (speechTool, error) { return tool, nil }, slots, time.Second)
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
		t.Fatalf("busy: %d: %s", w.Code, w.Body.String())
	}
	if _, err := os.Stat(capture); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("busy request started speech: %v", err)
	}
	assertDirEmpty(t, root)
}

func TestSpeechTimeoutStopsChildAndCleansUp(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.turn("job-slow", "marvin", "/help")
	root, capture := speechTestEnv(t)
	started := time.Now()
	w := speechPostWith(t, f, "marvin", "job-slow", "sleep", capture, 150*time.Millisecond)
	elapsed := time.Since(started)
	if w.Code != http.StatusGatewayTimeout {
		t.Fatalf("timeout: %d: %s", w.Code, w.Body.String())
	}
	if elapsed > 3*time.Second {
		t.Fatalf("timeout took %v", elapsed)
	}
	assertDirEmpty(t, root)
}

func TestSpeechRejectsLongReplyAndLargeBody(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.turn("job-long", "marvin", "/help")
	res, err := f.db.Exec(`UPDATE messages SET text=? WHERE job='job-long' AND bot='marvin' AND role='assistant'`, strings.Repeat("a", maxSpeechText+1))
	if err != nil {
		t.Fatal(err)
	}
	if n, _ := res.RowsAffected(); n != 1 {
		t.Fatalf("updated %d messages", n)
	}
	w := speechPost(f, `{"botId":"marvin","jobId":"job-long"}`)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("long reply: %d: %s", w.Code, w.Body.String())
	}
	big := `{"botId":"marvin","jobId":"job-long","pad":"` + strings.Repeat("x", maxSpeechBody) + `"}`
	w = speechPost(f, big)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("large body: %d: %s", w.Code, w.Body.String())
	}
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/speech", strings.NewReader(`{"botId":"marvin","jobId":"job-long"}`))
	w = httptest.NewRecorder()
	f.ServeHTTP(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("missing content type: %d: %s", w.Code, w.Body.String())
	}
}

func speechArg(args []string, name string) string {
	for i := 0; i+1 < len(args); i++ {
		if args[i] == name {
			return args[i+1]
		}
	}
	return ""
}

func TestSpeechWavFrameValidation(t *testing.T) {
	valid := speechFixtureWav(speechFixtureSamples())
	badBlockAlign := append([]byte(nil), valid...)
	binary.LittleEndian.PutUint16(badBlockAlign[32:34], 4)
	badByteRate := append([]byte(nil), valid...)
	binary.LittleEndian.PutUint32(badByteRate[28:32], 12345)
	shortStereo := speechFixtureWav([]int16{0x1234})
	binary.LittleEndian.PutUint16(shortStereo[22:24], 2)
	binary.LittleEndian.PutUint16(shortStereo[32:34], 4)
	binary.LittleEndian.PutUint32(shortStereo[28:32], 22050*4)
	unaligned := make([]byte, 44+3)
	copy(unaligned, valid[:44])
	binary.LittleEndian.PutUint32(unaligned[4:8], 36+3)
	binary.LittleEndian.PutUint32(unaligned[40:44], 3)
	copy(unaligned[44:], []byte{1, 0, 2})
	for _, tc := range []struct {
		name string
		data []byte
		want bool
	}{
		{"valid mono", valid, true},
		{"silent mono", speechFixtureWav(make([]int16, 441)), false},
		{"short stereo", shortStereo, false},
		{"bad block align", badBlockAlign, false},
		{"bad byte rate", badByteRate, false},
		{"unaligned mono data", unaligned, false},
	} {
		if got := isPCMWav(tc.data); got != tc.want {
			t.Fatalf("%s: isPCMWav = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestSpeechToolArgsSelectLanguageAndRate(t *testing.T) {
	if got := speechArg(sayArgs(bot{Language: "en-US", Speed: 1}, "out.wav"), "-v"); got != "Samantha" {
		t.Fatalf("say English voice %q", got)
	}
	if got := speechArg(sayArgs(bot{Language: "en-US", Speed: 1}, "out.wav"), "-r"); got != "175" {
		t.Fatalf("say rate %q", got)
	}
	if got := speechArg(espeakArgs(bot{Language: "pl-PL", Speed: 0.6}, "out.wav"), "-v"); got != "pl" {
		t.Fatalf("espeak Polish voice %q", got)
	}
	if got := speechArg(espeakArgs(bot{Language: "en-US", Speed: 1}, "out.wav"), "-s"); got != "175" {
		t.Fatalf("espeak rate %q", got)
	}
	if speechRate(0.1) != 80 || speechRate(9) != 350 {
		t.Fatal("speech rate is not clamped")
	}
}
