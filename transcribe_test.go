package main

import "testing"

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
