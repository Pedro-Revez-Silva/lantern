package routes

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const (
	libraryRetentionChunk         = 64
	libraryRetentionPassRows      = 512
	libraryRetentionProposalItems = 64
	libraryRetentionBatch         = 8
)

var libraryRetentionLeaseLost = errors.New("Library retention lost its worker lease. Nothing further is applied.")
var libraryRetentionSuperseded = errors.New("library retention policy was superseded")

type libraryRetentionCursorState struct {
	revision int64
	library  int
	after    string
}

type libraryRetentionPass struct {
	id, owner                   string
	cursor                      libraryRetentionCursorState
	proposals                   map[string]string
	examined, proposed, refused int
	outcome                     string
}

func (s *Services) LibraryRetentionTimer(k *api.Kernel, logger *slog.Logger) backgroundjobs.Timer {
	c := &s.libraryCleanup
	return backgroundjobs.Timer{Run: func(ctx context.Context) {
		timer := time.NewTimer(time.Minute)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-c.retentionWake:
				timer.Reset(time.Second)
				continue
			case <-timer.C:
			}
			delay, err := c.checkLibraryRetentionDue(ctx, k, logger)
			if err != nil && ctx.Err() == nil {
				logger.Error("Lantern library retention check failed", "error_type", fmt.Sprintf("%T", err))
			}
			timer.Reset(delay)
		}
	}}
}

func (c *libraryCleanup) checkLibraryRetentionDue(ctx context.Context, k *api.Kernel, logger *slog.Logger) (time.Duration, error) {
	var due bool
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		policy, err := libraryRetentionRow(b)
		if err != nil {
			return err
		}
		w, err := libraryRetentionWorker(b)
		if err != nil {
			return err
		}
		due = policyState(policy) == "active" && retentionNumber(w, "next_pass_at") <= b.Now()
		return nil
	})
	if err != nil {
		return time.Hour, err
	}
	if due {
		if _, err := c.runLibraryRetentionPass(ctx, k, logger); err != nil {
			return time.Hour, err
		}
	}
	delay := time.Hour
	err = k.BackgroundRead(ctx, func(b *api.Background) error {
		w, err := libraryRetentionWorker(b)
		if err != nil {
			return err
		}
		ms := retentionNumber(w, "next_pass_at") - b.Now()
		delay = time.Duration(min(time.Hour.Milliseconds(), max(1000, ms))) * time.Millisecond
		return nil
	})
	return delay, err
}

func (c *libraryCleanup) runLibraryRetentionPass(ctx context.Context, k *api.Kernel, logger *slog.Logger) (libraryRetentionPass, error) {
	pass := libraryRetentionPass{outcome: "off"}
	if err := c.pauseLibraryRetention(ctx, k); err != nil {
		return pass, err
	}
	defer func() { _ = c.pauseLibraryRetention(ctx, k) }()
	if err := c.settleLibraryRetentionAttempts(ctx, k); err != nil {
		return pass, err
	}
	if err := c.refreshPolicy(ctx, k); err != nil {
		return pass, err
	}
	var policy media.Row
	var libraries []string
	resolved := c.media.Resolve()
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		policy, err = libraryRetentionRow(b)
		if err != nil {
			return err
		}
		pass.outcome = policyState(policy)
		if pass.outcome != "active" {
			return nil
		}
		libraries, err = libraryRetentionList(policy, "libraries")
		if err != nil {
			return err
		}
		missing, err := c.retentionPrerequisites(b, libraries, &resolved)
		if len(missing) > 0 {
			pass.outcome = "waiting"
		}
		return err
	})
	if err != nil {
		return pass, err
	}
	if pass.outcome == "waiting" {
		recordLibraryRetentionPass(ctx, k, pass, false, time.Hour)
	}
	if pass.outcome != "active" {
		return pass, nil
	}

	pass.id, pass.owner, pass.proposals = newID(), newID(), map[string]string{}
	pass.cursor.revision = policyRevision(policy)
	owned, err := acquireLibraryRetentionLease(ctx, k, &pass)
	if err != nil {
		return pass, err
	}
	if !owned {
		pass.outcome = "busy"
		return pass, nil
	}
	defer func() {
		release, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
		_ = k.BackgroundWrite(release, func(b *api.Background) error {
			_, err := b.Exec("UPDATE library_retention_worker SET lease_owner=NULL,lease_until=0 WHERE id='library' AND lease_owner=?", pass.owner)
			return err
		})
	}()
	if err := c.scanLibraryRetention(ctx, k, &pass, policy, libraries); err != nil {
		return c.libraryRetentionPassFailed(ctx, k, logger, pass, err)
	}
	delay := 24 * time.Hour
	if pass.outcome == "more" {
		delay = 5 * time.Minute
	}
	if pass.outcome == "capped" {
		delay = time.Hour
	}
	recordLibraryRetentionPass(ctx, k, pass, true, delay)
	return pass, nil
}

