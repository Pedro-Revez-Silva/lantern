package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"modernc.org/sqlite"

	"lantern/internal/nameorder"
)

const (
	BusyTimeoutMillis = 5000
	readConnections   = 4
	ReleaseGap        = 25 * time.Millisecond
)

type Limits struct {
	WriteWait  time.Duration
	WriteQueue int
	Fairness   Fairness
}

var DefaultLimits = Limits{WriteWait: BusyTimeoutMillis * time.Millisecond, WriteQueue: 64, Fairness: DefaultFairness}

var (
	ErrClosed     = errors.New("store: the database is closing or closed")
	ErrBusy       = errors.New("store: the database is locked by another writer")
	ErrOverloaded = errors.New("store: too many native writes are waiting for the database")
	ErrLocked     = errors.New("store: another process held the database's write lock for the whole busy timeout")
	errRolledBack = errors.New("store: SQLite rolled back the transaction")
)

type Store struct {
	path        string
	limits      Limits
	read        *sql.DB
	write       *sql.DB
	connections sync.Map
	observed    atomic.Pointer[observer]
	slot        chan struct{}
	waiting     atomic.Int64
	budget      budget
	class       atomic.Int32
	writes      atomic.Pointer[WriteWatch]
	admission   sync.Mutex
	closing     chan struct{}
	pending     sync.WaitGroup
	closeOnce   sync.Once
	closeErr    error
}

func Open(path string) (*Store, error) {
	return OpenWith(path, DefaultLimits)
}

func OpenWith(path string, limits Limits) (*Store, error) {
	if limits.WriteWait <= 0 || limits.WriteQueue < 1 {
		return nil, fmt.Errorf("store: the write wait must be positive and the write queue at least 1 (got %s, %d)", limits.WriteWait, limits.WriteQueue)
	}
	if err := limits.Fairness.validate(); err != nil {
		return nil, err
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	dsn := (&url.URL{Scheme: "file", Path: absolute, RawQuery: "mode=rw"}).String()
	s := &Store{path: absolute, limits: limits, slot: make(chan struct{}, 1), closing: make(chan struct{}), budget: budget{fairness: limits.Fairness}}
	s.read = sql.OpenDB(connector{store: s, driver: readDriver, dsn: dsn})
	s.read.SetMaxOpenConns(readConnections)
	s.read.SetMaxIdleConns(readConnections)
	s.write = sql.OpenDB(connector{store: s, driver: newDriver(false), dsn: dsn})
	s.write.SetMaxOpenConns(1)
	s.write.SetMaxIdleConns(1)
	s.write.SetConnMaxLifetime(0)
	s.write.SetConnMaxIdleTime(0)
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
	s.closeOnce.Do(func() {
		s.admission.Lock()
		close(s.closing)
		s.admission.Unlock()
		s.pending.Wait()
		s.closeErr = errors.Join(s.read.Close(), s.write.Close())
	})
	return s.closeErr
}

func (s *Store) admit() error {
	s.admission.Lock()
	defer s.admission.Unlock()
	if err := s.checkOpen(); err != nil {
		return err
	}
	s.pending.Add(1)
	return nil
}

func (s *Store) checkOpen() error {
	select {
	case <-s.closing:
		return ErrClosed
	default:
		return nil
	}
}

type connector struct {
	store  *Store
	driver *sqlite.Driver
	dsn    string
}

func (c connector) Connect(context.Context) (driver.Conn, error) {
	raw, err := c.driver.Open(c.dsn)
	if err != nil {
		return nil, err
	}
	native, ok := raw.(sqliteConnection)
	if !ok {
		raw.Close()
		return nil, errors.New("store: the SQLite connection is missing required driver methods")
	}
	state := &connection{observed: &c.store.observed, store: c.store}
	if err := native.RegisterAuthorizer(state.authorize); err != nil {
		native.Close()
		return nil, err
	}
	conn := &pooledConnection{sqliteConnection: native, store: c.store, state: state}
	native.RegisterRollbackHook(func() {
		if tx := conn.transaction.Load(); tx != nil {
			tx.rolledBack.Store(true)
		}
	})
	c.store.connections.Store(conn, state)
	return conn, nil
}

func (c connector) Driver() driver.Driver {
	return c.driver
}

type sqliteConnection interface {
	driver.Conn
	driver.ConnBeginTx
	driver.ConnPrepareContext
	driver.ExecerContext
	driver.Pinger
	driver.QueryerContext
	driver.SessionResetter
	driver.Validator
	sqlite.AuthorizerRegisterer
	RegisterRollbackHook(sqlite.RollbackHookFn)
}

type pooledConnection struct {
	sqliteConnection
	store       *Store
	state       *connection
	transaction atomic.Pointer[transactionState]
}

type transactionState struct {
	connection *pooledConnection
	rolledBack atomic.Bool
}

func (t *transactionState) detach() {
	t.connection.transaction.Store(nil)
}

func (c *pooledConnection) callerRolledBack() bool {
	tx := c.transaction.Load()
	return tx != nil && tx.rolledBack.Load() && !c.state.control.Load()
}

func (c *pooledConnection) ExecContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	if c.callerRolledBack() {
		return nil, errRolledBack
	}
	return c.sqliteConnection.ExecContext(ctx, query, args)
}

