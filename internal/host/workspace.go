package host

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
)

var (
	workspaceSessionRe = regexp.MustCompile(`^session:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	workspaceLabelRe   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$`)

	workspaceMu    sync.Mutex
	workspaceOwned = map[string]bool{}
)

func Workspace(ctx context.Context, command string) (out string, err error) {
	defer func() {
		if err != nil {
			out, err = "", boundError(err.Error())
		} else {
			out = boundedHead(out)
		}
	}()
	if len([]rune(command)) > maxCommandRunes {
		return "", fmt.Errorf("command too long (max %d characters)", maxCommandRunes)
	}
	cmd, rest := nextField(command)
	switch strings.TrimPrefix(cmd, "/") {
	case "terminal":
		return openTerminal(ctx, strings.TrimSpace(rest))
	case "close":
		id, tail := nextField(rest)
		if id == "" || strings.TrimSpace(tail) != "" {
			return "", errors.New("usage: /close <blockID>")
		}
		return closeTerminal(ctx, id)
	default:
		return "", fmt.Errorf("unknown command %q; supported: /terminal, /close", truncateRunes(cleanLine(cmd, 120), 40))
	}
}

func workspaceSessionID() (string, error) {
	id := strings.TrimSpace(os.Getenv("MARVIN_REX_SESSION"))
	if id == "" {
		return "", errors.New("Rex terminal control disabled: set MARVIN_REX_SESSION to a full session:<uuid> ID")
	}
	if !workspaceSessionRe.MatchString(id) {
		return "", fmt.Errorf("invalid MARVIN_REX_SESSION %q: use the full session:<uuid> ID", truncateRunes(cleanLine(id, 120), 80))
	}
	return id, nil
}

func openTerminal(ctx context.Context, label string) (string, error) {
	session, err := workspaceSessionID()
	if err != nil {
		return "", err
	}
	if label == "" || !workspaceLabelRe.MatchString(label) {
		return "", errors.New("usage: /terminal <label>; label must be 1-60 plain characters (letters, digits, spaces, '.', '_', '-'), starting with a letter or digit")
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", errors.New("cannot determine current project directory")
	}
	shell := []string{"/bin/sh"}
	if info, err := os.Stat("/bin/zsh"); err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0 {
		shell = []string{"/bin/zsh", "-f"}
	}
	args := append([]string{"run", "-s", session, "-c", cwd, "--focus=false", "--label", label, "--json", "--"}, shell...)
	raw, err := runJSON(ctx, "rex", args)
	if err != nil {
		if isAmbiguousCLI(err) {
			return "", fmt.Errorf("terminal creation uncertain: rex run did not finish; a terminal may have been created: %v", err)
		}
		return "", err
	}
	data, err := unwrapData(raw)
	if err != nil {
		return "", errors.New("invalid Rex run response")
	}
	var result struct {
		BlockIDs []string `json:"block_ids"`
	}
	if err := json.Unmarshal(data, &result); err != nil {
		return "", errors.New("invalid Rex run response")
	}
	if len(result.BlockIDs) != 1 || !rexBlockIDRe.MatchString(result.BlockIDs[0]) {
		return "", errors.New("invalid Rex run response: expected one full block:<uuid> ID")
	}
	id := result.BlockIDs[0]
	workspaceMu.Lock()
	if _, exists := workspaceOwned[id]; exists {
		workspaceMu.Unlock()
		return "", fmt.Errorf("Rex returned block ID already registered: %s", id)
	}
	workspaceOwned[id] = false
	workspaceMu.Unlock()
	return id, nil
}

func closeTerminal(ctx context.Context, id string) (string, error) {
	session, err := workspaceSessionID()
	if err != nil {
		return "", err
	}
	if !rexBlockIDRe.MatchString(id) {
		return "", fmt.Errorf("invalid Rex block ID %q: use the full block:<uuid> ID", truncateRunes(cleanLine(id, 120), 60))
	}
	workspaceMu.Lock()
	closing, owned := workspaceOwned[id]
	if owned && !closing {
		workspaceOwned[id] = true
	}
	workspaceMu.Unlock()
	if !owned {
		return "", fmt.Errorf("Rex block %s was not created by this Marvin process", id)
	}
	if closing {
		return "", fmt.Errorf("Rex block %s is already being closed", id)
	}
	releaseClosing := func() {
		workspaceMu.Lock()
		if _, ok := workspaceOwned[id]; ok {
			workspaceOwned[id] = false
		}
		workspaceMu.Unlock()
	}
	unlock, err := lockBlock(ctx, id)
	if err != nil {
		releaseClosing()
		return "", fmt.Errorf("close of %s was not started: %w", id, err)
	}
	defer unlock()
	if _, err := runDiscard(ctx, "rex", []string{"block", "close", "-s", session, id}); err != nil {
		releaseClosing()
		if isAmbiguousCLI(err) {
			return "", fmt.Errorf("close uncertain: rex block close did not finish; block %s may still exist: %v", id, err)
		}
		return "", fmt.Errorf("could not close %s: %v", id, err)
	}
	workspaceMu.Lock()
	delete(workspaceOwned, id)
	workspaceMu.Unlock()
	return "Closed " + id + ".", nil
}

func OwnsBlock(id string) bool {
	if !rexBlockIDRe.MatchString(id) {
		return false
	}
	workspaceMu.Lock()
	defer workspaceMu.Unlock()
	_, ok := workspaceOwned[id]
	return ok
}