func (c *libraryCleanup) libraryRetentionPassFailed(ctx context.Context, k *api.Kernel, logger *slog.Logger, pass libraryRetentionPass, failure error) (libraryRetentionPass, error) {
	if errors.Is(failure, libraryRetentionLeaseLost) {
		pass.outcome = "superseded"
		return pass, nil
	}
	if err := c.pauseLibraryRetention(ctx, k); err != nil {
		return pass, err
	}
	pass.outcome = "failed"
	if errors.Is(failure, libraryRetentionSuperseded) {
		pass.outcome = "superseded"
	}
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := libraryRetentionRow(b)
		if policyState(row) == "paused" {
			pass.outcome = "paused"
		}
		return err
	}); err != nil {
		return pass, err
	}
	recordLibraryRetentionPass(ctx, k, pass, false, time.Hour)
	if pass.outcome == "failed" {
		logger.Error("Lantern library retention pass failed", "error_type", fmt.Sprintf("%T", failure))
	}
	return pass, nil
}

func acquireLibraryRetentionLease(ctx context.Context, k *api.Kernel, pass *libraryRetentionPass) (bool, error) {
	var owned bool
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		w, err := libraryRetentionWorker(b)
		if err != nil {
			return err
		}
		if scanText(w, "lease_owner") != "" && retentionNumber(w, "lease_until") > b.Now() {
			return nil
		}
		if retentionNumber(w, "policy_revision") == pass.cursor.revision {
			pass.cursor.library = int(retentionNumber(w, "cursor_library"))
			pass.cursor.after = scanText(w, "cursor_after")
		}
		_, err = b.Exec("UPDATE library_retention_worker SET lease_owner=?,lease_until=? WHERE id='library'", pass.owner, b.Now()+retentionLeaseMs)
		owned = err == nil
		return err
	})
	return owned, err
}

func checkLibraryRetentionLease(b *api.Background, owner string) error {
	w, err := libraryRetentionWorker(b)
	if err != nil {
		return err
	}
	if scanText(w, "lease_owner") != owner || retentionNumber(w, "lease_until") <= b.Now() {
		return libraryRetentionLeaseLost
	}
	return nil
}

func (c *libraryCleanup) renewLibraryRetentionLease(ctx context.Context, k *api.Kernel, pass *libraryRetentionPass) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := checkLibraryRetentionLease(b, pass.owner); err != nil {
			return err
		}
		row, err := libraryRetentionRow(b)
		if err != nil {
			return err
		}
		if policyState(row) != "active" || policyRevision(row) != pass.cursor.revision {
			return libraryRetentionSuperseded
		}
		if _, err := c.activeRetention(b, pass.cursor.revision); err != nil {
			return err
		}
		_, err = b.Exec("UPDATE library_retention_worker SET lease_until=? WHERE id='library' AND lease_owner=?", b.Now()+retentionLeaseMs, pass.owner)
		return err
	})
}

