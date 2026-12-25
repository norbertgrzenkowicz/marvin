package main

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func streamingJacek(t *testing.T, body string) (fixture, string) {
	t.Helper()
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
	dir = filepath.Join(dir, "Marvin", "ivona-jacek")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	adapter := newLocalJacekAdapter(t, speechFixtureWav(speechFixtureSamples()))
	jacekWriteScript(t, filepath.Join(dir, "speak"), "exec "+jacekShQuote(adapter.path)+` "$@"`)
	jacekWriteScript(t, filepath.Join(dir, "speak-stream"), `cd "$(dirname "$0")"
echo "$1" >> launches
while read -r id size; do
  head -c "$size" >> input
  printf '%s ' "$id"
  `+body+`
done
`)
	f := start(t, filepath.Join(home, "state.db"))
	f.cfg.IVONAJacek, _ = jacekHostSettings()
	jacekReply(t, f, "hello", "Dzień dobry!")
	return f, dir
}

func TestJacekStreamReuseAndSpeed(t *testing.T) {
	f, dir := streamingJacek(t, `printf '4\n\001\002\003\004'`)
	for _, speed := range []float64{1, 1, 1.25} {
		jacekBot(t, f, "pl-PL", jacekVoiceID, speed)
		w := jacekSpeech(t, f, "hello", time.Second, defaultSpeechTool)
		if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), wrapPCM([]byte{1, 2, 3, 4}, 16000)) {
			t.Fatalf("wanted stream audio, got status %d, %d bytes", w.Code, w.Body.Len())
		}
		jacekSetReply(t, f, "hello", "Kolejny tekst.")
	}
	if got := jacekReadFile(t, filepath.Join(dir, "launches")); got != "1\n1.25\n" {
		t.Fatalf("worker launches at speeds %q", got)
	}
	if got := jacekReadFile(t, filepath.Join(dir, "input")); got != "Dzień dobry!Kolejny tekst.Kolejny tekst." {
		t.Fatalf("adapter input %q", got)
	}
}

func TestJacekStreamFallback(t *testing.T) {
	for _, command := range []string{`printf '999999999\n'`, `printf '2\n\000\000'`, `printf '42\nabc'; exit 1`} {
		t.Run(command, func(t *testing.T) {
			f, dir := streamingJacek(t, command)
			w := jacekSpeech(t, f, "hello", 2*time.Second, defaultSpeechTool)
			if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), speechFixtureWav(speechFixtureSamples())) {
				t.Fatal("broken stream did not fall back to local Jacek")
			}
			if got := jacekReadFile(t, filepath.Join(dir, "input")); got != "Dzień dobry!" {
				t.Fatal("stream not attempted")
			}
		})
	}
}

func TestJacekStreamHonorsExplicitAdapter(t *testing.T) {
	f, dir := streamingJacek(t, `exit 1`)
	t.Setenv("MARVIN_IVONA_JACEK", f.cfg.IVONAJacek)
	w := jacekSpeech(t, f, "hello", time.Second, defaultSpeechTool)
	if _, err := os.Stat(filepath.Join(dir, "launches")); !os.IsNotExist(err) || w.Code != 200 {
		t.Fatal("explicit adapter was not used exclusively")
	}
}

func TestJacekStreamStallPreservesFallbackBudget(t *testing.T) {
	f, dir := streamingJacek(t, `sleep 10`)
	path := filepath.Join(dir, "speak")
	adapter := jacekReadFile(t, path)
	jacekWriteScript(t, path, "sleep 2.5\n"+adapter)
	w := jacekSpeech(t, f, "hello", 8*time.Second, defaultSpeechTool)
	if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), speechFixtureWav(speechFixtureSamples())) {
		t.Fatalf("healthy fallback lost its time budget, status %d", w.Code)
	}
}

func TestJacekStreamRejectsStaleAudio(t *testing.T) {
	f, _ := streamingJacek(t, `printf '2\n\001\002%s 2\n\003\004' "$id"`)
	first := jacekSpeech(t, f, "hello", time.Second, defaultSpeechTool)
	if first.Code != 200 || !bytes.Equal(first.Body.Bytes(), wrapPCM([]byte{1, 2}, 16000)) {
		t.Fatal("first reply failed")
	}
	jacekSetReply(t, f, "hello", "Druga odpowiedź.")
	next := jacekSpeech(t, f, "hello", time.Second, defaultSpeechTool)
	if next.Code != 200 || !bytes.Equal(next.Body.Bytes(), speechFixtureWav(speechFixtureSamples())) {
		t.Fatal("extra audio from the previous request reached the next reply")
	}
}

func TestJacekStreamCancellationRestartsWorker(t *testing.T) {
	f, dir := streamingJacek(t, `if [ ! -f blocked ]; then touch blocked; sleep 6; fi
  printf '2\n\001\002'`)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		r := speechRequest(`{"botId":"marvin","jobId":"hello"}`).WithContext(ctx)
		f.speech(httptest.NewRecorder(), r)
	}()
	deadline := time.After(2 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(dir, "blocked")); err == nil {
			break
		}
		select {
		case <-done:
			t.Fatal("stream did not receive request")
		case <-deadline:
			t.Fatal("stream failed to start")
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancelled stream is still blocking the call")
	}
	w := jacekSpeech(t, f, "hello", time.Second, defaultSpeechTool)
	if w.Code != 200 || !bytes.Equal(w.Body.Bytes(), wrapPCM([]byte{1, 2}, 16000)) {
		t.Fatal("new request could not use a clean worker")
	}
	if got := jacekReadFile(t, filepath.Join(dir, "launches")); got != "1\n1\n" {
		t.Fatalf("expected a fresh worker, got %q", got)
	}
}
