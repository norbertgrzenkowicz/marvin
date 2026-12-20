package host

import (
	"fmt"
	"strings"
)

type listing struct {
	summary string
	details string
}

type locale string

func (l locale) say(en, pl string) string {
	if l == "pl-PL" {
		return pl
	}
	return en
}

func counted(n int, noun string) string {
	if n != 1 {
		noun += "s"
	}
	return fmt.Sprintf("%d %s", n, noun)
}

func sessionSummary(sessions []sessionInfo, active map[string]bool, lang locale) string {
	var running, recent []string
	finished := 0
	for _, s := range sessions {
		if !active[s.ID] && s.ParentID != "" && s.Outcome == "succeeded" {
			finished++
			continue
		}
		title := cleanLine(s.Title, 100)
		if title == "" {
			title = lang.say("Untitled session", "Sesja bez nazwy")
		}
		if active[s.ID] {
			running = append(running, title+lang.say(" · Running", " · W toku"))
			continue
		}
		status := lang.say("Idle", "Bezczynna")
		switch s.Outcome {
		case "succeeded":
			status = lang.say("Done", "Gotowe")
		case "failed":
			status = lang.say("Failed", "Błąd")
		case "cancelled", "canceled":
			status = lang.say("Cancelled", "Anulowano")
		}
		recent = append(recent, title+" · "+status)
	}
	rows := append(running, recent...)
	header := lang.say("Recent OpenCode sessions", "Ostatnie sesje OpenCode")
	if len(running) > 0 {
		header += fmt.Sprintf(lang.say(" · %d running", " · w toku: %d"), len(running))
	}
	lines := []string{header}
	for _, row := range rows[:min(6, len(rows))] {
		lines = append(lines, "• "+row)
	}
	if len(rows) > 6 {
		lines = append(lines, lang.say(counted(len(rows)-6, "more session"), fmt.Sprintf("Pozostałe sesje: %d", len(rows)-6)))
	}
	if finished > 0 {
		lines = append(lines, lang.say(counted(finished, "background task")+" completed.", fmt.Sprintf("Ukończone zadania w tle: %d.", finished)))
	}
	return strings.Join(lines, "\n") + lang.say("\n\nShow IDs: /sessions ids", "\n\nPokaż ID: /sessions ids")
}

func workspaceSummary(name string, labels []string) string {
	var names []string
	counts := make(map[string]int)
	for _, label := range labels {
		if counts[label] == 0 {
			names = append(names, label)
		}
		counts[label]++
	}
	for i, label := range names {
		if counts[label] > 1 {
			names[i] = fmt.Sprintf("%s × %d", label, counts[label])
		}
	}
	return name + ": " + strings.Join(names, ", ")
}
