package main

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMessageExpectedNodesGuardFlowChange(t *testing.T) {
	f := start(t, t.TempDir()+"/state.db")
	flow := f.post("flow", `{"name":"Review","botId":"scout","nodes":[{"id":"one","botId":"marvin","text":"/help","after":[]},{"id":"two","botId":"scout","text":"/help","after":["one"]}]}`, 200)
	old := `[{"id":"one","botId":"marvin","text":"/help","after":null},{"id":"two","botId":"scout","text":"/help","after":["one"]}]`
	swapped := `[{"id":"one","botId":"scout","text":"/help","after":[]},{"id":"two","botId":"marvin","text":"/help","after":["one"]}]`
	format := `{"id":%q,"botId":"scout","text":"go","flowId":%q,"expectedNodes":%s}`
	f.post("flow", fmt.Sprintf(`{"id":%q,"name":"Review","botId":"scout","nodes":%s}`, flow, swapped), 200)
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "http://127.0.0.1/api/message", strings.NewReader(fmt.Sprintf(format, "stale", flow, old)))
	r.Header.Set("Content-Type", "application/json")
	f.ServeHTTP(w, r)
	check(t, w.Code == 400 && strings.Contains(w.Body.String(), "Workflow changed. Review the steps before running it."), "stale: %d %s", w.Code, w.Body.String())
	check(t, f.count(`SELECT count(*) FROM jobs WHERE id='stale'`) == 0, "stale submit created work")
	check(t, f.post("message", fmt.Sprintf(format, "current", flow, swapped), 200) == "current", "current submit rejected")
	check(t, f.post("message", fmt.Sprintf(`{"id":"legacy","botId":"scout","text":"go","flowId":%q}`, flow), 200) == "legacy", "legacy submit rejected")
	w = httptest.NewRecorder()
	f.ServeHTTP(w, httptest.NewRequest("GET", "http://127.0.0.1/api/state", nil))
	check(t, !strings.Contains(w.Body.String(), "expectedNodes"), "expectedNodes leaked: %s", w.Body.String())
	f.post("flow", fmt.Sprintf(`{"id":%q,"name":"Review","botId":"scout","nodes":[{"id":"one","botId":"marvin","text":"/other","after":[]},{"id":"two","botId":"scout","text":"/help","after":["one"]}]}`, flow), 200)
	check(t, f.post("message", fmt.Sprintf(format, "current", flow, old), 200) == "current", "replay rejected")
	check(t, f.count(`SELECT count(*) FROM jobs WHERE id='current'`) == 1, "replay created duplicate jobs")
}

func TestFlowSaveRefusesStaleRevision(t *testing.T) {
	f := start(t, t.TempDir()+"/state.db")
	id := f.post("flow", `{"name":"Review","botId":"marvin","nodes":[{"id":"one","botId":"scout","text":"/help","after":[]}]}`, 200)
	base := f.state().Flows[0].Revision
	edit := `{"id":%q,"expectedRevision":%q,"name":"Review","botId":"marvin","nodes":[{"id":"one","botId":%q,"text":"/help","after":[]}]}`
	f.post("flow", fmt.Sprintf(edit, id, base, "marvin"), 200)
	f.post("flow", fmt.Sprintf(edit, id, base, "scout"), 409)
	saved := f.state().Flows[0]
	check(t, saved.Nodes[0].BotID == "marvin" && saved.Revision != base, "overwrote a reassignment: %+v", saved)
}

func TestCancelCannotFollowAReusedIDToAnotherBot(t *testing.T) {
	f := start(t, t.TempDir()+"/state.db")
	f.post("message", `{"id":"shared","botId":"scout","text":"/help"}`, 200)
	stop := `{"id":"shared","botId":"scout"}`
	f.post("cancel", stop, 200)
	f.post("remove", `{"kind":"bot","id":"scout"}`, 200)
	f.post("message", `{"id":"shared","botId":"marvin","text":"/help"}`, 200)
	f.post("cancel", stop, 400)
	check(t, f.state().Jobs[0].Status == "queued", "stale Stop cancelled a different bot’s job")
}

