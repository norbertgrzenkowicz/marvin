package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"marvin/internal/cli"
)

const (
	maxSpeechBody     = 4 << 10
	maxSpeechText     = 4000
	maxSpeechAudio    = 32 << 20
	speechBaseRate    = 175
	speechTimeout     = 30 * time.Second
	speechConcurrency = 2
)

var (
	errSpeechUnsupported = errors.New("Reading replies aloud is not supported on this device.")
	speechSlots          = make(chan struct{}, speechConcurrency)
)

type speechTool struct {
	name string
	args func(b bot, out string) []string
}

func defaultSpeechTool() (speechTool, error) {
	if runtime.GOOS == "darwin" {
		info, err := os.Stat("/usr/bin/say")
		if err == nil && !info.IsDir() {
			return speechTool{name: "/usr/bin/say", args: sayArgs}, nil
		}
		return speechTool{}, errSpeechUnsupported
	}
	if runtime.GOOS == "linux" {
		for _, name := range []string{"espeak-ng", "espeak"} {
			if path, err := exec.LookPath(name); err == nil {
				return speechTool{name: path, args: espeakArgs}, nil
			}
		}
	}
	return speechTool{}, errSpeechUnsupported
}

func speechRate(speed float64) int {
	return max(80, min(350, int(math.Round(speechBaseRate*speed))))
}

func (tool speechTool) systemVoiceName() string {
	switch filepath.Base(tool.name) {
	case "say":
		return "Samantha"
	case "espeak-ng":
		return "eSpeak NG"
	case "espeak":
		return "eSpeak"
	}
	return ""
}

func sayArgs(b bot, out string) []string {
	return []string{"-o", out, "--file-format=WAVE", "--data-format=LEI16@22050", "-v", "Samantha", "-r", strconv.Itoa(speechRate(b.Speed))}
}

func espeakArgs(b bot, out string) []string {
	voice := "en-us"
	if b.Language == "pl-PL" {
		voice = "pl"
	}
	return []string{"-v", voice, "-s", strconv.Itoa(speechRate(b.Speed)), "-w", out}
}

func speechFail(w http.ResponseWriter, code int, msg string) {
	replyJSON(w, code, map[string]string{"error": msg})
}

func (a *app) speech(w http.ResponseWriter, r *http.Request) {
	a.speechWith(w, r, defaultSpeechTool, speechSlots, speechTimeout)
}

func speechSynthError(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		return
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		speechFail(w, http.StatusGatewayTimeout, "Reading the reply took too long. Try again.")
		return
	}
	speechFail(w, http.StatusBadGateway, "Could not read this reply aloud. Try again.")
}

func decodeSpeech(w http.ResponseWriter, r *http.Request, req any) bool {
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if ct != "application/json" {
		speechFail(w, http.StatusBadRequest, "Expected JSON")
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxSpeechBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(req); err != nil || dec.Decode(new(any)) != io.EOF {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			speechFail(w, http.StatusRequestEntityTooLarge, "Request is too large")
		} else {
			speechFail(w, http.StatusBadRequest, "Invalid request")
		}
		return false
	}
	return true
}

func (a *app) speechPreview(w http.ResponseWriter, r *http.Request) {
	var draft struct {
		Language string  `json:"language"`
		Voice    string  `json:"voice"`
		Speed    float64 `json:"speed"`
	}
	if !decodeSpeech(w, r, &draft) {
		return
	}
	if draft.Speed < 0.6 || draft.Speed > 1.6 || draft.Language != "pl-PL" || draft.Voice != jacekVoiceID {
		speechFail(w, http.StatusBadRequest, "Invalid voice settings")
		return
	}
	const text = "Dobry wieczór. Chciałbym zamówić pizzę."
	b := bot{Language: draft.Language, Voice: draft.Voice, Speed: draft.Speed}
	a.renderSpeech(w, r, b, text, defaultSpeechTool, speechSlots, speechTimeout)
}

