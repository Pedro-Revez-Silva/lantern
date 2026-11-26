package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"modernc.org/sqlite"
)

const (
	BusyTimeoutMillis = 5000
	readConnections   = 4
	ReleaseGap        = 25 * time.Millisecond
)

var ErrBusy = errors.New("store: the database is locked by another writer")

type Store struct {
	path     string
	read     *sql.DB
	write    *sql.DB
	slot     chan struct{}
	released time.Time
}

func Open(path string) (*Store, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	dsn := (&url.URL{Scheme: "file", Path: absolute, RawQuery: "mode=rw&_txlock=immediate"}).String()
	read := sql.OpenDB(connector{driver: newDriver(true), dsn: dsn})
	read.SetMaxOpenConns(readConnections)
	read.SetMaxIdleConns(readConnections)
	write := sql.OpenDB(connector{driver: newDriver(false), dsn: dsn})
	write.SetMaxOpenConns(1)
	write.SetMaxIdleConns(1)
	write.SetConnMaxLifetime(0)
	write.SetConnMaxIdleTime(0)
	s := &Store{path: absolute, read: read, write: write, slot: make(chan struct{}, 1)}
	if err := s.ping(); err != nil {
		s.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) ping() error {
	ctx := context.Background()
	if err := s.read.PingContext(ctx); err != nil {
		return fmt.Errorf("opening %s for reading: %w", s.path, err)
	}
	if err := s.write.PingContext(ctx); err != nil {
		return fmt.Errorf("opening %s for writing: %w", s.path, err)
	}
	return nil
}

func (s *Store) Path() string {
	return s.path
}

func (s *Store) Close() error {
	return errors.Join(s.read.Close(), s.write.Close())
}

type connector struct {
	driver *sqlite.Driver
	dsn    string
}

func (c connector) Connect(context.Context) (driver.Conn, error) {
	return c.driver.Open(c.dsn)
}

func (c connector) Driver() driver.Driver {
	return c.driver
}

func newDriver(readOnly bool) *sqlite.Driver {
	d := &sqlite.Driver{}
	d.RegisterConnectionHook(func(conn sqlite.ExecQuerierContext, _ string) error {
		pragmas := []string{"PRAGMA foreign_keys = ON", fmt.Sprintf("PRAGMA busy_timeout = %d", BusyTimeoutMillis)}
		if readOnly {
			pragmas = append(pragmas, "PRAGMA query_only = 1")
		}
		for _, pragma := range pragmas {
			if _, err := conn.ExecContext(context.Background(), pragma, nil); err != nil {
				return err
			}
		}
		registerer, ok := conn.(sqlite.AuthorizerRegisterer)
		if !ok {
			return errors.New("the SQLite driver cannot install an authorizer")
		}
		return registerer.RegisterAuthorizer(authorize)
	})
	return d
}

type Row struct {
	row *sql.Row
	err error
}

func (r Row) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	return r.row.Scan(dest...)
}

func (s *Store) QueryRow(ctx context.Context, query string, args ...any) Row {
	if err := checkStatement(query); err != nil {
		return Row{err: err}
	}
	return Row{row: s.read.QueryRowContext(ctx, query, args...)}
}

func (s *Store) Query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := checkStatement(query); err != nil {
		return nil, err
	}
	return s.read.QueryContext(ctx, query, args...)
}

type Tx struct {
	tx *sql.Tx
}

func (t *Tx) Exec(ctx context.Context, query string, args ...any) (sql.Result, error) {
	if err := checkStatement(query); err != nil {
		return nil, err
	}
	return t.tx.ExecContext(ctx, query, args...)
}

func (t *Tx) QueryRow(ctx context.Context, query string, args ...any) Row {
	if err := checkStatement(query); err != nil {
		return Row{err: err}
	}
	return Row{row: t.tx.QueryRowContext(ctx, query, args...)}
}

func (t *Tx) Query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := checkStatement(query); err != nil {
		return nil, err
	}
	return t.tx.QueryContext(ctx, query, args...)
}

func (s *Store) Write(ctx context.Context, work func(*Tx) error) error {
	select {
	case s.slot <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer s.release(true)
	if err := s.letOthersIn(ctx); err != nil {
		return err
	}
	tx, err := s.write.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := work(&Tx{tx: tx}); err != nil {
		return errors.Join(err, ignoreDone(tx.Rollback()))
	}
	return tx.Commit()
}

func (s *Store) release(wrote bool) {
	if wrote {
		s.released = time.Now()
	}
	<-s.slot
}

func (s *Store) letOthersIn(ctx context.Context) error {
	wait := ReleaseGap - time.Since(s.released)
	if wait <= 0 {
		return nil
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func ignoreDone(err error) error {
	if errors.Is(err, sql.ErrTxDone) {
		return nil
	}
	return err
}

func (s *Store) ExecWithoutWaiting(ctx context.Context, query string, args ...any) error {
	if err := checkStatement(query); err != nil {
		return err
	}
	select {
	case s.slot <- struct{}{}:
	default:
		return ErrBusy
	}
	wrote := false
	defer func() { s.release(wrote) }()
	if time.Since(s.released) < ReleaseGap {
		return ErrBusy
	}
	conn, err := s.write.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "PRAGMA busy_timeout = 0"); err != nil {
		return err
	}
	_, execErr := conn.ExecContext(ctx, query, args...)
	_, restoreErr := conn.ExecContext(context.Background(), fmt.Sprintf("PRAGMA busy_timeout = %d", BusyTimeoutMillis))
	if restoreErr != nil {
		return errors.Join(execErr, restoreErr, conn.Raw(func(any) error { return driver.ErrBadConn }))
	}
	if IsBusy(execErr) {
		return errors.Join(ErrBusy, execErr)
	}
	wrote = execErr == nil
	return execErr
}

func IsBusy(err error) bool {
	var sqliteErr *sqlite.Error
	if !errors.As(err, &sqliteErr) {
		return false
	}
	primary := sqliteErr.Code() & 0xff
	return primary == 5 || primary == 6
}

func (s *Store) pragma(ctx context.Context, statement string) (*sql.Rows, error) {
	if !strings.HasPrefix(statement, "PRAGMA ") {
		return nil, fmt.Errorf("store: %q is not a pragma", statement)
	}
	return s.read.QueryContext(ctx, statement)
}
