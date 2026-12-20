package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

const maxDetail = 16 << 10

type checkResult struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Passed *bool  `json:"passed"`
}
type build struct {
	Build   int           `json:"build"`
	Run     string        `json:"run"`
	Results []checkResult `json:"results"`
}
type buildPair struct {
	Version int      `json:"version"`
	Scope   string   `json:"scope"`
	Checks  []string `json:"checks"`
	Before  build    `json:"before"`
	After   build    `json:"after"`
}
type changeRow struct {
	Label  string `json:"label"`
	Before bool   `json:"before"`
	After  bool   `json:"after"`
}
type buildReport struct {
	Evidence string
	Pair     buildPair
	Spoken   string
	Rows     []changeRow
}

func isBuildQuestion(text string) bool {
	switch strings.ToLower(strings.TrimSpace(strings.TrimRight(text, ".?!"))) {
	case "what changed with my builds", "what changed in my builds", "what changed in the last build", "co się zmieniło w moich buildach", "co się zmieniło w ostatniej kompilacji", "co się zmieniło w moich kompilacjach":
		return true
	}
	return false
}

// encoding/json normally accepts duplicate keys and matches fields case-insensitively.
func strictObject(raw string, dst any) bool {
	if !utf8.ValidString(raw) {
		return false
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	var value func(int) bool
	value = func(depth int) bool {
		if depth > 8 {
			return false
		}
		token, err := dec.Token()
		if err != nil || token == nil {
			return false
		}
		switch token {
		case json.Delim('{'):
			seen := map[string]bool{}
			for dec.More() {
				key, err := dec.Token()
				name, ok := key.(string)
				name = strings.ToLower(name)
				if err != nil || !ok || seen[name] || !value(depth+1) {
					return false
				}
				seen[name] = true
			}
		case json.Delim('['):
			for dec.More() {
				if !value(depth + 1) {
					return false
				}
			}
		default:
			return true
		}
		_, err = dec.Token()
		return err == nil
	}
	if !value(0) {
		return false
	}
	dec = json.NewDecoder(strings.NewReader(raw))
	dec.DisallowUnknownFields()
	return dec.Decode(dst) == nil && dec.Decode(new(any)) == io.EOF
}

var checkLabel = regexp.MustCompile(`^[\pL\pN][\pL\pN\pM _().+–-]*$`)

func (p *buildPair) valid() bool {
	if p.Version != 1 || !validID.MatchString(p.Scope) || len(p.Checks) == 0 || len(p.Checks) > 128 || p.Before.Build < 1 || p.After.Build <= p.Before.Build || p.After.Build > 2147483647 || p.Before.Run == p.After.Run {
		return false
	}
	slices.Sort(p.Checks)
	for _, b := range []build{p.Before, p.After} {
		if !validID.MatchString(b.Run) || len(b.Results) != len(p.Checks) {
			return false
		}
		slices.SortFunc(b.Results, func(x, y checkResult) int { return strings.Compare(x.ID, y.ID) })
		labels := map[string]bool{}
		for i, r := range b.Results {
			key := strings.ToLower(r.Label)
			if r.ID != p.Checks[i] || !validID.MatchString(r.ID) || i > 0 && r.ID == p.Checks[i-1] || r.Passed == nil || len(r.Label) > 100 || !checkLabel.MatchString(r.Label) || strings.TrimSpace(r.Label) != r.Label || labels[key] || r.Label != p.Before.Results[i].Label {
				return false
			}
			labels[key] = true
		}
	}
	return true
}

func (a *app) readPair(ctx context.Context, j job) (buildPair, error) {
	var p buildPair
	name := a.cfg.BuildSources[j.BotID]
	if !a.inputTool(name) {
		return p, errors.New("unavailable comparison source")
	}
	raw, err := a.invoke(ctx, j, name, json.RawMessage(`{}`), readAccess)
	if err != nil || len(raw) > 128<<10 || !strictObject(raw, &p) || !p.valid() {
		return buildPair{}, errors.New("invalid or unavailable comparison")
	}
	return p, nil
}

type baseline struct {
	Scope   string
	Current build
}

func (r *buildReport) baseline() string {
	data, _ := json.Marshal(baseline{r.Pair.Scope, r.Pair.After})
	return string(data)
}

func (a *app) compare(ctx context.Context, j job, b bot) (result, error) {
	if a.cfg.BuildSources[b.ID] == "" {
		return result{}, errors.New(b.say("Connect a read-only build source for this bot first.", "Najpierw podłącz źródło wyników kompilacji dla tego bota."))
	}
	unverified := errors.New(b.say("I couldn’t verify both builds. Check the source and try again.", "Nie udało mi się sprawdzić obu kompilacji. Sprawdź źródło danych i spróbuj ponownie."))
	p, err := a.readPair(ctx, j)
	if err != nil {
		return result{}, unverified
	}
	evidence := digest(p)
	watch, recovered := false, false
	if j.RoutineID != "" {
		r, err := record[routine](a.db, "routine", j.RoutineID)
		if err != nil {
			return result{}, err
		}
		watch = r.OnlyChanges
	}
	var fingerprint strings.Builder
	fmt.Fprintln(&fingerprint, p.Scope)
	for _, c := range p.After.Results {
		fmt.Fprintln(&fingerprint, c.ID, *c.Passed)
	}
	if watch {
		var raw, last string
		err := a.db.QueryRow(`SELECT value,COALESCE((SELECT data FROM build_baselines WHERE routine=?),'') FROM observations WHERE routine=?`, j.RoutineID, j.RoutineID).Scan(&last, &raw)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return result{}, err
		}
		recovered = strings.HasPrefix(last, "failed:")
		if raw != "" {
			var prev baseline
			if !strictObject(raw, &prev) || prev.Scope != p.Scope {
				return result{}, unverified
			}
			for _, observed := range []build{p.Before, p.After} {
				if prev.Current.Run == observed.Run && prev.Current.Build != observed.Build ||
					prev.Current.Build == observed.Build && digest(prev.Current.Results) != digest(observed.Results) {
					return result{}, unverified
				}
			}
			if prev.Current.Build == p.After.Build {
				p.Before = p.After
			} else {
				p.Before = prev.Current
				if !p.valid() {
					return result{}, unverified
				}
			}
		}
	}
	r := &buildReport{Pair: p, Evidence: evidence}
	for i, c := range p.After.Results {
		prior := *p.Before.Results[i].Passed
		if prior != *c.Passed {
			r.Rows = append(r.Rows, changeRow{c.Label, prior, *c.Passed})
		}
	}
	slices.SortStableFunc(r.Rows, func(x, y changeRow) int {
		if x.After == y.After {
			return 0
		}
		if x.After {
			return 1
		}
		return -1
	})
	r.Spoken = r.conclusion(b, watch, recovered)
	return result{text: r.fallback(b), report: r, evidence: fingerprint.String()}, nil
}