func (a *app) speechWith(w http.ResponseWriter, r *http.Request, findTool func() (speechTool, error), slots chan struct{}, timeout time.Duration) {
	var req struct {
		BotID string `json:"botId"`
		JobID string `json:"jobId"`
	}
	if !decodeSpeech(w, r, &req) {
		return
	}
	if !validID.MatchString(req.BotID) || !validID.MatchString(req.JobID) {
		speechFail(w, http.StatusBadRequest, "A bot and job are required")
		return
	}
	var text string
	err := a.db.QueryRow(`SELECT COALESCE(NULLIF(spoken,''),text) FROM messages LEFT JOIN answers ON message=messages.id WHERE job=? AND bot=? AND role='assistant' LIMIT 1`, req.JobID, req.BotID).Scan(&text)
	if errors.Is(err, sql.ErrNoRows) || err == nil && strings.TrimSpace(text) == "" {
		speechFail(w, http.StatusNotFound, "No reply is ready to read aloud")
		return
	}
	if err != nil {
		speechFail(w, http.StatusInternalServerError, "Could not load the reply")
		return
	}
	if utf8.RuneCountInString(text) > maxSpeechText {
		speechFail(w, http.StatusRequestEntityTooLarge, "This reply is too long to read aloud")
		return
	}
	b, err := record[bot](a.db, "bot", req.BotID)
	if errors.Is(err, sql.ErrNoRows) {
		speechFail(w, http.StatusNotFound, "Bot not found")
		return
	}
	if err != nil {
		speechFail(w, http.StatusInternalServerError, "Could not load the bot")
		return
	}
	if b.Language != "en-US" && b.Language != "pl-PL" {
		speechFail(w, http.StatusNotImplemented, "Reading replies aloud is not supported for this bot language.")
		return
	}
	a.renderSpeech(w, r, b, text, findTool, slots, timeout)
}

