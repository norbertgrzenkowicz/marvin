package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type decoder struct {
	decode func(context.Context, []byte, string) (text, language string, err error)
	free   func()
}

type transcriber struct {
	slots chan struct{}
	busy  chan struct{}
	ready chan struct{}
	model decoder
}

var openWhisper func(string) decoder

func localTranscriber() *transcriber {
	model := os.Getenv("MARVIN_WHISPER_MODEL")
	info, err := os.Stat(model)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	cli, err := exec.LookPath("whisper-cli")
	if err != nil && openWhisper == nil {
		return nil
	}
	return prepareTranscriber(func() decoder {
		if openWhisper != nil {
			if native := openWhisper(model); native.decode != nil {
				return native
			}
			log.Print("Could not load local Whisper model")
		}
		if cli == "" {
			return decoder{}
		}
		return whisperCLI(cli, model)
	})
}

func prepareTranscriber(load func() decoder) *transcriber {
	t := &transcriber{
		slots: make(chan struct{}, 8),
		busy:  make(chan struct{}, 1),
		ready: make(chan struct{}),
	}
	go func() {
		t.model = load()
		close(t.ready)
	}()
	return t
}

func (t *transcriber) Close() {
	t.busy <- struct{}{}
	defer func() { <-t.busy }()
	<-t.ready
	if t.model.free != nil {
		t.model.free()
	}
	t.model = decoder{}
}

var spokenText = regexp.MustCompile(`[\pL\pN]`)

func (t *transcriber) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	lang := r.URL.Query().Get("lang")
	if (lang != "auto" && lang != "en" && lang != "pl") || r.Header.Get("Content-Type") != "application/octet-stream" {
		http.Error(w, "Expected PCM audio with auto, en or pl language", 400)
		return
	}
	select {
	case t.slots <- struct{}{}:
		defer func() { <-t.slots }()
	default:
		http.Error(w, "Transcription queue full", 503)
		return
	}
	pcm, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 61*32000))
	if err != nil || len(pcm) == 0 || len(pcm)%2 != 0 {
		http.Error(w, "Invalid audio", 400)
		return
	}
	if !audibleSpeech(pcm) {
		http.Error(w, "No speech detected", 422)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	select {
	case t.busy <- struct{}{}:
		defer func() { <-t.busy }()
	case <-ctx.Done():
		http.Error(w, "Transcription cancelled", 502)
		return
	}
	select {
	case <-t.ready:
	case <-ctx.Done():
		http.Error(w, "Transcription cancelled", 502)
		return
	}
	if t.model.decode == nil {
		http.Error(w, "Transcription unavailable", 503)
		return
	}
	text, language, err := t.model.decode(ctx, pcm, lang)
	if err != nil || ctx.Err() != nil {
		http.Error(w, "Local transcription failed", 502)
		return
	}
	if (language != "pl" && language != "en") || !spokenText.MatchString(text) {
		http.Error(w, "Choose Polish or English", 422)
		return
	}
	replyJSON(w, 200, map[string]string{"text": strings.TrimSpace(text), "language": language})
}

func audibleSpeech(pcm []byte) bool {
	const frame = 320 // 20 ms at 16 kHz
	voiced := 0
	for len(pcm) >= 2*frame {
		var sum, power int64
		for i := 0; i < 2*frame; i += 2 {
			v := int64(int16(binary.LittleEndian.Uint16(pcm[i:])))
			sum += v
			power += v * v
		}
		if power*frame-sum*sum > (128*frame)*(128*frame) {
			voiced++
			if voiced >= 4 {
				return true
			}
		}
		pcm = pcm[2*frame:]
	}
	return false
}

var whisperDetection = regexp.MustCompile(`auto-detected language: (en|pl) \(p = ([0-9.]+)\)`)

func bilingualLanguage(pl, en, top float32, short bool) string {
	if short && max(pl, en) < 0.85 {
		return ""
	}
	if top >= 0.5 && top > max(pl, en) {
		return ""
	}
	// Whisper often ranks English first on non-speech, even when its score is low.
	switch {
	case pl >= 0.125 && pl >= 1.5*en:
		return "pl"
	case en >= 0.25 && en >= 1.5*pl:
		return "en"
	}
	return ""
}

func detectedLanguage(log string) string {
	match := whisperDetection.FindStringSubmatch(log)
	if match == nil {
		return ""
	}
	p, err := strconv.ParseFloat(match[2], 64)
	if err != nil || p < 0.5 || p > 1 {
		return ""
	}
	return match[1]
}

func whisperCLI(cli, model string) decoder {
	return decoder{decode: func(ctx context.Context, pcm []byte, lang string) (string, string, error) {
		cmd := exec.CommandContext(ctx, cli, "-m", model, "-l", lang, "-nt", "-sns", "-otxt", "-of", "-", "-f", "-")
		var diagnostics bytes.Buffer
		cmd.Stderr = &diagnostics
		cmd.Stdin = bytes.NewReader(wrapPCM(pcm, 16000))
		out, err := cmd.Output()
		if lang == "auto" {
			lang = detectedLanguage(diagnostics.String())
		}
		return string(out), lang, err
	}}
}