func (r buildReport) conclusion(b bot, watch, recovered bool) string {
	x, y := r.Pair.Before.Build, r.Pair.After.Build
	if len(r.Rows) == 0 {
		if recovered {
			return fmt.Sprintf(b.say("Build monitoring restored; no checks changed in build %d.", "Monitorowanie znów działa, a wyniki testów w kompilacji %d się nie zmieniły."), y)
		}
		return fmt.Sprintf(b.say("No checks changed between builds %d and %d.", "Wyniki testów w kompilacjach %d i %d są takie same."), x, y)
	}
	if !watch && len(r.Rows) <= 2 && len(r.Rows[0].Label) <= 40 {
		first := r.Rows[0]
		if len(r.Rows) == 2 && !first.After && r.Rows[1].After && len(r.Rows[1].Label) <= 40 {
			return fmt.Sprintf(b.say("%s started failing in build %d, and %s recovered.", "Test „%s” w kompilacji %d przestał przechodzić, a „%s” znów działa."), first.Label, y, r.Rows[1].Label)
		}
		if len(r.Rows) == 1 {
			if first.After {
				return fmt.Sprintf(b.say("%s passed again in build %d.", "Test „%s” znów przeszedł w kompilacji %d."), first.Label, y)
			}
			return fmt.Sprintf(b.say("%s started failing in build %d.", "Test „%s” przestał przechodzić w kompilacji %d."), first.Label, y)
		}
	}
	failed := 0
	for _, c := range r.Rows {
		if !c.After {
			failed++
		}
	}
	prefix := ""
	if recovered {
		prefix = b.say("Build monitoring restored; ", "Monitorowanie znów działa; ")
	}
	if b.Language == "pl-PL" && failed == 1 && len(r.Rows) == 2 {
		return prefix + fmt.Sprintf("W kompilacji %d w porównaniu z %d jeden test zaczął wykazywać błąd, a jeden znów przeszedł.", y, x)
	}
	return prefix + fmt.Sprintf(b.say("Build %d compared with %d: %d newly failing, %d now passing.", "Kompilacja %d w porównaniu z %d: liczba nowych niepowodzeń to %d, a testów, które znów przeszły, %d."), y, x, failed, len(r.Rows)-failed)
}

func (r buildReport) fallback(b bot) string {
	if len(r.Rows) == 0 {
		return r.Spoken
	}
	var text strings.Builder
	fmt.Fprintln(&text, r.Spoken)
	fmt.Fprintf(&text, b.say("Builds %d → %d", "Kompilacje %d → %d"), r.Pair.Before.Build, r.Pair.After.Build)
	status := func(ok bool) string {
		if ok {
			return b.say("passed", "zaliczony")
		}
		return b.say("failed", "niezaliczony")
	}
	for _, c := range r.Rows {
		fmt.Fprintf(&text, "\n%s: %s → %s", c.Label, status(c.Before), status(c.After))
	}
	fmt.Fprintf(&text, b.say("\nSources: %s · runs %s and %s", "\nŹródła: %s · przebiegi %s i %s"), r.Pair.Scope, r.Pair.Before.Run, r.Pair.After.Run)
	return text.String()
}

type answer struct {
	Version int   `json:"version"`
	Blocks  []any `json:"blocks"`
}

func (a *app) saveReport(tx *sql.Tx, id string, j job, r *buildReport) error {
	var detail []byte
	if len(r.Rows) > 0 && len(r.Rows) <= 32 {
		p := r.Pair
		blocks := []any{
			map[string]any{"kind": "comparison", "before": p.Before.Build, "after": p.After.Build, "rows": r.Rows},
			map[string]any{"kind": "sources", "before": p.Before.Run, "after": p.After.Run},
		}
		var err error
		detail, err = a.withOffers(tx, id, j, r, blocks)
		if err != nil {
			return err
		}
	}
	_, err := tx.Exec(`INSERT INTO answers VALUES(?,?,?,?)`, id, r.Spoken, string(detail), digest(string(detail)))
	return err
}
