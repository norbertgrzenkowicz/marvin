package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var whisperDetection = regexp.MustCompile(`auto-detected language: (en|pl) \(p = ([0-9.]+)\)`)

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

func localTranscriber() http.HandlerFunc {
	model := os.Getenv("MARVIN_WHISPER_MODEL")
	info, err := os.Stat(model)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	cli, err := exec.LookPath("whisper-cli")
	if err != nil {
		return nil
	}
	busy := make(chan struct{}, 1)
	return func(w http.ResponseWriter, r *http.Request) {
		lang := r.URL.Query().Get("lang")
		if (lang != "auto" && lang != "en" && lang != "pl") || r.Header.Get("Content-Type") != "application/octet-stream" {
			http.Error(w, "Expected PCM audio with auto, en or pl language", 400)
			return
		}
		pcm, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 61*32000))
		if err != nil || !pcmSound(pcm) {
			http.Error(w, "Invalid or silent audio", 400)
			return
		}
		select {
		case busy <- struct{}{}:
			defer func() { <-busy }()
		default:
			http.Error(w, "Transcription in progress", 503)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, cli, "-m", model, "-l", lang, "-nt", "-sns", "-otxt", "-of", "-", "-f", "-")
		var diagnostics bytes.Buffer
		cmd.Stderr = &diagnostics
		cmd.Stdin = bytes.NewReader(wrapPCM(pcm, 16000))
		out, err := cmd.Output()
		if err != nil {
			http.Error(w, "Local transcription failed", 502)
			return
		}
		if lang == "auto" {
			lang = detectedLanguage(diagnostics.String())
			if lang == "" {
				http.Error(w, "Choose Polish or English", 422)
				return
			}
		}
		replyJSON(w, 200, map[string]string{"text": strings.TrimSpace(string(out)), "language": lang})
	}
}
