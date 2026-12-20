package desktop

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// TestHelperProcess is a real stdio MCP fixture subprocess when invoked with "--".
func TestHelperProcess(t *testing.T) {
	if _, ok := fixtureTailArgs(); !ok {
		return
	}
	os.Exit(runFixture())
}

type fixtureMsg struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
	Error   json.RawMessage `json:"error"`
}

func fixtureTailArgs() ([]string, bool) {
	for i, a := range os.Args {
		if a == "--" {
			return os.Args[i+1:], true
		}
	}
	return nil, false
}

func fixtureMode() string {
	tail, _ := fixtureTailArgs()
	if len(tail) > 1 {
		return tail[1]
	}
	return ""
}

func fixtureEnvInfo() map[string]any {
	_, tokenSeen := os.LookupEnv("MARVIN_TOKEN")
	secretSeen := false
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "UNRELATED_SECRET=") {
			secretSeen = true
		}
	}
	display, _ := os.LookupEnv("DISPLAY")
	_, pathSet := os.LookupEnv("PATH")
	return map[string]any{"tokenSeen": tokenSeen, "secretSeen": secretSeen, "display": display, "pathSet": pathSet}
}

func runFixture() int {
	out := bufio.NewWriter(os.Stdout)
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64<<10), 1<<20)
	pid := os.Getpid()
	mode := fixtureMode()
	initialized := false
	initCount := 0
	callCount := 0
	var pendingCallID json.RawMessage
	const pendingServerID = "99"

	write := func(v any) bool {
		b, err := json.Marshal(v)
		if err != nil {
			return false
		}
		if _, err := out.Write(b); err != nil {
			return false
		}
		if err := out.WriteByte('\n'); err != nil {
			return false
		}
		return out.Flush() == nil
	}
	result := func(id json.RawMessage, res any) map[string]any {
		return map[string]any{"jsonrpc": "2.0", "id": id, "result": res}
	}
	rpcErr := func(id json.RawMessage, code int, msg string) map[string]any {
		return map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": code, "message": msg}}
	}
	textResult := func(id json.RawMessage, text string) map[string]any {
		return result(id, map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}})
	}

	for in.Scan() {
		line := in.Bytes()
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var msg fixtureMsg
		if err := json.Unmarshal(line, &msg); err != nil {
			return 2
		}
		if msg.Method == "" {
			if pendingCallID != nil && string(bytes.TrimSpace(msg.ID)) == pendingServerID {
				answered := strings.Contains(string(msg.Error), "-32601")
				text := fmt.Sprintf("server request answered method_not_found=%v", answered)
				if !write(textResult(pendingCallID, text)) {
					return 1
				}
				pendingCallID = nil
			}
			continue
		}
		switch msg.Method {
		case "initialize":
			initCount++
			proto := protocolVersion
			caps := map[string]any{"tools": map[string]any{}}
			switch mode {
			case "init-old":
				proto = "2024-11-05"
			case "init-badversion":
				proto = "1999-01-01"
			case "init-nullcaps":
				caps = nil
			case "init-notools":
				caps = map[string]any{"resources": map[string]any{}}
			}
			initRes := map[string]any{"serverInfo": map[string]any{"name": "fixture", "version": "1"}}
			if mode != "init-noversion" {
				initRes["protocolVersion"] = proto
			}
			if mode != "init-nocaps" {
				initRes["capabilities"] = caps
			}
			switch mode {
			case "init-null":
				if !write(result(msg.ID, nil)) {
					return 1
				}
			case "init-hang":
				time.Sleep(10 * time.Minute)
			default:
				if !write(result(msg.ID, initRes)) {
					return 1
				}
			}
		case "notifications/initialized":
			initialized = true
			if mode == "stop_reading" {
				time.Sleep(10 * time.Minute)
			}
		case "tools/call":
			callCount++
			var params struct {
				Name      string         `json:"name"`
				Arguments map[string]any `json:"arguments"`
			}
			if err := json.Unmarshal(msg.Params, &params); err != nil {
				if !write(rpcErr(msg.ID, -32602, "bad params")) {
					return 1
				}
				continue
			}
			if !initialized {
				if !write(rpcErr(msg.ID, -32000, "not initialized")) {
					return 1
				}
				continue
			}
			switch params.Name {
			case "echo", "noisy":
				if params.Name == "noisy" {
					if !write(map[string]any{"jsonrpc": "2.0", "method": "notifications/message", "params": map[string]any{"level": "info", "data": "working"}}) {
						return 1
					}
					if !write(map[string]any{"jsonrpc": "2.0", "method": "notifications/progress", "params": map[string]any{"progress": 1}}) {
						return 1
					}
				}
				tail, _ := fixtureTailArgs()
				payload := map[string]any{
					"pid":       pid,
					"tool":      params.Name,
					"arguments": params.Arguments,
					"tail":      tail,
					"calls":     callCount,
					"inits":     initCount,
				}
				for k, v := range fixtureEnvInfo() {
					payload[k] = v
				}
				b, _ := json.Marshal(payload)
				if !write(textResult(msg.ID, string(b))) {
					return 1
				}
			case "observe":
				if !write(result(msg.ID, map[string]any{"content": []any{
					map[string]any{"type": "image", "data": "cGl4ZWxz", "mimeType": "image/png"},
					map[string]any{"type": "text", "text": "tree: button Save"},
					map[string]any{"type": "image", "data": "cGl4ZWxz", "mimeType": "image/png"},
				}})) {
					return 1
				}
			case "structured":
				if !write(result(msg.ID, map[string]any{
					"content":           []any{},
					"structuredContent": map[string]any{"ok": true, "count": 2},
				})) {
					return 1
				}
			case "image_structured":
				kind, _ := params.Arguments["kind"].(string)
				image := map[string]any{"type": "image", "data": "cGl4ZWxz", "mimeType": "image/png"}
				var blocks []any
				switch kind {
				case "audio":
					blocks = []any{map[string]any{"type": "audio", "data": "YXVkaW8=", "mimeType": "audio/wav"}}
				case "whitespace":
					blocks = []any{map[string]any{"type": "text", "text": "   "}}
				case "mixed":
					blocks = []any{map[string]any{"type": "text", "text": "tree"}, image}
				default:
					blocks = []any{image}
				}
				if !write(result(msg.ID, map[string]any{
					"content":           blocks,
					"structuredContent": map[string]any{"count": 12},
				})) {
					return 1
				}
			case "delay":
				path, _ := params.Arguments["path"].(string)
				ms, _ := params.Arguments["ms"].(float64)
				if path == "" {
					return 1
				}
				if err := os.WriteFile(path, []byte(fmt.Sprintf("%d", pid)), 0o600); err != nil {
					return 1
				}
				time.Sleep(time.Duration(ms) * time.Millisecond)
				b, _ := json.Marshal(map[string]any{"pid": pid, "tool": params.Name, "calls": callCount, "inits": initCount})
				if !write(textResult(msg.ID, string(b))) {
					return 1
				}
			case "dispatch_die":
				path, _ := params.Arguments["path"].(string)
				if path == "" {
					return 1
				}
				f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
				if err != nil {
					return 1
				}
				if _, err := fmt.Fprintf(f, "%d\n", pid); err != nil {
					f.Close()
					return 1
				}
				if err := f.Close(); err != nil {
					return 1
				}
				return 5
			case "fail":
				if !write(result(msg.ID, map[string]any{
					"content": []any{map[string]any{"type": "text", "text": "accessibility tree unavailable"}},
					"isError": true,
				})) {
					return 1
				}
			case "slow":
				if mode == "slow" {
					time.Sleep(40 * time.Millisecond)
					b, _ := json.Marshal(map[string]any{"pid": pid, "tool": params.Name})
					if !write(textResult(msg.ID, string(b))) {
						return 1
					}
					continue
				}
				time.Sleep(10 * time.Minute)
			case "crash":
				fmt.Fprintln(os.Stderr, "fixture crash on purpose SUPERSECRET_STDERR_LEAK")
				return 7
			case "garbage":
				out.WriteString("this is not json\n")
				out.Flush()
			case "huge":
				big := strings.Repeat("x", maxLineBytes+100)
				if !write(textResult(msg.ID, big)) {
					return 1
				}
			case "longtext":
				big := strings.Repeat("y", maxResultBytes+1000)
				if !write(textResult(msg.ID, big)) {
					return 1
				}
			case "ask":
				pendingCallID = append(json.RawMessage(nil), msg.ID...)
				if !write(map[string]any{"jsonrpc": "2.0", "id": 99, "method": "ping", "params": map[string]any{}}) {
					return 1
				}
			case "badresult":
				kind, _ := params.Arguments["kind"].(string)
				if !write(fixtureBadResult(kind, msg.ID, result, rpcErr)) {
					return 1
				}
			default:
				if !write(rpcErr(msg.ID, -32601, "unknown tool: "+params.Name)) {
					return 1
				}
			}
		default:
			if len(msg.ID) > 0 {
				if !write(rpcErr(msg.ID, -32601, "unknown method")) {
					return 1
				}
			}
		}
	}
	if err := in.Err(); err != nil {
		return 2
	}
	return 0
}

