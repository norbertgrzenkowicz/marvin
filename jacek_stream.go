package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"marvin/internal/cli"
)

type voiceStream struct {
	mu     sync.Mutex
	worker *voiceWorker
	closed bool
}

type voiceWorker struct {
	path   string
	speed  float64
	input  *os.File
	output *os.File
	reader *bufio.Reader
	cancel context.CancelFunc
	done   chan struct{}
}

func startVoiceWorker(path string, speed float64) *voiceWorker {
	in, input, err := os.Pipe()
	if err != nil {
		return nil
	}
	output, out, err := os.Pipe()
	if err != nil {
		in.Close()
		input.Close()
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, path, strconv.FormatFloat(speed, 'f', -1, 64))
	cmd.Stdin, cmd.Stdout, cmd.Env = in, out, speechEnv()
	w := &voiceWorker{path: path, speed: speed, input: input, output: output,
		reader: bufio.NewReaderSize(output, 64), cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(w.done)
		defer in.Close()
		defer out.Close()
		cli.Run(ctx, cmd)
	}()
	return w
}

func (w *voiceWorker) disconnect() {
	w.input.Close()
	w.output.Close()
}

func (s *voiceStream) stop() {
	if w := s.worker; w != nil {
		s.worker = nil
		w.disconnect()
		select {
		case <-w.done:
		case <-time.After(200 * time.Millisecond):
		}
		w.cancel()
		<-w.done
	}
}

func (s *voiceStream) close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.closed = true
	s.stop()
}

func (w *voiceWorker) render(ctx context.Context, text string) []byte {
	stop := context.AfterFunc(ctx, w.disconnect)
	defer stop()
	id := uniqueID()
	if _, err := fmt.Fprintf(w.input, "%s %d\n%s", id, len(text), text); err != nil {
		return nil
	}
	header, err := w.reader.ReadSlice('\n')
	if err != nil {
		return nil
	}
	length, ok := strings.CutPrefix(string(header[:len(header)-1]), id+" ")
	if !ok {
		return nil
	}
	size, err := strconv.Atoi(length)
	if err != nil || size < 2 || size%2 != 0 || size > maxSpeechAudio-44 {
		return nil
	}
	pcm := make([]byte, size)
	if _, err := io.ReadFull(w.reader, pcm); err != nil || !pcmSound(pcm) {
		return nil
	}
	return wrapPCM(pcm, 16000)
}

func (a *app) streamSpeech(ctx context.Context, b bot, text string) ([]byte, bool) {
	if _, explicit := os.LookupEnv("MARVIN_IVONA_JACEK"); explicit || len(text) > 512 || strings.ContainsRune(text, 0) {
		return nil, false
	}
	dir, err := os.UserConfigDir()
	if err != nil || a.cfg.IVONAJacek != filepath.Join(dir, "Marvin", "ivona-jacek", "speak") {
		return nil, false
	}
	path := a.cfg.IVONAJacek + "-stream"
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&0111 == 0 {
		return nil, false
	}
	s := &a.voice
	if !s.mu.TryLock() {
		return nil, false
	}
	defer s.mu.Unlock()
	if s.closed || ctx.Err() != nil {
		return nil, false
	}
	if w := s.worker; w != nil {
		if w.path != path || w.speed != b.Speed {
			s.stop()
		} else {
			select {
			case <-w.done:
				s.stop()
			default:
			}
		}
	}
	if s.worker == nil {
		s.worker = startVoiceWorker(path, b.Speed)
		if s.worker == nil {
			return nil, false
		}
	}
	attempt, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	audio := s.worker.render(attempt, text)
	if audio == nil || attempt.Err() != nil {
		s.stop()
		return nil, false
	}
	return audio, true
}
