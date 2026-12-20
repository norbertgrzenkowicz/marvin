package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	jacekVoiceID        = "ivona:jacek"
	maxPollyText        = 3000
	pollySampleRate     = 16000
	pollyConnectTimeout = 2
	pollyReadTimeout    = 3
	pollyAttemptTimeout = 5 * time.Second
	localJacekTimeout   = 4 * time.Second
)

var errSpeechTooLong = errors.New("reply is too long")

func jacekHostSettings() (string, bool) {
	local, explicit := os.LookupEnv("MARVIN_IVONA_JACEK")
	if !explicit {
		if dir, err := os.UserConfigDir(); err == nil && filepath.IsAbs(dir) {
			path := filepath.Join(dir, "Marvin", "ivona-jacek", "speak")
			if file, err := os.Stat(path); err == nil && file.Mode().IsRegular() && file.Mode()&0111 != 0 {
				local = path
			}
		}
	}
	polly := strings.TrimSpace(os.Getenv("MARVIN_POLLY")) == "1"
	return strings.TrimSpace(local), polly
}

func (a *app) jacekMode() string {
	if a.cfg.IVONAJacek != "" {
		return "local"
	}
	if a.cfg.AllowOtherVoices && a.cfg.Polly {
		return "polly"
	}
	return ""
}

func pollyEnv() []string {
	env := speechEnv()
	for _, item := range os.Environ() {
		key, _, ok := strings.Cut(item, "=")
		if !ok || !strings.HasPrefix(key, "AWS_") || key == "AWS_MAX_ATTEMPTS" || key == "AWS_PAGER" {
			continue
		}
		env = append(env, item)
	}
	return append(env, "AWS_MAX_ATTEMPTS=1", "AWS_PAGER=")
}

func localJacekTool(adapter string) (speechTool, error) {
	if !filepath.IsAbs(adapter) {
		return speechTool{}, errors.New("local Jacek adapter must be an absolute executable path")
	}
	return speechTool{
		name: adapter,
		args: func(b bot, out string) []string {
			return []string{out, strconv.FormatFloat(b.Speed, 'f', -1, 64)}
		},
	}, nil
}

func pollySSML(b bot, text string) (string, error) {
	var escaped bytes.Buffer
	if err := xml.EscapeText(&escaped, []byte(text)); err != nil {
		return "", err
	}
	rate := max(50, min(200, int(math.Round(b.Speed*100))))
	return `<speak><prosody rate="` + strconv.Itoa(rate) + `%">` + escaped.String() + `</prosody></speak>`, nil
}

func synthesizePollyJacek(ctx context.Context, b bot, text string) ([]byte, error) {
	if utf8.RuneCountInString(text) > maxPollyText {
		return nil, errSpeechTooLong
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	aws, err := exec.LookPath("aws")
	if err != nil {
		return nil, err
	}
	ssml, err := pollySSML(b, text)
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp("", "marvin-polly-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	textPath := filepath.Join(dir, "speech.ssml")
	if err := os.WriteFile(textPath, []byte(ssml), 0600); err != nil {
		return nil, err
	}
	pcmPath := filepath.Join(dir, "speech.pcm")
	args := []string{
		"polly", "synthesize-speech",
		"--no-cli-pager",
		"--cli-connect-timeout", strconv.Itoa(pollyConnectTimeout),
		"--cli-read-timeout", strconv.Itoa(pollyReadTimeout),
		"--engine", "standard",
		"--language-code", "pl-PL",
		"--voice-id", "Jacek",
		"--output-format", "pcm",
		"--sample-rate", "16000",
		"--text-type", "ssml",
		"--text", "file://" + filepath.ToSlash(textPath),
		pcmPath,
	}
	attemptCtx, cancel := context.WithTimeout(ctx, pollyAttemptTimeout)
	defer cancel()
	cmd := exec.CommandContext(attemptCtx, aws, args...)
	cmd.Env = pollyEnv()
	if err := runSpeechCommand(attemptCtx, cmd); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	pcm, err := readSpeechFile(pcmPath, maxSpeechAudio-44)
	if err != nil {
		return nil, err
	}
	if !pcmSound(pcm) {
		return nil, errors.New("invalid audio")
	}
	return wrapPCM(pcm, pollySampleRate), nil
}

func pcmSound(data []byte) bool {
	if len(data) < 2 || len(data)%2 != 0 {
		return false
	}
	for i := 0; i+1 < len(data); i += 2 {
		if binary.LittleEndian.Uint16(data[i:i+2]) != 0 {
			return true
		}
	}
	return false
}

func wrapPCM(pcm []byte, rate uint32) []byte {
	out := make([]byte, 44+len(pcm))
	copy(out[0:4], "RIFF")
	binary.LittleEndian.PutUint32(out[4:8], uint32(36+len(pcm)))
	copy(out[8:12], "WAVE")
	copy(out[12:16], "fmt ")
	binary.LittleEndian.PutUint32(out[16:20], 16)
	binary.LittleEndian.PutUint16(out[20:22], 1)
	binary.LittleEndian.PutUint16(out[22:24], 1)
	binary.LittleEndian.PutUint32(out[24:28], rate)
	binary.LittleEndian.PutUint32(out[28:32], rate*2)
	binary.LittleEndian.PutUint16(out[32:34], 2)
	binary.LittleEndian.PutUint16(out[34:36], 16)
	copy(out[36:40], "data")
	binary.LittleEndian.PutUint32(out[40:44], uint32(len(pcm)))
	copy(out[44:], pcm)
	return out
}