func (c *pooledConnection) QueryContext(ctx context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if c.callerRolledBack() {
		return nil, errRolledBack
	}
	return c.sqliteConnection.QueryContext(ctx, query, args)
}

func (c *pooledConnection) Close() error {
	defer c.store.connections.Delete(c)
	return c.sqliteConnection.Close()
}

var readDriver = func() *sqlite.Driver {
	d := newDriver(true)
	d.MustRegisterCollationUtf8("lantern_name", func(a, b string) int {
		return nameorder.CompareNames(nodeText(a), nodeText(b))
	})
	return d
}()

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
		if !readOnly {
			_, err := conn.ExecContext(context.Background(), scanStageTable, nil)
			return err
		}
		return nil
	})
	return d
}

func (s *Store) control(ctx context.Context, conn *sql.Conn, statement string) error {
	return s.controlled(conn, func(dc any) error {
		execer, ok := dc.(driver.ExecerContext)
		if !ok {
			return errors.New("store: the driver connection cannot execute statements")
		}
		_, err := execer.ExecContext(ctx, statement, nil)
		return err
	})
}

func (s *Store) controlRows(ctx context.Context, conn *sql.Conn, statement string) ([][]driver.Value, error) {
	var result [][]driver.Value
	err := s.controlled(conn, func(dc any) error {
		queryer, ok := dc.(driver.QueryerContext)
		if !ok {
			return errors.New("store: the driver connection cannot run queries")
		}
		rows, err := queryer.QueryContext(ctx, statement, nil)
		if err != nil {
			return err
		}
		defer rows.Close()
		for {
			values := make([]driver.Value, len(rows.Columns()))
			if err := rows.Next(values); errors.Is(err, io.EOF) {
				return nil
			} else if err != nil {
				return err
			}
			result = append(result, values)
		}
	})
	return result, err
}

func (s *Store) controlled(conn *sql.Conn, run func(driverConn any) error) error {
	return conn.Raw(func(dc any) error {
		value, ok := s.connections.Load(dc)
		if !ok {
			return errors.New("store: an unregistered connection reached the control path")
		}
		state := value.(*connection)
		state.control.Store(true)
		defer state.control.Store(false)
		return run(dc)
	})
}

func (s *Store) discard(conn *sql.Conn) {
	_ = conn.Raw(func(any) error { return driver.ErrBadConn })
}