func saveLibraryRetentionCursor(ctx context.Context, k *api.Kernel, pass *libraryRetentionPass) error {
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := checkLibraryRetentionLease(b, pass.owner); err != nil {
			return err
		}
		_, err := b.Exec("UPDATE library_retention_worker SET policy_revision=?,cursor_library=?,cursor_after=? WHERE id='library'", pass.cursor.revision, pass.cursor.library, pass.cursor.after)
		return err
	})
}

func recordLibraryRetentionPass(ctx context.Context, k *api.Kernel, pass libraryRetentionPass, save bool, delay time.Duration) {
	_ = k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := libraryRetentionWorker(b)
		if err != nil {
			return err
		}
		owner := scanText(row, "lease_owner")
		live := retentionNumber(row, "lease_until") > b.Now()
		if pass.owner != "" && (owner != pass.owner || !live) || pass.owner == "" && owner != "" && live {
			return nil
		}
		if _, err := b.Exec(`UPDATE library_retention_worker SET last_pass_at=?,last_outcome=?,last_examined=?,last_proposed=?,
			last_refused=?,next_pass_at=? WHERE id='library'`, b.Now(), pass.outcome, pass.examined, pass.proposed, pass.refused, b.Now()+delay.Milliseconds()); err != nil || !save {
			return err
		}
		_, err = b.Exec("UPDATE library_retention_worker SET policy_revision=?,cursor_library=?,cursor_after=? WHERE id='library'", pass.cursor.revision, pass.cursor.library, pass.cursor.after)
		return err
	})
}

func (c *libraryCleanup) scanLibraryRetention(ctx context.Context, k *api.Kernel, pass *libraryRetentionPass, policy media.Row, libraries []string) error {
	pass.outcome = "more"
	for pass.examined < libraryRetentionPassRows && pass.proposed < libraryRetentionProposalItems {
		if err := c.renewLibraryRetentionLease(ctx, k, pass); err != nil {
			return err
		}
		if pass.cursor.library >= len(libraries) {
			pass.outcome = "complete"
			pass.cursor.library, pass.cursor.after = 0, ""
			return nil
		}
		rows, eligible, err := c.inspectLibraryRetentionChunk(ctx, k, pass, policy, libraries[pass.cursor.library])
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			pass.cursor.library++
			pass.cursor.after = ""
			if err := saveLibraryRetentionCursor(ctx, k, pass); err != nil {
				return err
			}
			continue
		}
		stop, err := c.publishLibraryRetentionChunk(ctx, k, pass, eligible)
		if err != nil {
			return err
		}
		if stop != "" {
			i := slices.Index(rows, stop)
			if i > 0 {
				pass.cursor.after = rows[i-1]
			}
		} else {
			pass.cursor.after = rows[len(rows)-1]
		}
		if err := saveLibraryRetentionCursor(ctx, k, pass); err != nil {
			return err
		}
		if stop != "" {
			break
		}
	}
	return nil
}

