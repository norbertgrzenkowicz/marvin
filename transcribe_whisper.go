//go:build whisper && cgo

package main

/*
#cgo LDFLAGS: -lwhisper -lggml
#include <stdlib.h>
#include <stdio.h>
#include <ggml-backend.h>
#include <whisper.h>

static void whisperLog(enum ggml_log_level level, const char *text, void *unused) {
	if (level == GGML_LOG_LEVEL_ERROR) fputs(text, stderr);
}

static void loadBackends(void) {
	whisper_log_set(whisperLog, NULL);
	ggml_backend_load_all();
}

extern bool whisperCancelled(uintptr_t handle);
static bool abortDecode(void *data) {
	return whisperCancelled(*(uintptr_t *)data);
}

static int decodeMel(struct whisper_context *model, struct whisper_state *state, bool polish, int audio_ctx, uintptr_t handle) {
	struct whisper_full_params params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
	params.language = polish ? "pl" : "en";
	params.audio_ctx = audio_ctx;
	params.no_timestamps = audio_ctx != 0;
	params.no_context = true;
	params.print_progress = false;
	params.suppress_nst = true;
	params.greedy.best_of = 1;
	params.temperature_inc = 0;
	params.abort_callback = abortDecode;
	params.abort_callback_user_data = &handle;
	// Zero samples reuses the spectrogram prepared for language detection.
	return whisper_full_with_state(model, state, params, NULL, 0);
}
*/
import "C"

import (
	"context"
	"encoding/binary"
	"errors"
	"runtime/cgo"
	"strings"
	"sync"
	"unsafe"
)

func init() {
	openWhisper = loadWhisper
}

var loadBackends = sync.OnceFunc(func() { C.loadBackends() })

// whisper_lang_auto_detect uses the audio_ctx of the last decode on that state.
// Keep separate scratch buffers so short turns never truncate full-context detection.
type whisperModel struct {
	model       *C.struct_whisper_context
	short, full *C.struct_whisper_state
	pl, en      C.int
}

const shortAudioContext = 512

func loadWhisper(path string) decoder {
	loadBackends()
	name := C.CString(path)
	defer C.free(unsafe.Pointer(name))
	model := C.whisper_init_from_file_with_params_no_state(name, C.whisper_context_default_params())
	if model == nil {
		return decoder{}
	}
	w := &whisperModel{model: model, pl: whisperLanguageID("pl"), en: whisperLanguageID("en")}
	state := C.whisper_init_state(model)
	if state == nil {
		C.whisper_free(model)
		return decoder{}
	}
	if C.whisper_model_n_mels(model) == 128 && C.whisper_model_n_audio_layer(model) == 32 {
		w.short = state
	} else {
		w.full = state
	}
	if _, _, err := w.infer(context.Background(), state, make([]C.float, 16000), "en"); err != nil {
		w.free()
		return decoder{}
	}
	return decoder{decode: w.decode, free: w.free}
}

func (w *whisperModel) free() {
	C.whisper_free_state(w.short)
	C.whisper_free_state(w.full)
	C.whisper_free(w.model)
}

//export whisperCancelled
func whisperCancelled(handle C.uintptr_t) C.bool {
	return C.bool(cgo.Handle(handle).Value().(context.Context).Err() != nil)
}

func whisperLanguageID(code string) C.int {
	name := C.CString(code)
	defer C.free(unsafe.Pointer(name))
	return C.whisper_lang_id(name)
}

func (w *whisperModel) decode(ctx context.Context, pcm []byte, lang string) (string, string, error) {
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	samples := make([]C.float, len(pcm)/2)
	for i := range samples {
		samples[i] = C.float(int16(binary.LittleEndian.Uint16(pcm[2*i:]))) / 32768
	}
	if lang == "auto" && w.short != nil && len(samples) <= 4*16000 {
		text, language, err := w.infer(ctx, w.short, samples, lang)
		if err != nil || spokenText.MatchString(text) {
			return text, language, err
		}
	}
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	if w.full == nil {
		w.full = C.whisper_init_state(w.model)
		if w.full == nil {
			return "", "", errors.New("whisper: cannot allocate full context")
		}
	}
	return w.infer(ctx, w.full, samples, lang)
}

func (w *whisperModel) infer(ctx context.Context, state *C.struct_whisper_state, samples []C.float, lang string) (string, string, error) {
	const threads = 4
	if C.whisper_pcm_to_mel_with_state(w.model, state, &samples[0], C.int(len(samples)), threads) != 0 {
		return "", "", errors.New("whisper: invalid audio")
	}
	var audioCtx C.int
	if state == w.short {
		audioCtx = shortAudioContext
	}
	if lang == "auto" {
		probs := make([]C.float, C.whisper_lang_max_id()+1)
		top := C.whisper_lang_auto_detect_with_state(w.model, state, 0, threads, &probs[0])
		if top < 0 {
			return "", "", errors.New("whisper: language detection failed")
		}
		lang = bilingualLanguage(float32(probs[w.pl]), float32(probs[w.en]), float32(probs[top]), state == w.short)
		if lang == "" {
			return "", "", nil
		}
	}
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	handle := cgo.NewHandle(ctx)
	defer handle.Delete()
	if C.decodeMel(w.model, state, C.bool(lang == "pl"), audioCtx, C.uintptr_t(handle)) != 0 {
		return "", "", errors.New("whisper: decoding failed")
	}
	var text strings.Builder
	n := C.whisper_full_n_segments_from_state(state)
	for i := C.int(0); i < n; i++ {
		if C.whisper_full_get_segment_no_speech_prob_from_state(state, i) < 0.6 {
			text.WriteString(C.GoString(C.whisper_full_get_segment_text_from_state(state, i)))
		}
	}
	return text.String(), lang, nil
}
