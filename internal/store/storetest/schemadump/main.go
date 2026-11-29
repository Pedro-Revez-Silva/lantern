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
	out := flag.String("out", "testdata/schema.sql", "file to write the schema Node creates at boot to")
	lazy := flag.String("lazy", "testdata/lazy-schema.sql", "file to write the tables Node creates on first use, for the features native routes touch")
	flag.Parse()
	if err := run(*repository, *out, *lazy); err != nil {
		fmt.Fprintf(os.Stderr, "schemadump: %v\n", err)
		os.Exit(1)
	}
}

func run(repository, out, lazy string) error {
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
	boot, err := dump(database, nil)
	if err != nil {
		return err
	}
	if err := createOnFirstUse(root, database); err != nil {
		return err
	}
	later, err := dump(database, boot.names)
	if err != nil {
		return err
	}
	return errors.Join(os.WriteFile(out, []byte(boot.text), 0o644), os.WriteFile(lazy, []byte(later.text), 0o644))
}

const firstUse = `
const [root, database] = process.argv.slice(1)
const load = (file) => import(root + '/src/server/' + file)
const { Store } = await load('store.ts')
const store = new Store(database, { demo: false })
;(await load('library-access.ts')).ensureLibraryAccessSchema(store)
;(await load('title-consolidation.ts')).ensureTitleConsolidationSchema(store)
;(await load('watch-later-ledger.ts')).ensureWatchLaterLedger(store)
;(await load('source-coordinates.ts')).ensureCoordinateSchema(store)
;(await load('seerr-watchlist.ts')).ensureSeerrWatchlistSchema(store)
;(await load('playlists.ts')).ensurePlaylistsSchema(store)
;(await load('request-import-holds.ts')).ensureRequestImportHoldsSchema(store)
try {
  ;(await load('taste-choices.ts')).recordNativeTasteChoice(store, 'schemadump', 'schemadump')
} catch {}
store.run('DELETE FROM taste_choice_events')
store.close()
`

func createOnFirstUse(root, database string) error {
	command := exec.Command("node", "--input-type=module", "-e", firstUse, root, database)
	command.Dir = root
	command.Stdout, command.Stderr = os.Stderr, os.Stderr
	return command.Run()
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

type schema struct {
	text  string
	names map[string]bool
}

func dump(database string, skip map[string]bool) (schema, error) {
	s, err := store.Open(database)
	if err != nil {
		return schema{}, err
	}
	defer s.Close()
	rows, err := s.Query(context.Background(), "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid")
	if err != nil {
		return schema{}, err
	}
	defer rows.Close()
	result := schema{names: map[string]bool{}}
	var text strings.Builder
	for rows.Next() {
		var name, statement string
		if err := rows.Scan(&name, &statement); err != nil {
			return schema{}, err
		}
		result.names[name] = true
		if skip[name] {
			continue
		}
		text.WriteString(strings.TrimSpace(statement))
		text.WriteString(";\n")
	}
	result.text = text.String()
	return result, rows.Err()
}