type Querier interface {
	QueryRow(ctx context.Context, query string, args ...any) Row
	Query(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

type Row struct {
	row  *sql.Row
	rows *sql.Rows
	err  error
}

func (r Row) Scan(dest ...any) error {
	switch {
	case r.err != nil:
		return r.err
	case r.row != nil:
		return r.row.Scan(dest...)
	}
	defer r.rows.Close()
	if !r.rows.Next() {
		if err := r.rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	if err := r.rows.Scan(dest...); err != nil {
		return err
	}
	return r.rows.Close()
}

func (s *Store) QueryRow(ctx context.Context, query string, args ...any) Row {
	if err := s.checkOpen(); err != nil {
		return Row{err: err}
	}
	if err := checkStatement(query); err != nil {
		return Row{err: err}
	}
	return Row{row: s.read.QueryRowContext(ctx, query, bindable(args)...)}
}

func (s *Store) Query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := s.checkOpen(); err != nil {
		return nil, err
	}
	if err := checkStatement(query); err != nil {
		return nil, err
	}
	return s.read.QueryContext(ctx, query, bindable(args)...)
}

type ReadTx struct {
	store   *Store
	conn    *sql.Conn
	cursors []*sql.Rows
}

func (t *ReadTx) QueryRow(ctx context.Context, query string, args ...any) Row {
	rows, err := t.Query(ctx, query, args...)
	return Row{rows: rows, err: err}
}

func (t *ReadTx) Query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	if err := checkStatement(query); err != nil {
		return nil, err
	}
	rows, err := t.conn.QueryContext(ctx, query, bindable(args)...)
	if err == nil {
		t.cursors = append(t.cursors, rows)
	}
	return rows, err
}

func (t *ReadTx) closeCursors() {
	for _, rows := range t.cursors {
		_ = rows.Close()
	}
	t.cursors = nil
}

type Tx struct {
	ReadTx
	committed []func()
}

func (t *Tx) AfterCommit(work func()) {
	if work != nil {
		t.committed = append(t.committed, work)
	}
}

func (t *Tx) Exec(ctx context.Context, query string, args ...any) (sql.Result, error) {
	if err := checkStatement(query); err != nil {
		return nil, err
	}
	return t.conn.ExecContext(ctx, query, bindable(args)...)
}

func (s *Store) Read(ctx context.Context, work func(*ReadTx) error) error {
	if err := s.admit(); err != nil {
		return err
	}
	defer s.pending.Done()
	conn, err := s.read.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	state, err := s.begin(ctx, conn, "BEGIN DEFERRED")
	if err != nil {
		return err
	}
	defer state.detach()
	tx := &ReadTx{store: s, conn: conn}
	defer func() {
		tx.closeCursors()
		s.end(conn)
	}()
	if err := s.checkOpen(); err != nil {
		return err
	}
	err = work(tx)
	tx.closeCursors()
	if err == nil && state.rolledBack.Load() {
		return errRolledBack
	}
	return err
}

func (s *Store) Write(ctx context.Context, work func(*Tx) error) error {
	return s.writeAs(ctx, Durable, work)
}

func (s *Store) WriteEphemeral(ctx context.Context, work func(*Tx) error) error {
	return s.writeAs(ctx, Ephemeral, work)
}

func (s *Store) writeAs(ctx context.Context, class Durability, work func(*Tx) error) error {
	if err := s.admit(); err != nil {
		return err
	}
	defer s.pending.Done()
	if err := s.acquire(ctx); err != nil {
		return err
	}
	defer s.release()
	if err := s.letOthersIn(ctx); err != nil {
		return err
	}
	conn, err := s.write.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	s.class.Store(int32(class))
	defer s.class.Store(int32(Durable))
	if class == Ephemeral {
		defer s.restoreSynchronous(conn)
		if err := s.control(ctx, conn, "PRAGMA synchronous = NORMAL"); err != nil {
			return err
		}
	}
	state, err := s.begin(ctx, conn, "BEGIN IMMEDIATE")
	if err != nil {
		if IsBusy(err) {
			return errors.Join(ErrLocked, err)
		}
		return err
	}
	defer state.detach()
	began := time.Now()
	defer func() { s.budget.record(began, time.Now(), s.waiting.Load() > 0) }()
	tx := &Tx{ReadTx: ReadTx{store: s, conn: conn}}
	open := true
	defer func() {
		tx.closeCursors()
		if open {
			s.end(conn)
		}
	}()
	if err := s.checkOpen(); err != nil {
		return err
	}
	if err := work(tx); err != nil {
		return err
	}
	tx.closeCursors()
	if state.rolledBack.Load() {
		return errRolledBack
	}
	if err := s.checkOpen(); err != nil {
		return err
	}
	if err := s.control(context.Background(), conn, "COMMIT"); err != nil {
		return err
	}
	open = false
	for _, work := range tx.committed {
		work()
	}
	return nil
}

func (s *Store) begin(ctx context.Context, conn *sql.Conn, statement string) (*transactionState, error) {
	var state *transactionState
	err := s.controlled(conn, func(dc any) error {
		pooled := dc.(*pooledConnection)
		if _, err := pooled.ExecContext(ctx, statement, nil); err != nil {
			return err
		}
		state = &transactionState{connection: pooled}
		pooled.transaction.Store(state)
		return nil
	})
	if err != nil {
		s.end(conn)
	}
	return state, err
}

func (s *Store) end(conn *sql.Conn) {
	err := s.control(context.Background(), conn, "ROLLBACK")
	if err != nil && !transactionStateError(err, "cannot rollback - no transaction is active (1)") {
		s.discard(conn)
	}
}

func transactionStateError(err error, message string) bool {
	var sqliteErr *sqlite.Error
	return errors.As(err, &sqliteErr) && sqliteErr.Code() == 1 && strings.HasSuffix(sqliteErr.Error(), message)
}

func (s *Store) acquire(ctx context.Context) error {
	select {
	case s.slot <- struct{}{}:
		return s.acquired()
	default:
	}
	if s.waiting.Add(1) > int64(s.limits.WriteQueue) {
		s.waiting.Add(-1)
		return ErrOverloaded
	}
	defer s.waiting.Add(-1)
	timer := time.NewTimer(s.limits.WriteWait)
	defer timer.Stop()
	select {
	case s.slot <- struct{}{}:
		return s.acquired()
	case <-s.closing:
		return ErrClosed
	case <-timer.C:
		return ErrOverloaded
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Store) acquired() error {
	if err := s.checkOpen(); err != nil {
		s.release()
		return err
	}
	return nil
}

func (s *Store) release() {
	<-s.slot
}

func (s *Store) letOthersIn(ctx context.Context) error {
	for {
		wait := s.budget.delay(time.Now())
		if wait <= 0 {
			return nil
		}
		timer := time.NewTimer(wait)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-s.closing:
			timer.Stop()
			return ErrClosed
		}
	}
}

func (s *Store) ExecEphemeralWithoutWaiting(ctx context.Context, query string, args ...any) error {
	if err := s.admit(); err != nil {
		return err
	}
	defer s.pending.Done()
	if err := checkStatement(query); err != nil {
		return err
	}
	select {
	case s.slot <- struct{}{}:
	default:
		return ErrBusy
	}
	defer s.release()
	if s.budget.delay(time.Now()) > 0 {
		return ErrBusy
	}
	conn, err := s.write.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	s.class.Store(int32(Ephemeral))
	defer s.class.Store(int32(Durable))
	defer s.restoreSynchronous(conn)
	defer s.restoreBusyTimeout(conn)
	if err := s.control(ctx, conn, "PRAGMA busy_timeout = 0"); err != nil {
		return err
	}
	if err := s.control(ctx, conn, "PRAGMA synchronous = NORMAL"); err != nil {
		return err
	}
	began := time.Now()
	_, err = conn.ExecContext(ctx, query, bindable(args)...)
	if IsBusy(err) {
		return errors.Join(ErrBusy, err)
	}
	if err == nil {
		s.budget.record(began, time.Now(), s.waiting.Load() > 0)
	}
	return err
}

func (s *Store) restoreSynchronous(conn *sql.Conn) {
	background := context.Background()
	if s.control(background, conn, "PRAGMA synchronous = FULL") == nil {
		rows, err := s.controlRows(background, conn, "PRAGMA synchronous")
		if err == nil && len(rows) == 1 && rows[0][0] == int64(synchronousFull) {
			return
		}
	}
	s.discard(conn)
}

func (s *Store) restoreBusyTimeout(conn *sql.Conn) {
	background := context.Background()
	if s.control(background, conn, fmt.Sprintf("PRAGMA busy_timeout = %d", BusyTimeoutMillis)) == nil {
		rows, err := s.controlRows(background, conn, "PRAGMA busy_timeout")
		if err == nil && len(rows) == 1 && rows[0][0] == int64(BusyTimeoutMillis) {
			return
		}
	}
	s.discard(conn)
}

func IsBusy(err error) bool {
	var sqliteErr *sqlite.Error
	if !errors.As(err, &sqliteErr) {
		return false
	}
	primary := sqliteErr.Code() & 0xff
	return primary == 5 || primary == 6
}

func (s *Store) inspect(ctx context.Context, statement string) ([][]driver.Value, error) {
	if err := s.admit(); err != nil {
		return nil, err
	}
	defer s.pending.Done()
	conn, err := s.read.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	return s.controlRows(ctx, conn, statement)
}
