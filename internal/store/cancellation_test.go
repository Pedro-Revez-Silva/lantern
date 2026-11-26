package store

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

const endless = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n) SELECT x FROM n"

func within(t *testing.T, limit time.Duration, run func() error) error {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- run() }()
	select {
	case err := <-done:
		return err
	case <-time.After(limit):
		t.Fatalf("still running after %s", limit)
		return nil
	}
}

func count(t *testing.T, raw *sql.DB, key string) int {
	t.Helper()
	var n int
	if err := raw.QueryRow("SELECT COUNT(*) FROM settings WHERE key=?", key).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func healthyWriter(t *testing.T, s *Store, raw *sql.DB, key string) {
	t.Helper()
	time.Sleep(ReleaseGap)
	err := within(t, 2*time.Second, func() error {
		return s.Write(context.Background(), func(tx *Tx) error {
			_, err := tx.Exec(context.Background(), "INSERT INTO settings (key, value) VALUES (?, 'healthy')", key)
			return err
		})
	})
	if err != nil {
		t.Fatalf("the next write failed: %v", err)
	}
	if count(t, raw, key) != 1 || inTransaction(t, s, s.write) || setting(t, s, s.write, "busy_timeout") != BusyTimeoutMillis {
		t.Fatal("the writer connection came back in a bad state")
	}
}

func TestCursorsLeftOpenByAWriteAreClosedBeforeItEnds(t *testing.T) {
	for name, finish := range map[string]func() error{
		"returns nil":   func() error { return nil },
		"returns error": func() error { return errors.New("handler failed") },
		"panics":        func() error { panic("handler bug") },
	} {
		t.Run(name, func(t *testing.T) {
			s, raw := openTest(t)
			ctx := context.Background()
			err := within(t, 2*time.Second, func() (err error) {
				defer func() {
					if recovered := recover(); recovered != nil {
						err = errors.New("panicked")
					}
				}()
				return s.Write(ctx, func(tx *Tx) error {
					rows, err := tx.Query(ctx, endless)
					if err != nil {
						return err
					}
					rows.Next()
					tx.QueryRow(ctx, "SELECT 1")
					if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('leaked', '1')"); err != nil {
						return err
					}
					return finish()
				})
			})
			if want := map[string]int{"returns nil": 1}[name]; count(t, raw, "leaked") != want {
				t.Fatalf("err %v, leaked row count %d, want %d", err, count(t, raw, "leaked"), want)
			}
			healthyWriter(t, s, raw, "after")
		})
	}
}

func TestCursorsLeftOpenByReadsNeverExhaustTheReadPool(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	for i := range 3 * readConnections {
		err := within(t, 2*time.Second, func() error {
			return s.Read(ctx, func(tx *ReadTx) error {
				rows, err := tx.Query(ctx, endless)
				if err != nil {
					return err
				}
				rows.Next()
				tx.QueryRow(ctx, "SELECT 1")
				if i%2 == 0 {
					return errors.New("handler failed")
				}
				return nil
			})
		})
		if err != nil && err.Error() != "handler failed" {
			t.Fatalf("read %d: %v", i, err)
		}
	}
	for name, db := range map[string]*sql.DB{"read": s.read} {
		if inTransaction(t, s, db) {
			t.Fatalf("a %s connection is still inside a transaction", name)
		}
	}
}

func TestCancellingWhileWaitingForTheSlot(t *testing.T) {
	s, raw := openTest(t)
	holding, release := make(chan struct{}), make(chan struct{})
	go s.Write(context.Background(), func(*Tx) error {
		close(holding)
		<-release
		return nil
	})
	<-holding
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	err := within(t, time.Second, func() error { return s.Write(ctx, func(*Tx) error { return nil }) })
	close(release)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("got %v", err)
	}
	healthyWriter(t, s, raw, "after")
}

func TestCancellingDuringBegin(t *testing.T) {
	s, raw := openTest(t)
	holder, err := raw.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	storetest.ExecConn(t, holder, "BEGIN IMMEDIATE")
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	err = within(t, 2*time.Second, func() error { return s.Write(ctx, func(*Tx) error { return nil }) })
	storetest.ExecConn(t, holder, "ROLLBACK")
	if err == nil {
		t.Fatal("a write whose BEGIN was cancelled reported success")
	}
	healthyWriter(t, s, raw, "after")
}

func TestCancellingWhileRowsStream(t *testing.T) {
	s, raw := openTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	err := within(t, 2*time.Second, func() error {
		return s.Write(ctx, func(tx *Tx) error {
			if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('streamed', '1')"); err != nil {
				return err
			}
			rows, err := tx.Query(ctx, endless)
			if err != nil {
				return err
			}
			for i := 0; rows.Next(); i++ {
				if i == 1000 {
					cancel()
				}
			}
			return rows.Err()
		})
	})
	if err == nil || count(t, raw, "streamed") != 0 {
		t.Fatalf("err %v, streamed rows %d", err, count(t, raw, "streamed"))
	}
	healthyWriter(t, s, raw, "after")
}

func TestCancellingDuringARunningStatement(t *testing.T) {
	s, raw := openTest(t)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	err := within(t, 2*time.Second, func() error {
		return s.Write(ctx, func(tx *Tx) error {
			var n int
			return tx.QueryRow(ctx, "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n) SELECT count(*) FROM n").Scan(&n)
		})
	})
	if err == nil {
		t.Fatal("an endless statement finished")
	}
	healthyWriter(t, s, raw, "after")
}

func TestCancellingBetweenStatements(t *testing.T) {
	s, raw := openTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	err := within(t, 2*time.Second, func() error {
		return s.Write(ctx, func(tx *Tx) error {
			if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('between', '1')"); err != nil {
				return err
			}
			cancel()
			_, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('between-2', '1')")
			return err
		})
	})
	if err == nil || count(t, raw, "between") != 0 {
		t.Fatalf("err %v, rows %d", err, count(t, raw, "between"))
	}
	healthyWriter(t, s, raw, "after")
}

func TestCancellingJustBeforeCommitStillCommits(t *testing.T) {
	s, raw := openTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	err := within(t, 2*time.Second, func() error {
		return s.Write(ctx, func(tx *Tx) error {
			_, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('committed', '1')")
			cancel()
			return err
		})
	})
	if err != nil || count(t, raw, "committed") != 1 {
		t.Fatalf("err %v, rows %d", err, count(t, raw, "committed"))
	}
	healthyWriter(t, s, raw, "after")
}

func TestCancellingAReadMidStreamReleasesItsSnapshot(t *testing.T) {
	s, raw := openTest(t)
	for range 2 * readConnections {
		ctx, cancel := context.WithCancel(context.Background())
		err := within(t, 2*time.Second, func() error {
			return s.Read(ctx, func(tx *ReadTx) error {
				rows, err := tx.Query(ctx, endless)
				if err != nil {
					return err
				}
				for i := 0; rows.Next(); i++ {
					if i == 100 {
						cancel()
					}
				}
				return rows.Err()
			})
		})
		if err == nil {
			t.Fatal("a cancelled read reported success")
		}
	}
	storetest.Exec(t, raw, "INSERT INTO settings (key, value) VALUES ('checkpoint', '1')")
	var busy, logged, moved int
	if err := raw.QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &logged, &moved); err != nil || busy != 0 {
		t.Fatalf("a read snapshot still blocks a full checkpoint: busy=%d %v", busy, err)
	}
	if inTransaction(t, s, s.read) {
		t.Fatal("a read connection is still inside a transaction")
	}
}
