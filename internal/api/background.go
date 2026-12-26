package api

import (
	"context"
	"database/sql"
	"errors"

	"lantern/internal/store"
)

type Background struct {
	kernel *Kernel
	ctx    context.Context
	q      store.Querier
	tx     *store.Tx
}

func (k *Kernel) Now() int64 {
	return k.now()
}

func (k *Kernel) BackgroundWrite(ctx context.Context, work func(*Background) error) error {
	return k.store.Write(ctx, func(tx *store.Tx) error {
		return work(&Background{kernel: k, ctx: ctx, q: tx, tx: tx})
	})
}

func (k *Kernel) ClearScanStage(scanID string) {
	k.store.ClearScanStage(scanID)
}

func (k *Kernel) BackgroundRead(ctx context.Context, work func(*Background) error) error {
	return k.store.Read(ctx, func(tx *store.ReadTx) error {
		return work(&Background{kernel: k, ctx: ctx, q: tx})
	})
}

func (b *Background) Now() int64 {
	return b.kernel.now()
}

func (b *Background) QueryRow(query string, args ...any) store.Row {
	return b.q.QueryRow(b.ctx, query, args...)
}

func (b *Background) Query(query string, args ...any) (*sql.Rows, error) {
	return b.q.Query(b.ctx, query, args...)
}

func (b *Background) Exec(query string, args ...any) (sql.Result, error) {
	if b.tx == nil {
		return nil, errReadOnly
	}
	return b.tx.Exec(b.ctx, query, args...)
}

func (b *Background) SelectionChanged(change SelectionChange) {
	b.kernel.selectionChanged(b.tx, change)
}

func (b *Background) LiveProfile(profileID string) (Profile, bool, error) {
	var row ProfileRow
	err := b.q.QueryRow(b.ctx, `SELECT `+ProfileColumns+` FROM profiles p JOIN accounts a ON a.id=p.account_id
    WHERE p.id=? AND p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household'`, profileID).Scan(row.Targets()...)
	if errors.Is(err, sql.ErrNoRows) {
		return Profile{}, false, nil
	}
	if err != nil {
		return Profile{}, false, err
	}
	return row.DTO(), true, nil
}

func (b *Background) As(profile Profile) *Writing {
	return &Writing{Scope: Scope{Profile: profile, ctx: b.ctx, q: b.q, kernel: b.kernel}, tx: b.tx}
}

func (s *Scope) LiveProfile(profileID string) (Profile, bool, error) {
	return (&Background{kernel: s.kernel, ctx: s.ctx, q: s.q}).LiveProfile(profileID)
}

func (s *Scope) As(profile Profile) *Scope {
	return &Scope{Device: s.Device, Profile: profile, ctx: s.ctx, q: s.q, kernel: s.kernel}
}

func (w *Writing) As(profile Profile) *Writing {
	return &Writing{Scope: *w.Scope.As(profile), tx: w.tx}
}
