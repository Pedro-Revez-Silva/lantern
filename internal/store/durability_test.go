package store

import (
	"context"
	"errors"
	"strings"
	"testing"

	"modernc.org/sqlite"
)

func writeConnectionSynchronous(t *testing.T, s *Store) int64 {
	t.Helper()
	conn, err := s.write.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	rows, err := s.controlRows(context.Background(), conn, "PRAGMA synchronous")
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	return rows[0][0].(int64)
}

func observedSynchronous(t *testing.T, s *Store) func() int64 {
	t.Helper()
	return func() int64 { return writeConnectionSynchronous(t, s) }
}

func controlSequence(s *Store, run func()) []string {
	var sequence []string
	watch := observer(func(action sqlite.AuthorizerActionCode, first, second string) {
		switch action {
		case sqlite.AuthPragma:
			if first == "synchronous" {
				sequence = append(sequence, "synchronous "+second)
			}
		case sqlite.AuthTransaction:
			sequence = append(sequence, first)
		}
	})
	s.observed.Store(&watch)
	defer s.observed.Store(nil)
	run()
	return sequence
}

func TestAnEphemeralWriteCommitsAtNormalAndLeavesTheConnectionAtFull(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	if got := writeConnectionSynchronous(t, s); got != synchronousFull {
		t.Fatalf("a fresh write connection runs at synchronous=%d", got)
	}
	sequence := controlSequence(s, func() {
		if err := s.WriteEphemeral(ctx, func(tx *Tx) error {
			_, err := tx.Exec(ctx, "INSERT INTO settings (key,value) VALUES ('ephemeral','1')")
			return err
		}); err != nil {
			t.Fatal(err)
		}
	})
	if want := "synchronous NORMAL,BEGIN,COMMIT,synchronous FULL,synchronous "; strings.Join(sequence, ",") != want {
		t.Fatalf("the ephemeral write ran %v, want %s", sequence, want)
	}
	if got := writeConnectionSynchronous(t, s); got != synchronousFull {
		t.Fatalf("after an ephemeral write the connection is at synchronous=%d", got)
	}
	var value string
	if err := raw.QueryRow("SELECT value FROM settings WHERE key='ephemeral'").Scan(&value); err != nil || value != "1" {
		t.Fatalf("the ephemeral write was not committed: %q %v", value, err)
	}
	sequence = controlSequence(s, func() {
		if err := s.Write(ctx, func(*Tx) error { return nil }); err != nil {
			t.Fatal(err)
		}
	})
	if strings.Join(sequence, ",") != "BEGIN,COMMIT" {
		t.Fatalf("a durable write ran %v", sequence)
	}
}

func TestEveryWayOutOfAnEphemeralWriteRestoresFull(t *testing.T) {
	s, raw := openTest(t)
	if _, err := raw.Exec("CREATE TABLE durability_parent (id TEXT PRIMARY KEY); CREATE TABLE durability_child (parent TEXT REFERENCES durability_parent(id) DEFERRABLE INITIALLY DEFERRED)"); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func() error{
		"cancelled before the connection": func() error {
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			return s.WriteEphemeral(ctx, func(*Tx) error { return nil })
		},
		"cancelled inside the transaction": func() error {
			ctx, cancel := context.WithCancel(context.Background())
			return s.WriteEphemeral(ctx, func(tx *Tx) error {
				cancel()
				_, err := tx.Exec(ctx, "INSERT INTO settings (key,value) VALUES ('cancelled','1')")
				return err
			})
		},
		"the work fails": func() error {
			return s.WriteEphemeral(context.Background(), func(*Tx) error { return errors.New("refused") })
		},
		"the commit fails": func() error {
			return s.WriteEphemeral(context.Background(), func(tx *Tx) error {
				_, err := tx.Exec(context.Background(), "INSERT INTO durability_child VALUES ('missing')")
				return err
			})
		},
		"the work panics": func() (err error) {
			defer func() {
				if recover() != nil {
					err = errors.New("panicked")
				}
			}()
			return s.WriteEphemeral(context.Background(), func(*Tx) error { panic("boom") })
		},
		"a no-wait touch": func() error {
			return s.ExecEphemeralWithoutWaiting(context.Background(), "UPDATE settings SET value='x' WHERE key='none'")
		},
	}
	level := observedSynchronous(t, s)
	for name, run := range cases {
		t.Run(name, func(t *testing.T) {
			err := run()
			if name != "a no-wait touch" && err == nil {
				t.Fatal("the write succeeded")
			}
			if got := level(); got != synchronousFull {
				t.Fatalf("after %s the write connection is at synchronous=%d", name, got)
			}
			if err := s.Write(context.Background(), func(*Tx) error { return nil }); err != nil {
				t.Fatalf("the store cannot write after %s: %v", name, err)
			}
		})
	}
}

func TestWriteWatchesSeeEveryTableAndItsClass(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	var seen []string
	stop := s.WatchWrites(func(class Durability, table string) {
		prefix := "durable "
		if class == Ephemeral {
			prefix = "ephemeral "
		}
		seen = append(seen, prefix+table)
	})
	defer stop()
	_ = s.WriteEphemeral(ctx, func(tx *Tx) error {
		_, err := tx.Exec(ctx, "INSERT INTO settings (key,value) VALUES ('watched','1')")
		return err
	})
	_ = s.Write(ctx, func(tx *Tx) error {
		_, err := tx.Exec(ctx, "DELETE FROM settings WHERE key='watched'")
		return err
	})
	if len(seen) != 2 || seen[0] != "ephemeral settings" || seen[1] != "durable settings" {
		t.Fatalf("watched %v", seen)
	}
}
