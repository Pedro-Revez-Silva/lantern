package store

import (
	"context"
	"database/sql/driver"
	"errors"
	"testing"

	"lantern/internal/store/storetest"
)

func TestDiscardedConnectionsLeaveTheStore(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	for range 8 {
		conn, err := s.write.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		s.discard(conn)
	}
	if err := s.Write(ctx, func(*Tx) error { return nil }); err != nil {
		t.Fatal(err)
	}
	count := 0
	s.connections.Range(func(_, _ any) bool {
		count++
		return true
	})
	if count != 2 {
		t.Fatalf("store retains %d connections with one reader and one writer open", count)
	}
}

type cancelAfterControl struct {
	sqliteConnection
	statement string
	cancel    context.CancelFunc
	applied   bool
}

func (c *cancelAfterControl) ExecContext(ctx context.Context, statement string, args []driver.NamedValue) (driver.Result, error) {
	result, err := c.sqliteConnection.ExecContext(ctx, statement, args)
	if err == nil && statement == c.statement {
		c.statement = ""
		c.applied = true
		c.cancel()
		return nil, ctx.Err()
	}
	return result, err
}

func TestCancelledBeginAfterSQLiteAppliedIt(t *testing.T) {
	cases := []struct {
		name      string
		statement string
		read      bool
		ephemeral bool
	}{
		{name: "read", statement: "BEGIN DEFERRED", read: true},
		{name: "durable", statement: "BEGIN IMMEDIATE"},
		{name: "ephemeral", statement: "BEGIN IMMEDIATE", ephemeral: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s, raw := openTest(t)
			background := context.Background()
			ctx, cancel := context.WithCancel(background)
			defer cancel()
			db := s.write
			if tc.read {
				db = s.read
			}
			conn, err := db.Conn(background)
			if err != nil {
				t.Fatal(err)
			}
			var fault *cancelAfterControl
			if err := conn.Raw(func(dc any) error {
				pooled := dc.(*pooledConnection)
				fault = &cancelAfterControl{sqliteConnection: pooled.sqliteConnection, statement: tc.statement, cancel: cancel}
				pooled.sqliteConnection = fault
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			conn.Close()

			read := func(*ReadTx) error { t.Fatal("read began despite cancellation"); return nil }
			write := func(*Tx) error { t.Fatal("write began despite cancellation"); return nil }
			switch {
			case tc.read:
				err = s.Read(ctx, read)
			case tc.ephemeral:
				err = s.WriteEphemeral(ctx, write)
			default:
				err = s.Write(ctx, write)
			}
			if !fault.applied || !errors.Is(err, context.Canceled) {
				t.Fatalf("BEGIN applied=%t, error=%v", fault.applied, err)
			}

			other, err := raw.Conn(background)
			if err != nil {
				t.Fatal(err)
			}
			defer other.Close()
			storetest.ExecConn(t, other, "PRAGMA busy_timeout = 0")
			if _, err := other.ExecContext(background, "BEGIN IMMEDIATE"); err != nil {
				t.Errorf("another connection could not take the write lock: %v", err)
			} else {
				storetest.ExecConn(t, other, "ROLLBACK")
			}

			if tc.read {
				err = s.Read(background, func(*ReadTx) error { return nil })
			} else {
				err = s.Write(background, func(*Tx) error { return nil })
			}
			if err != nil {
				t.Errorf("next transaction failed: %v", err)
			}
			next, err := db.Conn(background)
			if err != nil {
				t.Fatal(err)
			}
			defer next.Close()
			if err := next.Raw(func(dc any) error {
				if dc.(*pooledConnection).sqliteConnection != fault {
					t.Error("a connection recoverable by rollback was discarded")
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