func (c *libraryCleanup) inspectLibraryRetentionChunk(ctx context.Context, k *api.Kernel, pass *libraryRetentionPass, policy media.Row, library string) ([]string, []libraryRetentionSnapshot, error) {
	ids := []string{}
	var found []libraryRetentionInspection
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		rows, err := consolidationRows(b, "SELECT * FROM files WHERE library_id=? AND source='library' AND id>? ORDER BY id LIMIT ?", library, pass.cursor.after,
			min(libraryRetentionChunk, libraryRetentionPassRows-pass.examined))
		if err != nil {
			return err
		}
		s := &b.As(api.Profile{}).Scope
		for _, row := range rows {
			id := scanText(row.data, "id")
			ids = append(ids, id)
			pass.examined++
			result, err := c.inspectRetention(s, policy, row, b.Now(), libraryRetentionInspectOptions{claims: true, decisions: true})
			if err != nil {
				return err
			}
			if result.group.id == id && len(result.reasons) == 0 {
				found = append(found, result)
			}
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	var eligible []libraryRetentionSnapshot
	for _, item := range found {
		var reasons []string
		if err := k.BackgroundRead(ctx, func(b *api.Background) error {
			reasons = retentionPhysicalReasons(b, item.group)
			return nil
		}); err != nil {
			return nil, nil, err
		}
		if len(reasons) > 0 {
			pass.refused++
		} else {
			eligible = append(eligible, item.snapshot)
		}
	}
	return ids, eligible, nil
}

func (c *libraryCleanup) publishLibraryRetentionChunk(ctx context.Context, k *api.Kernel, pass *libraryRetentionPass, eligible []libraryRetentionSnapshot) (string, error) {
	for len(eligible) > 0 {
		n := min(libraryRetentionBatch, libraryRetentionProposalItems-pass.proposed, len(eligible))
		if n == 0 {
			return eligible[0].GroupID, nil
		}
		stopped, err := c.proposeLibraryRetention(ctx, k, pass, eligible[:n])
		if err != nil {
			return "", err
		}
		if stopped != "" {
			pass.outcome = "capped"
			return stopped, nil
		}
		eligible = eligible[n:]
	}
	return "", nil
}

func (c *libraryCleanup) proposeLibraryRetention(ctx context.Context, k *api.Kernel, pass *libraryRetentionPass, snapshots []libraryRetentionSnapshot) (string, error) {
	var stop string
	added, refused := 0, 0
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := checkLibraryRetentionLease(b, pass.owner); err != nil {
			return err
		}
		w := b.As(api.Profile{})
		policy, err := c.activeRetention(w, pass.cursor.revision)
		if err != nil {
			return err
		}
		counts, err := libraryRetentionPendingCounts(w, pass.cursor.revision)
		if err != nil {
			return err
		}
		room := libraryRetentionPending - int(retentionNumber(counts, "items"))
		for _, snap := range snapshots {
			if room <= 0 {
				stop = snap.GroupID
				break
			}
			file, err := libraryRetentionFile(w, snap.GroupID)
			if err != nil {
				return err
			}
			if file.data == nil {
				refused++
				continue
			}
			found, err := c.inspectRetention(&w.Scope, policy, file, w.Now(), libraryRetentionInspectOptions{claims: true, decisions: true})
			if err != nil {
				return err
			}
			if len(found.reasons) > 0 || !equalLibraryRetentionSnapshot(found.snapshot, snap) {
				refused++
				continue
			}
			if err := appendLibraryRetentionProposal(w, pass, snap); err != nil {
				return err
			}
			room--
			added++
		}
		return checkLibraryRetentionLease(b, pass.owner)
	})
	if err == nil {
		pass.proposed += added
		pass.refused += refused
	}
	return stop, err
}

func appendLibraryRetentionProposal(w *api.Writing, pass *libraryRetentionPass, snap libraryRetentionSnapshot) error {
	id := pass.proposals[snap.LibraryID]
	row, err := firstRow(w, "SELECT * FROM library_retention_proposals WHERE id=?", id)
	if err != nil {
		return err
	}
	at, revision := w.Now(), pass.cursor.revision
	ordinal := retentionNumber(row, "items")
	if ordinal >= libraryRetentionProposalItems || scanText(row, "state") != "pending" {
		id, ordinal = newID(), 0
		if _, err := w.Exec("INSERT INTO library_retention_proposals VALUES (?,?,?,?,?,'pending',0,?)", id, revision, snap.LibraryID, pass.id, at, at); err != nil {
			return err
		}
		pass.proposals[snap.LibraryID] = id
	}
	files, err := jsjson.Marshal(snap.FileIDs)
	if err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO library_retention_proposal_items VALUES (?,?,?,?,?,'pending',NULL,?)", id, ordinal, snap.GroupID, string(files), snap.Evidence, at); err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE library_retention_proposals SET items=items+1,updated_at=? WHERE id=?", at, id); err != nil {
		return err
	}
	if err := writeLibraryRetentionDecision(w, revision, snap.FileIDs, "proposed", id); err != nil {
		return err
	}
	return writeLibraryRetentionAudit(w, "proposed", revision, nil, id, snap.GroupID, nil, nil)
}
