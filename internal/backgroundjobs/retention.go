package backgroundjobs

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"lantern/internal/api"
	"lantern/internal/store"
)

const (
	retentionBatch   = 500
	retentionInitial = time.Minute
	retentionNormal  = time.Hour
	retentionBacklog = time.Minute
)

func RetentionTimer(k *api.Kernel, logger *slog.Logger) Timer {
	wake := make(chan struct{}, 1)
	return Timer{
		Wake: func() {
			select {
			case wake <- struct{}{}:
			default:
			}
		},
		Run: func(ctx context.Context) {
			timer := time.NewTimer(retentionInitial)
			defer timer.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-wake:
				case <-timer.C:
				}
				more, err := retentionPass(ctx, k)
				if err != nil && ctx.Err() == nil {
					logger.Error("Lantern job event retention pass failed", "error_type", fmt.Sprintf("%T", err))
				}
				delay := retentionNormal
				if more {
					delay = retentionBacklog
				}
				timer.Reset(delay)
			}
		},
	}
}

func retentionPass(ctx context.Context, k *api.Kernel) (bool, error) {
	more := false
	err := k.BackgroundWrite(ctx, func(b *api.Background) error {
		var days, keep store.Value
		var actorID, accountID *string
		err := b.QueryRow(`SELECT retention_days,keep_per_job,actor_id,actor_account_id
			FROM job_event_retention WHERE id=1 AND enabled=1 AND state='on'`).Scan(&days, &keep, &actorID, &accountID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		now := b.Now()
		var live bool
		err = b.QueryRow(`SELECT EXISTS(SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND a.id=?
			AND p.disabled=0 AND a.disabled=0 AND p.is_manager=1 AND a.is_admin=1 AND a.id<>'demo-household')`, actorID, accountID).Scan(&live)
		if err != nil {
			return err
		}
		if !live {
			_, err := b.Exec(`UPDATE job_event_retention SET enabled=0,state='paused',revision=revision+1,
				message='Paused because the administrator who confirmed it can no longer manage this server. Nothing was removed. Review and confirm again to resume.',
				last_pass_at=?,last_pass_deleted=0,last_pass_outcome='paused',last_pass_cutoff=NULL,updated_at=? WHERE id=1`, now, now)
			if err != nil {
				return err
			}
			_, err = b.Exec("DELETE FROM job_event_retention_previews WHERE confirmed_at IS NULL")
			return err
		}
		cutoff := api.RetentionCutoff(now, api.Number(days.JS()))
		result, err := b.Exec(`DELETE FROM background_events WHERE rowid IN (
			SELECT rid FROM (
				SELECT e.rowid rid,e.at,
					ROW_NUMBER() OVER (PARTITION BY e.job_id ORDER BY e.at DESC,e.id DESC) rn_id,
					ROW_NUMBER() OVER (PARTITION BY e.job_id ORDER BY e.at DESC,e.rowid DESC) rn_row
				FROM background_events e JOIN background_jobs j ON j.id=e.job_id
				WHERE j.state IN ('completed','failed','cancelled') AND j.lease_until<=?1
					AND EXISTS (SELECT 1 FROM background_events o WHERE o.job_id=j.id AND o.at<?2)
					AND (SELECT COUNT(*) FROM background_events c WHERE c.job_id=j.id)>?3
			) WHERE at<?2 AND rn_id>?3 AND rn_row>?3 ORDER BY at,rid LIMIT ?4)`, now, cutoff, keep.JS(), retentionBatch)
		if err != nil {
			return err
		}
		deleted, err := result.RowsAffected()
		if err != nil {
			return err
		}
		outcome := "complete"
		more = deleted >= retentionBatch
		if more {
			outcome = "more"
		}
		_, err = b.Exec(`UPDATE job_event_retention
			SET last_pass_at=?,last_pass_deleted=?,last_pass_outcome=?,last_pass_cutoff=?,total_deleted=total_deleted+? WHERE id=1`,
			now, deleted, outcome, cutoff, deleted)
		return err
	})
	return more, err
}
