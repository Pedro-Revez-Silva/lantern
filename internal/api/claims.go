package api

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"regexp"
	"strconv"
	"sync"
	"time"

	"lantern/internal/store"
)

const (
	ClaimLeaseMs          = 30000
	ArchiveScopeID        = "archive:recordings"
	messageClaimConflict  = "This media has a conflicting operation or unresolved protection. Try again after it finishes."
	messageClaimLost      = "Media operation protection was lost. Nothing further may be committed."
	messageClaimScope     = "Invalid media operation protection scope."
	messageClaimDuplicate = "Duplicate media operation protection scope."
	messageStopping       = "The server is stopping."
	queueRetryFirst       = 20 * time.Millisecond
	queueRetryLongest     = time.Second
)

var (
	claimID     = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,200}$`)
	claimScopes = map[string]bool{"file": true, "library": true, "recording": true, "asset": true}
)

var ClaimTables = []store.Table{
	{Name: "media_claims", Columns: []string{"id", "owner", "kind", "lease_until", "created_at"}},
	{Name: "media_claim_resources", Columns: []string{"claim_id", "ordinal", "scope", "target_id", "library_id", "device", "inode"}},
}

type ClaimResource struct {
	Scope     string
	ID        string
	LibraryID string
	Device    string
	Inode     string
}

var physicalNumber = regexp.MustCompile(`^(0|[1-9][0-9]{0,19})$`)

func FileScope(fileID, libraryID string, device, inode uint64) ClaimResource {
	return ClaimResource{Scope: "file", ID: fileID, LibraryID: libraryID, Device: strconv.FormatUint(device, 10), Inode: strconv.FormatUint(inode, 10)}
}

func ArchiveScope() ClaimResource {
	return ClaimResource{Scope: "library", ID: ArchiveScopeID, LibraryID: ArchiveScopeID}
}

func RecordingScope(recording string) ClaimResource {
	return ClaimResource{Scope: "recording", ID: recording, LibraryID: ArchiveScopeID}
}

func AssetScope(asset string) ClaimResource {
	return ClaimResource{Scope: "asset", ID: asset, LibraryID: ArchiveScopeID}
}

type Claim struct {
	kernel   *Kernel
	id       string
	owner    string
	leaseMs  int64
	ctx      context.Context
	cancel   context.CancelFunc
	mu       sync.Mutex
	released bool
}

func randomHex() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

func nullable(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func claimConflict(ctx context.Context, q store.Querier, kind string, r ClaimResource) (bool, error) {
	var found any
	err := q.QueryRow(ctx, `SELECT 1 FROM media_claims c JOIN media_claim_resources r ON r.claim_id=c.id
     WHERE (?='lifecycle' OR c.kind='lifecycle') AND (
       (r.scope=? AND r.target_id=?)
       OR (? IS NOT NULL AND r.device=? AND r.inode=?)
       OR (? IS NOT NULL AND r.scope='library' AND r.target_id=?)
       OR (?='library' AND (r.library_id=? OR (
         ?=? AND r.library_id IS NULL AND r.scope IN ('recording','asset')
       )))
     ) LIMIT 1`, kind, r.Scope, r.ID, nullable(r.Device), nullable(r.Device), nullable(r.Inode), nullable(r.LibraryID), nullable(r.LibraryID), r.Scope, r.ID, r.ID, ArchiveScopeID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func IsClaimConflict(err error) bool {
	var failure *Error
	return errors.As(err, &failure) && failure.Status == 409 && failure.Message == messageClaimConflict
}

func checkedResources(resources []ClaimResource) error {
	if len(resources) < 1 || len(resources) > 64 {
		return Fail(500, messageClaimScope)
	}
	seen := map[ClaimResource]bool{}
	for _, r := range resources {
		physical := r.Device != "" || r.Inode != ""
		if !claimScopes[r.Scope] || !claimID.MatchString(r.ID) || (r.LibraryID != "" && !claimID.MatchString(r.LibraryID)) || (r.Scope == "library" && r.LibraryID != r.ID) ||
			(physical && (!physicalNumber.MatchString(r.Device) || !physicalNumber.MatchString(r.Inode))) {
			return Fail(500, messageClaimScope)
		}
		if seen[r] {
			return Fail(500, messageClaimDuplicate)
		}
		seen[r] = true
	}
	return nil
}

func (k *Kernel) AcquireClaim(ctx context.Context, kind string, resources []ClaimResource) (*Claim, error) {
	return k.acquireUnscopedClaim(ctx, kind, resources, true)
}

func (k *Kernel) AcquireIOClaim(ctx context.Context, kind string, resources []ClaimResource) (*Claim, error) {
	return k.acquireUnscopedClaim(ctx, kind, resources, false)
}

func (k *Kernel) acquireUnscopedClaim(ctx context.Context, kind string, resources []ClaimResource, releaseOnClose bool) (*Claim, error) {
	return k.acquireClaim(ctx, kind, resources, releaseOnClose, ClaimLeaseMs, nil, func(work func(*Writing) error) error {
		return k.store.WriteEphemeral(ctx, func(tx *store.Tx) error {
			return work(&Writing{Scope: Scope{ctx: ctx, q: tx, kernel: k}, tx: tx})
		})
	})
}

func (k *Kernel) AcquireBackgroundClaim(ctx context.Context, kind string, resources []ClaimResource, check func(*Background) error) (*Claim, error) {
	return k.acquireClaim(ctx, kind, resources, false, ClaimLeaseMs, nil, func(work func(*Writing) error) error {
		return k.store.WriteEphemeral(ctx, func(tx *store.Tx) error {
			background := &Background{kernel: k, ctx: ctx, q: tx, tx: tx}
			if err := check(background); err != nil {
				return err
			}
			return work(background.As(Profile{}))
		})
	})
}

func (r *Request) AcquireClaim(ctx context.Context, kind string, resources []ClaimResource, check func(*Scope) error) (*Claim, error) {
	return r.kernel.acquireClaim(ctx, kind, resources, false, ClaimLeaseMs, nil, func(work func(*Writing) error) error {
		return r.writeContext(ctx, r.kernel.store.WriteEphemeral, func(w *Writing) error {
			if err := check(&w.Scope); err != nil {
				return err
			}
			return work(w)
		})
	})
}

type ClaimReference struct {
	ID, Owner string
}

func (r *Request) AcquireRecordedClaim(ctx context.Context, kind string, resources []ClaimResource, check func(*Scope) error, record func(*Writing, ClaimReference) error) (*Claim, error) {
	return r.AcquireRecordedClaimFor(ctx, kind, resources, ClaimLeaseMs, check, record)
}

func (r *Request) AcquireRecordedClaimFor(ctx context.Context, kind string, resources []ClaimResource, leaseMs int64, check func(*Scope) error, record func(*Writing, ClaimReference) error) (*Claim, error) {
	return r.kernel.acquireClaim(ctx, kind, resources, false, leaseMs, record, func(work func(*Writing) error) error {
		return r.writeContext(ctx, r.kernel.store.Write, func(w *Writing) error {
			if err := check(&w.Scope); err != nil {
				return err
			}
			return work(w)
		})
	})
}

func (k *Kernel) acquireClaim(ctx context.Context, kind string, resources []ClaimResource, releaseOnClose bool, leaseMs int64, record func(*Writing, ClaimReference) error, write func(func(*Writing) error) error) (*Claim, error) {
	if err := checkedResources(resources); err != nil {
		return nil, err
	}
	if !k.startTask() {
		return nil, Fail(499, messageStopping)
	}
	defer k.pending.Done()
	c := &Claim{kernel: k, id: randomHex(), owner: randomHex(), leaseMs: leaseMs}
	err := write(func(w *Writing) error {
		for _, r := range resources {
			conflict, err := claimConflict(ctx, w.q, kind, r)
			if err != nil {
				return err
			}
			if conflict {
				return Fail(409, messageClaimConflict)
			}
		}
		now := k.now()
		if _, err := w.Exec("INSERT INTO media_claims VALUES (?,?,?,?,?)", c.id, c.owner, kind, now+c.leaseMs, now); err != nil {
			return err
		}
		for i, r := range resources {
			if _, err := w.Exec("INSERT INTO media_claim_resources VALUES (?,?,?,?,?,?,?)", c.id, i, r.Scope, r.ID, nullable(r.LibraryID), nullable(r.Device), nullable(r.Inode)); err != nil {
				return err
			}
		}
		if record != nil {
			return record(w, ClaimReference{c.id, c.owner})
		}
		return nil
	})
	if errors.Is(err, store.ErrOverloaded) || errors.Is(err, store.ErrLocked) {
		return nil, busy()
	}
	if err != nil {
		return nil, err
	}
	c.ctx, c.cancel = context.WithCancel(k.life)
	k.closing.Lock()
	k.claims[c] = releaseOnClose
	k.closing.Unlock()
	if !k.Go(func(context.Context) { c.renewLoop() }) {
		if record != nil {
			c.Abandon()
		} else {
			c.Release()
		}
		return nil, Fail(499, messageStopping)
	}
	return c, nil
}

func (c *Claim) Owns(id string) bool {
	return c.id == id
}

func (c *Claim) Lost() bool {
	return c.ctx.Err() != nil
}

func (c *Claim) Context() context.Context {
	return c.ctx
}

func (c *Claim) Done() <-chan struct{} {
	return c.ctx.Done()
}

func (c *Claim) live(ctx context.Context, q store.Querier) error {
	c.mu.Lock()
	released := c.released
	c.mu.Unlock()
	if released || c.ctx.Err() != nil {
		return Fail(409, messageClaimLost)
	}
	var found any
	err := q.QueryRow(ctx, "SELECT 1 FROM media_claims WHERE id=? AND owner=? AND lease_until>?", c.id, c.owner, c.kernel.now()).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(409, messageClaimLost)
	}
	return err
}

func (c *Claim) Check(s *Scope) error {
	return c.live(s.ctx, s.q)
}

func (c *Claim) CheckBackground(b *Background) error {
	return c.live(b.ctx, b.q)
}

func (c *Claim) Renew(ctx context.Context) error {
	err := c.renew(ctx)
	if errors.Is(err, store.ErrOverloaded) || errors.Is(err, store.ErrLocked) {
		return busy()
	}
	return err
}

func (c *Claim) renew(ctx context.Context) error {
	return c.kernel.store.WriteEphemeral(ctx, func(tx *store.Tx) error {
		return c.renewIn(ctx, tx)
	})
}

func (r *Request) RenewClaim(c *Claim, check func(*Scope) error) error {
	return r.WriteEphemeral(func(w *Writing) error {
		if err := check(&w.Scope); err != nil {
			return err
		}
		return c.renewIn(w.ctx, w.tx)
	})
}

func (c *Claim) renewIn(ctx context.Context, tx *store.Tx) error {
	if err := c.live(ctx, tx); err != nil {
		return err
	}
	now := c.kernel.now()
	result, err := tx.Exec(ctx, "UPDATE media_claims SET lease_until=? WHERE id=? AND owner=? AND lease_until>?", now+c.leaseMs, c.id, c.owner, now)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		return Fail(409, messageClaimLost)
	}
	return nil
}

func (c *Claim) renewPastTheLocalQueue() error {
	wait := queueRetryFirst
	for {
		err := c.renew(c.ctx)
		if !errors.Is(err, store.ErrOverloaded) {
			return err
		}
		timer := time.NewTimer(wait)
		select {
		case <-c.ctx.Done():
			timer.Stop()
			return c.ctx.Err()
		case <-timer.C:
		}
		wait = min(2*wait, queueRetryLongest)
	}
}

func (c *Claim) renewLoop() {
	ticker := time.NewTicker(time.Duration(c.leaseMs/3) * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-c.ctx.Done():
			return
		case <-ticker.C:
			if err := c.renewPastTheLocalQueue(); err != nil {
				c.cancel()
				return
			}
		}
	}
}

func (c *Claim) Abandon() {
	c.cancel()
	c.kernel.closing.Lock()
	delete(c.kernel.claims, c)
	c.kernel.closing.Unlock()
}

func (c *Claim) Release() bool {
	c.mu.Lock()
	if c.released {
		c.mu.Unlock()
		return true
	}
	c.mu.Unlock()
	c.cancel()
	k := c.kernel
	k.closing.Lock()
	if _, tracked := k.claims[c]; tracked {
		k.claims[c] = true
	}
	if k.closed {
		k.closing.Unlock()
		return false
	}
	k.pending.Add(1)
	k.closing.Unlock()
	defer k.pending.Done()
	err := c.remove(context.Background())
	if errors.Is(err, store.ErrOverloaded) {
		k.Go(c.releasePastTheLocalQueue)
		return false
	}
	return err == nil
}

func (c *Claim) remove(ctx context.Context) error {
	err := c.kernel.store.WriteEphemeral(ctx, func(tx *store.Tx) error {
		_, err := tx.Exec(ctx, "DELETE FROM media_claims WHERE id=? AND owner=?", c.id, c.owner)
		return err
	})
	if err == nil {
		c.mu.Lock()
		c.released = true
		c.mu.Unlock()
		c.kernel.closing.Lock()
		delete(c.kernel.claims, c)
		c.kernel.closing.Unlock()
	}
	return err
}

func (c *Claim) releasePastTheLocalQueue(ctx context.Context) {
	wait := queueRetryFirst
	for {
		if err := c.remove(ctx); !errors.Is(err, store.ErrOverloaded) {
			return
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		wait = min(2*wait, queueRetryLongest)
	}
}

func (s *Scope) ClaimConflict(kind string, resource ClaimResource) (bool, error) {
	return claimConflict(s.ctx, s.q, kind, resource)
}

func (c *Claim) ReleaseIn(w *Writing) error {
	if err := c.Check(&w.Scope); err != nil {
		return err
	}
	result, err := w.Exec("DELETE FROM media_claims WHERE id=? AND owner=?", c.id, c.owner)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return Fail(409, messageClaimLost)
	}
	return nil
}

func (k *Kernel) AcquireRecordedBackgroundClaim(ctx context.Context, kind string, resources []ClaimResource, scope func(*Background) (*Writing, error), record func(*Writing, ClaimReference) error) (*Claim, error) {
	return k.acquireClaim(ctx, kind, resources, false, ClaimLeaseMs, record, func(work func(*Writing) error) error {
		return k.BackgroundWrite(ctx, func(b *Background) error {
			writer, err := scope(b)
			if err != nil {
				return err
			}
			return work(writer)
		})
	})
}
