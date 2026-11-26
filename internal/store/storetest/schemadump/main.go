package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"lantern/internal/store"
)

func main() {
	repository := flag.String("repository", "../../..", "Lantern repository root, where scripts/serve.mjs and dist/ live")
	out := flag.String("out", "testdata/schema.sql", "file to write the schema to")
	flag.Parse()
	if err := run(*repository, *out); err != nil {
		fmt.Fprintf(os.Stderr, "schemadump: %v\n", err)
		os.Exit(1)
	}
}

func run(repository, out string) error {
	root, err := filepath.Abs(repository)
	if err != nil {
		return err
	}
	scratch, err := os.MkdirTemp("", "lantern-schema-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(scratch)
	database := filepath.Join(scratch, "lantern.sqlite")
	if err := bootNode(root, scratch, database); err != nil {
		return err
	}
	schema, err := dump(database)
	if err != nil {
		return err
	}
	return os.WriteFile(out, []byte(schema), 0o644)
}

func freePort() (int, error) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port, nil
}

func bootNode(root, scratch, database string) error {
	port, err := freePort()
	if err != nil {
		return err
	}
	command := exec.Command("node", "scripts/serve.mjs")
	command.Dir = root
	command.Env = append(os.Environ(),
		"HOST=127.0.0.1",
		fmt.Sprintf("PORT=%d", port),
		"LANTERN_DEMO=false",
		"LANTERN_ALLOW_SIGNUP=true",
		"LANTERN_DB="+database,
	)
	for _, setting := range []string{"MEDIA_ROOT", "PLAYBACK_CACHE_ROOT", "IPTV_CACHE_ROOT", "RECORDINGS_ROOT", "RECORDING_EDITS_ROOT", "DOWNLOAD_ROOT"} {
		directory := filepath.Join(scratch, strings.ToLower(setting))
		if err := os.MkdirAll(directory, 0o700); err != nil {
			return err
		}
		command.Env = append(command.Env, "LANTERN_"+setting+"="+directory)
	}
	command.Stdout, command.Stderr = os.Stderr, os.Stderr
	if err := command.Start(); err != nil {
		return err
	}
	exited := make(chan error, 1)
	go func() { exited <- command.Wait() }()
	ready := waitForHealth(port, exited)
	_ = command.Process.Signal(syscall.SIGTERM)
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		_ = command.Process.Kill()
		<-exited
	}
	return ready
}

func waitForHealth(port int, exited <-chan error) error {
	target := fmt.Sprintf("http://127.0.0.1:%d/api/health", port)
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case err := <-exited:
			return fmt.Errorf("node exited before it answered: %v", err)
		default:
		}
		response, err := http.Get(target)
		if err == nil {
			response.Body.Close()
			if response.StatusCode == http.StatusOK {
				return nil
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
	return errors.New("node did not answer /api/health within 60 seconds")
}

func dump(database string) (string, error) {
	s, err := store.Open(database)
	if err != nil {
		return "", err
	}
	defer s.Close()
	rows, err := s.Query(context.Background(), "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid")
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var schema strings.Builder
	for rows.Next() {
		var name, statement string
		if err := rows.Scan(&name, &statement); err != nil {
			return "", err
		}
		schema.WriteString(strings.TrimSpace(statement))
		schema.WriteString(";\n")
	}
	return schema.String(), rows.Err()
}
