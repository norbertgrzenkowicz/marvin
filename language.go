package main

import (
	"context"
	"regexp"
	"strings"
)

var openingRule = regexp.MustCompile(`(?i)^(?:(?:zacznij|zaczynaj|rozpoczynaj) (?:każdy )?raport od |(?:start|begin) (?:every |each )?report with )`)

func (m memory) instruction() string {
	if m.Spoken || m.Key == short(m.Text, 48) {
		return m.Text
	}
	return m.Key + ": " + m.Text
}

func ruleName(b bot, text string) string {
	if openingRule.MatchString(text) {
		return b.say("Report opening", "Początek raportu")
	}
	words := strings.Fields(text)
	return short(strings.Join(words[:min(5, len(words))], " "), 96)
}

func (a *app) polishReply(_ context.Context, b bot, raw string) string {
	answer := cleanReply(b, raw)
	if b.Language != "pl-PL" {
		return answer
	}
	for {
		next := cleanReply(b, answer)
		if next == answer {
			return answer
		}
		answer = next
	}
}