func TestRemoveFlowExpectedRevisionRetainsConcurrentEdit(t *testing.T) {
	f := start(t, t.TempDir()+"/state.db")
	id := f.post("flow", `{"name":"Review","botId":"marvin","nodes":[{"id":"one","botId":"scout","text":"/help","after":[]}]}`, 200)
	stale := f.state().Flows[0].Revision
	f.post("flow", fmt.Sprintf(`{"id":%q,"name":"Renamed","botId":"marvin","nodes":[{"id":"one","botId":"marvin","text":"/help","after":[]}]}`, id), 200)
	updated := f.state().Flows[0]
	check(t, stale != "" && updated.Revision != "" && updated.Revision != stale && updated.Name == "Renamed" && updated.Nodes[0].BotID == "marvin", "flow edit not applied: %+v", updated)
	out := postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q,"expectedRevision":%q}`, id, stale), 409)
	lower := strings.ToLower(out.Error)
	check(t, strings.Contains(lower, "workflow") && strings.Contains(lower, "changed") && strings.Contains(lower, "review") && strings.Contains(lower, "delet"), "conflict error not actionable for removal: %q", out.Error)
	check(t, !strings.Contains(lower, "copy") && !strings.Contains(lower, "save"), "conflict error suggests saving a copy: %q", out.Error)
	saved := f.state().Flows
	check(t, len(saved) == 1 && saved[0].ID == id && saved[0].Name == "Renamed" && saved[0].Revision == updated.Revision && saved[0].Nodes[0].BotID == "marvin", "stale removal changed flow: %+v", saved)
	out = postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q,"expectedRevision":%q}`, id, updated.Revision), 200)
	check(t, out.ID == id && len(f.state().Flows) == 0 && f.count(`SELECT count(*) FROM records WHERE kind='flow' AND id=?`, id) == 0, "current revision did not remove flow: %+v %+v", out, f.state().Flows)
	out = postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q,"expectedRevision":%q}`, id, updated.Revision), 404)
	check(t, strings.Contains(strings.ToLower(out.Error), "not found"), "missing flow error: %q", out.Error)
}

func TestRemoveFlowExpectedRevisionLegacyAndValidation(t *testing.T) {
	f := start(t, t.TempDir()+"/state.db")
	id := f.post("flow", `{"name":"Review","botId":"marvin","nodes":[{"id":"one","botId":"scout","text":"/help","after":[]}]}`, 200)
	revision := f.state().Flows[0].Revision
	for _, field := range []string{`null`, `true`, `1`, `{}`, `[]`} {
		out := postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q,"expectedRevision":%s}`, id, field), 400)
		check(t, strings.Contains(out.Error, "Expected workflow revision must be a string"), "expectedRevision %s error: %q", field, out.Error)
		check(t, f.count(`SELECT count(*) FROM records WHERE kind='flow' AND id=?`, id) == 1, "expectedRevision %s removed flow", field)
	}
	postRemoveJSON(t, f, `{"kind":"flow","id":"ghost","expectedRevision":null}`, 400)
	out := postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q,"expectedRevision":"wrong"}`, id), 409)
	check(t, f.count(`SELECT count(*) FROM records WHERE kind='flow' AND id=?`, id) == 1, "wrong revision removed flow: %q", out.Error)
	out = postRemoveJSON(t, f, `{"kind":"flow","id":"ghost"}`, 200)
	check(t, out.ID == "ghost", "omitted expectedRevision missing flow: %+v", out)
	out = postRemoveJSON(t, f, `{"kind":"flow","id":"ghost","expectedRevision":""}`, 404)
	check(t, strings.Contains(strings.ToLower(out.Error), "not found"), "missing flow with revision error: %q", out.Error)
	out = postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q}`, id), 200)
	check(t, out.ID == id && len(f.state().Flows) == 0, "omitted expectedRevision did not remove flow: %+v", out)
	legacy := f.post("flow", `{"name":"Legacy","botId":"marvin","nodes":[{"id":"one","botId":"scout","text":"/help","after":[]}]}`, 200)
	if _, err := f.db.Exec(`UPDATE records SET data=json_remove(data,'$.revision') WHERE kind='flow' AND id=?`, legacy); err != nil {
		t.Fatal(err)
	}
	check(t, f.state().Flows[0].Revision == "", "legacy flow still has revision: %+v", f.state().Flows)
	out = postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q,"expectedRevision":%q}`, legacy, revision), 409)
	check(t, f.count(`SELECT count(*) FROM records WHERE kind='flow' AND id=?`, legacy) == 1, "nonempty revision removed legacy flow: %q", out.Error)
	out = postRemoveJSON(t, f, fmt.Sprintf(`{"kind":"flow","id":%q,"expectedRevision":""}`, legacy), 200)
	check(t, out.ID == legacy && len(f.state().Flows) == 0, "empty revision did not remove legacy flow: %+v", out)
}