func (a *app) renderSpeech(w http.ResponseWriter, r *http.Request, b bot, text string, findTool func() (speechTool, error), slots chan struct{}, timeout time.Duration) {
	if !a.cfg.AllowOtherVoices {
		b.Language, b.Voice = "pl-PL", jacekVoiceID
	}
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	default:
		w.Header().Set("Retry-After", "1")
		speechFail(w, http.StatusServiceUnavailable, "Speech is busy. Try again in a moment.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()
	engine := "system"
	var audio []byte
	var err error
	if b.Language == "pl-PL" {
		voice := strings.TrimSpace(b.Voice)
		if voice != "" && voice != jacekVoiceID && !strings.Contains(strings.ToLower(voice), "zosia") {
			speechFail(w, http.StatusNotImplemented, "The selected voice is unavailable on this device.")
			return
		}
		switch {
		case a.cfg.IVONAJacek != "":
			engine = jacekVoiceID
			tool, toolErr := localJacekTool(a.cfg.IVONAJacek)
			if toolErr != nil {
				err = toolErr
			} else {
				budget := max(localJacekTimeout, time.Duration(utf8.RuneCountInString(text))*7*time.Millisecond)
				attemptCtx, cancel := context.WithTimeout(ctx, budget)
				var ok bool
				audio, ok = a.streamSpeech(attemptCtx, b, text)
				if !ok && attemptCtx.Err() == nil {
					audio, err = synthesizeSpeech(attemptCtx, tool, b, text)
				}
				if attemptCtx.Err() != nil {
					err = attemptCtx.Err()
				}
				cancel()
			}
		case a.cfg.AllowOtherVoices && a.cfg.Polly && voice == jacekVoiceID:
			engine = "polly:jacek"
			audio, err = synthesizePollyJacek(ctx, b, text)
		default:
			speechFail(w, http.StatusNotImplemented, "IVONA Jacek is not configured.")
			return
		}
		if err != nil {
			switch {
			case r.Context().Err() != nil:
			case errors.Is(err, errSpeechTooLong):
				speechFail(w, http.StatusRequestEntityTooLarge, "This reply is too long for Polly Jacek.")
			case errors.Is(err, context.DeadlineExceeded):
				speechFail(w, http.StatusGatewayTimeout, "Jacek took too long to respond. Try again.")
			default:
				speechFail(w, http.StatusBadGateway, "Jacek is unavailable. Check the voice engine and try again.")
			}
			return
		}
	} else {
		tool, toolErr := findTool()
		if toolErr != nil {
			speechFail(w, http.StatusNotImplemented, errSpeechUnsupported.Error())
			return
		}
		audio, err = synthesizeSpeech(ctx, tool, b, text)
		if err != nil {
			speechSynthError(w, r, err)
			return
		}
		if name := tool.systemVoiceName(); name != "" {
			w.Header().Set("X-Marvin-Voice-Name", name)
		}
	}
	w.Header().Set("Content-Type", "audio/wav")
	w.Header().Set("X-Marvin-Voice", engine)
	w.Header().Set("Content-Length", strconv.Itoa(len(audio)))
	w.WriteHeader(http.StatusOK)
	w.Write(audio)
}

func speechEnv() []string {
	var env []string
	for _, key := range []string{"HOME", "LANG", "LC_ALL", "LC_CTYPE", "PATH", "TMPDIR"} {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

func runSpeechCommand(ctx context.Context, cmd *exec.Cmd) error {
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	cmd.WaitDelay = 2 * time.Second
	if err := cli.Run(ctx, cmd); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return nil
}

func readSpeechFile(path string, max int) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, errors.New("no audio was produced")
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("invalid audio")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, errors.New("no audio was produced")
	}
	defer f.Close()
	audio, err := io.ReadAll(io.LimitReader(f, int64(max)+1))
	if err != nil {
		return nil, err
	}
	if len(audio) == 0 || len(audio) > max {
		return nil, errors.New("invalid audio")
	}
	return audio, nil
}

func synthesizeSpeech(ctx context.Context, tool speechTool, b bot, text string) ([]byte, error) {
	dir, err := os.MkdirTemp("", "marvin-speech-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	out := filepath.Join(dir, "reply.wav")
	cmd := exec.CommandContext(ctx, tool.name, tool.args(b, out)...)
	cmd.Env = speechEnv()
	cmd.Stdin = strings.NewReader(text)
	if err := runSpeechCommand(ctx, cmd); err != nil {
		return nil, err
	}
	audio, err := readSpeechFile(out, maxSpeechAudio)
	if err != nil {
		return nil, err
	}
	if !isPCMWav(audio) {
		return nil, errors.New("invalid audio")
	}
	return audio, nil
}

func isPCMWav(data []byte) bool {
	if len(data) < 44 || string(data[:4]) != "RIFF" || string(data[8:12]) != "WAVE" {
		return false
	}
	var pcm bool
	blockAlign := 0
	dataStart, dataEnd := -1, -1
	for off := 12; off+8 <= len(data); {
		id := string(data[off : off+4])
		size := binary.LittleEndian.Uint32(data[off+4 : off+8])
		start := off + 8
		end := start + int(size)
		if end < start || end > len(data) {
			return false
		}
		switch id {
		case "fmt ":
			if size < 16 {
				return false
			}
			format := binary.LittleEndian.Uint16(data[start : start+2])
			channels := binary.LittleEndian.Uint16(data[start+2 : start+4])
			rate := binary.LittleEndian.Uint32(data[start+4 : start+8])
			byteRate := binary.LittleEndian.Uint32(data[start+8 : start+12])
			align := binary.LittleEndian.Uint16(data[start+12 : start+14])
			bits := binary.LittleEndian.Uint16(data[start+14 : start+16])
			if format != 1 || channels == 0 || rate == 0 || bits != 16 ||
				int(align) != int(channels)*2 || uint64(byteRate) != uint64(rate)*uint64(align) {
				return false
			}
			pcm = true
			blockAlign = int(align)
		case "data":
			dataStart, dataEnd = start, end
		}
		off = end + int(size&1)
	}
	if !pcm || dataStart < 0 {
		return false
	}
	size := dataEnd - dataStart
	if size < blockAlign || size%blockAlign != 0 {
		return false
	}
	for i := dataStart; i < dataEnd; i += 2 {
		if binary.LittleEndian.Uint16(data[i:i+2]) != 0 {
			return true
		}
	}
	return false
}
