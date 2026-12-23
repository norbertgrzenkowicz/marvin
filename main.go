package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"marvin/internal/desktop"
	"marvin/internal/host"
	"marvin/internal/mcp"
	"marvin/internal/provider"
)

//go:embed web
var files embed.FS

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	addr := flag.String("listen", "127.0.0.1:18787", "HTTP listen address")
	path := flag.String("db", "var/marvin.db", "private SQLite path")
	model := flag.String("provider", "opencode", "default provider for new bots")
	connectors := flag.String("mcp", "", "Streamable HTTP MCP configuration file")
	sources := map[string]string{}
	flag.Func("build-source", "botID=readOnlyTool for the latest two completed builds", func(value string) error {
		id, name, ok := strings.Cut(value, "=")
		if !ok || !validID.MatchString(id) || name == "" || sources[id] != "" {
			return fmt.Errorf("specify one botID=tool per bot")
		}
		sources[id] = name
		return nil
	})
	computer := flag.String("desktop", "", "desktop stdio MCP configuration file")
	flag.Parse()
	token := os.Getenv("MARVIN_TOKEN")
	localJacek, polly := jacekHostSettings()
	h, _, err := net.SplitHostPort(*addr)
	if err != nil {
		return err
	}
	if !net.ParseIP(h).IsLoopback() && len(token) < 24 {
		return errors.New("set MARVIN_TOKEN (24+ characters) to listen outside loopback")
	}
	a, err := openApp(*path, config{DefaultProvider: *model, Token: token, IVONAJacek: localJacek, Polly: polly})
	if err != nil {
		return err
	}
	defer a.Close()
	a.generate = provider.Generate
	a.host = host.Chat
	for i, p := range a.providers {
		if p.ID != "local" {
			a.providers[i].Available = provider.Available(p.ID)
		}
	}
	remote, err := mcp.Load(*connectors)
	if err != nil {
		return err
	}
	a.cfg.ConnectorRevision = remote.Revision()
	a.cfg.RemoteReads = map[string]bool{}
	for _, t := range remote.Tools() {
		a.cfg.RemoteReads[t.Name] = t.ReadOnly && !t.Computer
		a.tools[t.Name] = tool{t.Name, t.Description, t.ReadOnly, t.Computer, remote.Call}
	}
	for _, name := range sources {
		if t := a.tools[name]; !t.ReadOnly || t.Computer {
			return errors.New("build source must be a configured read-only MCP tool")
		}
	}
	a.cfg.BuildSources = sources
	screen, err := desktop.Load(*computer)
	if err != nil {
		return err
	}
	defer screen.Close()
	for _, t := range screen.Tools() {
		if _, ok := a.tools[t.Name]; ok {
			return fmt.Errorf("duplicate tool %q", t.Name)
		}
		d := t.Description
		if schema := screen.InputSchema(t.Name); len(schema) > 0 {
			d += " Arguments: " + string(schema)
		}
		a.tools[t.Name] = tool{t.Name, d, t.ReadOnly, true, screen.Call}
	}
	if os.Getenv("MARVIN_HOST_READS") == "1" {
		for name, cmd := range map[string]string{"list_sessions": "/sessions ids", "list_terminals": "/rex ids"} {
			if _, ok := a.tools[name]; ok {
				return fmt.Errorf("duplicate tool %q", name)
			}
			a.tools[name] = tool{Name: name, Description: "List local " + name[5:] + " (no arguments)", ReadOnly: true, call: func(ctx context.Context, _ string, _ json.RawMessage) (string, error) { return host.Run(ctx, cmd) }}
		}
	}
	assets, err := fs.Sub(files, "web")
	if err != nil {
		return err
	}
	l, err := net.Listen("tcp", *addr)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	transcribe := localTranscriber()
	if transcribe != nil {
		defer transcribe.Close()
	}
	server := http.Server{Handler: a.handler(assets, transcribe), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second, BaseContext: func(net.Listener) context.Context { return ctx }}
	var workers sync.WaitGroup
	for range 3 {
		workers.Go(func() { a.work(ctx) })
	}
	done := make(chan error, 1)
	go func() { done <- server.Serve(l) }()
	log.Printf("Marvin listening on http://%s", l.Addr())
	select {
	case <-ctx.Done():
	case err = <-done:
		stop()
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	server.Shutdown(shutdown)
	workers.Wait()
	return err
}