func fixtureBadResult(kind string, id json.RawMessage, result func(json.RawMessage, any) map[string]any, rpcErr func(json.RawMessage, int, string) map[string]any) any {
	content := func(blocks ...any) map[string]any { return map[string]any{"content": blocks} }
	switch kind {
	case "null_result":
		return result(id, nil)
	case "missing_result":
		return map[string]any{"jsonrpc": "2.0", "id": id}
	case "null_content":
		return result(id, map[string]any{"content": nil})
	case "missing_content":
		return result(id, map[string]any{"isError": false})
	case "bad_content_type":
		return result(id, map[string]any{"content": "text"})
	case "bad_block":
		return result(id, content("hello"))
	case "null_block":
		return result(id, content(nil))
	case "bad_text_block":
		return result(id, content(map[string]any{"type": "text"}))
	case "null_text":
		return result(id, content(map[string]any{"type": "text", "text": nil}))
	case "empty_content":
		return result(id, content())
	case "image_only":
		return result(id, content(map[string]any{"type": "image", "data": "cGl4ZWxz", "mimeType": "image/png"}))
	case "bad_image":
		return result(id, content(map[string]any{"type": "image", "text": "cGl4ZWxz"}))
	case "missing_type":
		return result(id, content(map[string]any{"text": "hi"}))
	case "bad_structured":
		return result(id, map[string]any{"content": []any{}, "structuredContent": nil})
	case "bad_structured_array":
		return result(id, map[string]any{"content": []any{}, "structuredContent": []any{1}})
	case "bad_iserror":
		return result(id, map[string]any{"content": []any{map[string]any{"type": "text", "text": "hi"}}, "isError": "yes"})
	case "iserror_null":
		return result(id, map[string]any{"content": []any{map[string]any{"type": "text", "text": "hi"}}, "isError": nil})
	case "content_null_entry":
		return result(id, content(nil))
	case "content_mixed_null":
		return result(id, content(map[string]any{"type": "text", "text": "hi"}, nil))
	case "error_no_content":
		return result(id, map[string]any{"isError": true})
	case "empty_text":
		return result(id, content(map[string]any{"type": "text", "text": "   "}))
	case "error_empty":
		return result(id, map[string]any{"content": []any{}, "isError": true})
	default:
		return rpcErr(id, -32602, "unknown badresult kind")
	}
}
