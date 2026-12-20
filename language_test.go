package main

import (
	"context"
	"path/filepath"
	"testing"
)

func TestPolishReplyUsesOneGenerationAndPreservesSubstantiveText(t *testing.T) {
	for _, tc := range []struct {
		name, language, draft, want string
	}{
		{"copy direction", "pl-PL", "Do uwagi: skopiowano z old.db do new.db.", "Do uwagi: skopiowano z old.db do new.db."},
		{"alarm state", "pl-PL", "Do uwagi: włączono alarm.", "Do uwagi: włączono alarm."},
		{"payment outcome", "pl-PL", "Do uwagi: płatność odrzucono.", "Do uwagi: płatność odrzucono."},
		{"sender and recipient", "pl-PL", "Do uwagi: Marta nie wysłała raportu Ewie.", "Do uwagi: Marta nie wysłała raportu Ewie."},
		{"duration", "pl-PL", "Do uwagi: kopia co 5 minut.", "Do uwagi: kopia co 5 minut."},
		{"negated action", "pl-PL", "Do uwagi: nie udało się wyłączyć usługi.", "Do uwagi: nie udało się wyłączyć usługi."},
		{"report opening kept", "pl-PL", "Stan: Do uwagi: 2 błędy LoginExpired.", "Stan: Do uwagi: 2 błędy LoginExpired."},
		{"quoted material kept", "pl-PL", "„Do uwagi: włączono alarm.”", "„Do uwagi: włączono alarm.”"},
		{"filler prefix stripped", "pl-PL", "Oczywiście! Włączono alarm.", "Włączono alarm."},
		{"repeated fillers stripped", "pl-PL", "Oto odpowiedź: Jasne! Marta nie wysłała raportu Ewie.", "Marta nie wysłała raportu Ewie."},
		{"filler before report opening", "pl-PL", "Oczywiście! Stan: 2 błędy w build.log.", "Stan: 2 błędy w build.log."},
		{"mixed quoted content kept", "pl-PL", `Oto odpowiedź: „Alarm włączono, nie wyłączono” — 5 minut.`, `„Alarm włączono, nie wyłączono” — 5 minut.`},
		{"other language untouched", "en-US", "Oczywiście! Włączono alarm.", "Oczywiście! Włączono alarm."},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := start(t, filepath.Join(t.TempDir(), "state.db"))
			f.post("bot", `{"id":"marvin","name":"Marvin","language":"`+tc.language+`","provider":"opencode"}`, 200)
			calls := 0
			f.generate = func(context.Context, string, string) (string, error) {
				calls++
				if calls == 1 {
					return tc.draft, nil
				}
				return "REVERSED", nil
			}
			if got := f.turn("report", "marvin", "Jak poszło?"); got != tc.want || calls != 1 {
				t.Errorf("got %q (%d calls), want %q (1 call)", got, calls, tc.want)
			}
		})
	}
}
