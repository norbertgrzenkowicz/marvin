package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"
)

func TestBilingualDetection(t *testing.T) {
	for log, want := range map[string]string{
		"whisper_full_with_state: auto-detected language: pl (p = 0.999024)\n": "pl",
		"auto-detected language: en (p = 0.958441)":                            "en",
		"auto-detected language: pl (p = 0.200000)":                            "",
		"auto-detected language: de (p = 0.999000)":                            "",
		"": "",
	} {
		if got := detectedLanguage(log); got != want {
			t.Errorf("%q: got %q want %q", log, got, want)
		}
	}
}

func TestBilingualProbabilities(t *testing.T) {
	for _, tc := range []struct {
		name        string
		pl, en, top float32
		want        string
	}{
		{"Witaj", .15042, .00963, .4458, "pl"},
		{"Halo, halo", .23235, .10785, .3226, "pl"},
		{"Halo with pauses", .27371, .15275, .27371, "pl"},
		{"English", .00022, .97686, .97686, "en"},
		{"English with weak third language", .04, .37, .42, "en"},
		{"close call", .47, .52, .52, ""},
		{"tiny bilingual share", .003, .061, .31, ""},
		{"confident third language", .22, .01, .73, ""},
		{"French", .00004, .00150, .9969, ""},
		{"noise", .00833, .16698, .16698, ""},
		{"no scores", 0, 0, 0, ""},
	} {
		if got := bilingualLanguage(tc.pl, tc.en, tc.top, false); got != tc.want {
			t.Errorf("%s: got %q want %q", tc.name, got, tc.want)
		}
	}
}

func TestShortContextNeedsClearLanguage(t *testing.T) {
	for _, tc := range []struct {
		name        string
		pl, en, top float32
		want        string
	}{
		{"Cześć", .99247, .00143, .99247, "pl"},
		{"English", .00071, .91648, .91648, "en"},
		{"Jak leci needs full context", .0971, .00594, .3519, ""},
		{"Hej Marvin needs full context", .48383, .37189, .48383, ""},
		{"Siema mistaken for English", .00575, .37952, .37952, ""},
		{"Cześć Marvin without a pause", .70185, .09244, .70185, ""},
	} {
		if got := bilingualLanguage(tc.pl, tc.en, tc.top, true); got != tc.want {
			t.Errorf("%s: got %q want %q", tc.name, got, tc.want)
		}
	}
}

func transcribeRequest(ctx context.Context, h http.Handler, lang string, pcm []byte, token string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(ctx, "POST", "http://127.0.0.1/api/transcribe?lang="+lang, bytes.NewReader(pcm))
	r.Header.Set("Content-Type", "application/octet-stream")
	r.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestTranscribeSilenceAndInvalidPCM(t *testing.T) {
	f := start(t, filepath.Join(t.TempDir(), "state.db"))
	f.cfg.Token = "test"
	tr := prepareTranscriber(func() decoder { return decoder{} })
	defer tr.Close()
	handler := f.app.handler(fstest.MapFS{}, tr)
	silence := make([]byte, 32000)
	click := make([]byte, 32000)
	click[201] = 127
	for _, tc := range []struct {
		name, lang, token string
		pcm               []byte
		status            int
	}{
		{"wrong token", "en", "wrong", silence, 401},
		{"unsupported language", "es", "test", silence, 400},
		{"empty", "pl", "test", nil, 400},
		{"odd", "pl", "test", []byte{1, 2, 3}, 400},
		{"too large", "pl", "test", make([]byte, 61*32000+2), 400},
		{"silence", "auto", "test", silence, 422},
		{"click", "en", "test", click, 422},
		{"near silence", "pl", "test", bytes.Repeat([]byte{1, 0, 255, 255}, 8000), 422},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := transcribeRequest(t.Context(), handler, tc.lang, tc.pcm, tc.token)
			if w.Code != tc.status {
				t.Fatalf("got %d %q, want %d", w.Code, w.Body, tc.status)
			}
		})
	}
}

func TestTranscribeResults(t *testing.T) {
	tr := prepareTranscriber(func() decoder {
		return decoder{decode: func(_ context.Context, pcm []byte, lang string) (string, string, error) {
			switch pcm[0] {
			case 1:
				return "  Halo, halo.\n", "pl", nil
			case 2:
				return "Hello!", lang, nil
			case 3:
				return " . ", "en", nil
			default:
				return "Uncertain", "", nil
			}
		}}
	})
	defer tr.Close()
	for _, tc := range []struct {
		input              byte
		lang, want, result string
	}{
		{1, "auto", "pl", "Halo, halo."},
		{2, "en", "en", "Hello!"},
		{3, "auto", "", ""},
		{4, "auto", "", ""},
	} {
		pcm := bytes.Repeat([]byte{tc.input, 20, 0, 236}, 8000)
		w := transcribeRequest(t.Context(), tr, tc.lang, pcm, "")
		if tc.result == "" {
			if w.Code != 422 {
				t.Errorf("uncertain %d: %d %q", tc.input, w.Code, w.Body)
			}
			continue
		}
		var got struct{ Text, Language string }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Text != tc.result || got.Language != tc.want {
			t.Errorf("%d: %d %q", tc.input, w.Code, w.Body)
		}
	}
}

func TestPrewarmSerialCancellationAndClose(t *testing.T) {
	started, decoding, released := make(chan struct{}), make(chan struct{}), make(chan struct{})
	tr := prepareTranscriber(func() decoder {
		close(started)
		return decoder{
			decode: func(ctx context.Context, _ []byte, _ string) (string, string, error) {
				close(decoding)
				<-ctx.Done()
				return "", "", ctx.Err()
			},
			free: func() { close(released) },
		}
	})
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("model loading did not start before first request")
	}
	pcm := bytes.Repeat([]byte{0, 20, 0, 236}, 8000)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- transcribeRequest(ctx, tr, "auto", pcm, "") }()
	select {
	case <-decoding:
	case <-ctx.Done():
		t.Fatal("transcription did not start")
	}
	waiting, stopWaiting := context.WithTimeout(ctx, 30*time.Millisecond)
	defer stopWaiting()
	if w := transcribeRequest(waiting, tr, "en", pcm, ""); w.Code != 502 || waiting.Err() == nil {
		t.Errorf("second session should wait for the decoder until cancelled: %d", w.Code)
	}
	go tr.Close()
	select {
	case <-released:
		t.Fatal("released model during transcription")
	default:
	}
	cancel()
	if w := <-done; w.Code == 200 {
		t.Fatal("accepted cancelled transcription")
	}
	tr.Close()
	select {
	case <-released:
	default:
		t.Fatal("leaked model")
	}
	if w := transcribeRequest(t.Context(), tr, "en", pcm, ""); w.Code != 503 {
		t.Fatalf("transcription after close: %d", w.Code)
	}
}
