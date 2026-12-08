package store_test

import (
	"bufio"
	"context"
	"database/sql"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const (
	crashChildDatabase = "LANTERN_STORE_CRASH_DATABASE"
	crashChildClasses  = "LANTERN_STORE_CRASH_CLASSES"
	crashChildHold     = "LANTERN_STORE_CRASH_HOLD"
)

func TestMain(m *testing.M) {
	if database := os.Getenv(crashChildDatabase); database != "" {
		os.Exit(runCrashChild(database, os.Getenv(crashChildClasses), os.Getenv(crashChildHold) == "transaction"))
	}
	os.Exit(m.Run())
}

func crashWrite(s *store.Store, class byte) func(context.Context, func(*store.Tx) error) error {
	if class == 'e' {
		return s.WriteEphemeral
	}
	return s.Write
}

func runCrashChild(database, classes string, inTransaction bool) int {
	ctx := context.Background()
	if _, err := store.LockBackgroundWork(ctx, database); err != nil {
		fmt.Fprintln(os.Stderr, "ownership:", err)
		return 3
	}
	s, err := store.Open(database)
	if err != nil {
		fmt.Fprintln(os.Stderr, "open:", err)
		return 4
	}
	for i := range len(classes) {
		err := crashWrite(s, classes[i])(ctx, func(tx *store.Tx) error {
			_, err := tx.Exec(ctx, "INSERT INTO settings VALUES (?,?)", "crash-"+strconv.Itoa(i+1), string(classes[i]))
			return err
		})
		if err != nil {
			fmt.Fprintln(os.Stderr, "write:", err)
			return 5
		}
		fmt.Printf("committed %d\n", i+1)
	}
	if !inTransaction {
		fmt.Println("holding")
		select {}
	}
	err = s.Write(ctx, func(tx *store.Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO settings VALUES ('crash-inflight','d')"); err != nil {
			return err
		}
		fmt.Println("holding")
		select {}
	})
	fmt.Fprintln(os.Stderr, "the held write returned:", err)
	return 6
}

type crashChild struct {
	cmd    *exec.Cmd
	stderr strings.Builder
}

func startCrashChild(t *testing.T, database, classes string, inTransaction bool) (*crashChild, []string) {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	hold := "idle"
	if inTransaction {
		hold = "transaction"
	}
	child := &crashChild{cmd: exec.Command(executable, "-test.run=^$")}
	child.cmd.Env = append(os.Environ(), crashChildDatabase+"="+database, crashChildClasses+"="+classes, crashChildHold+"="+hold)
	child.cmd.Stderr = &child.stderr
	child.cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	stdout, err := child.cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := child.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(child.kill)
	var acknowledged []string
	lines := bufio.NewScanner(stdout)
	for lines.Scan() {
		line := lines.Text()
		if line == "holding" {
			go io.Copy(io.Discard, stdout)
			return child, acknowledged
		}
		count, found := strings.CutPrefix(line, "committed ")
		if !found {
			t.Fatalf("unexpected child output %q", line)
		}
		acknowledged = append(acknowledged, "crash-"+count)
	}
	child.kill()
	t.Fatalf("the child exited before holding the database: %s", child.stderr.String())
	return nil, nil
}

func (c *crashChild) kill() {
	if c.cmd.ProcessState == nil {
		c.cmd.Process.Kill()
		c.cmd.Wait()
	}
}

func crashRows(t *testing.T, raw *sql.DB) []string {
	t.Helper()
	rows, err := raw.Query("SELECT key FROM settings WHERE key LIKE 'crash-%' OR key='handoff' ORDER BY key")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var keys []string
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			t.Fatal(err)
		}
		keys = append(keys, key)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return keys
}

func TestAKilledOwnerHandsTheDatabaseOverWithExactlyItsAcknowledgedWrites(t *testing.T) {
	seed := uint64(20261208)
	if text := os.Getenv("LANTERN_CRASH_SEED"); text != "" {
		parsed, err := strconv.ParseUint(text, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		seed = parsed
	}
	rng := rand.New(rand.NewPCG(seed, seed^0xda942042e4dd58b5))
	for round := range 6 {
		classes := make([]byte, rng.IntN(5))
		for i := range classes {
			classes[i] = "de"[rng.IntN(2)]
		}
		inTransaction := round%3 != 2
		name := fmt.Sprintf("round %d classes %q in-transaction %v (LANTERN_CRASH_SEED=%d)", round, classes, inTransaction, seed)
		t.Run(strconv.Itoa(round), func(t *testing.T) {
			database := storetest.NewDatabase(t)
			child, acknowledged := startCrashChild(t, database, string(classes), inTransaction)
			if len(acknowledged) != len(classes) {
				t.Fatalf("%s: the child acknowledged %v", name, acknowledged)
			}
			if release, err := store.LockBackgroundWork(t.Context(), database); err == nil {
				release()
				t.Fatalf("%s: background work ownership was granted while its owner was alive", name)
			}
			probe, err := sql.Open("sqlite", "file:"+database+"?_pragma=busy_timeout(0)")
			if err != nil {
				t.Fatal(err)
			}
			defer probe.Close()
			conn, err := probe.Conn(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			_, beginErr := conn.ExecContext(t.Context(), "BEGIN IMMEDIATE")
			if beginErr == nil {
				conn.ExecContext(t.Context(), "ROLLBACK")
			}
			conn.Close()
			if inTransaction != (beginErr != nil) {
				t.Fatalf("%s: another connection could begin a write: %v", name, beginErr)
			}
			successor, err := store.Open(database)
			if err != nil {
				t.Fatal(err)
			}
			defer successor.Close()
			waiting := make(chan error, 1)
			go func() {
				waiting <- successor.Write(context.Background(), func(tx *store.Tx) error {
					_, err := tx.Exec(context.Background(), "INSERT INTO settings VALUES ('handoff','d')")
					return err
				})
			}()
			child.kill()
			if err := <-waiting; err != nil {
				t.Fatalf("%s: the writer queued behind the killed owner failed: %v", name, err)
			}
			release, err := store.LockBackgroundWork(t.Context(), database)
			if err != nil {
				t.Fatalf("%s: background work ownership was not handed over after the owner died: %v", name, err)
			}
			release()
			raw := storetest.Raw(t, database)
			want := append(slices.Clone(acknowledged), "handoff")
			slices.Sort(want)
			if got := crashRows(t, raw); !slices.Equal(got, want) {
				t.Fatalf("%s: rows after the crash %v, want exactly the acknowledged writes %v", name, got, want)
			}
			var integrity string
			if err := raw.QueryRow("PRAGMA integrity_check").Scan(&integrity); err != nil || integrity != "ok" {
				t.Fatalf("%s: integrity %q %v", name, integrity, err)
			}
		})
	}
}
