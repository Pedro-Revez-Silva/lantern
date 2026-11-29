package routes

import (
	"context"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const libraryJobSuccess = "Library refreshed without deleting source media."
const libraryJobCancelled = "Background work was cancelled or its lease expired."

type libraryJobOutcome struct {
	state, message string
	delay          time.Duration
}

type libraryJob struct {
	id, owner, revision string
}

func (job libraryJob) check(q recordingQueries, now int64) (time.Duration, error) {
	row, err := firstRow(q, `SELECT id FROM background_jobs WHERE id=? AND owner=? AND kind='library' AND target='default'
		AND title_id IS NULL AND state='running' AND lease_until>? AND signature=?`, job.id, job.owner, now, job.revision)
	if err != nil {
		return 0, err
	}
	if row == nil {
		return 0, api.Fail(499, libraryJobCancelled)
	}
	setting, err := firstRow(q, "SELECT value FROM settings WHERE key='automation'")
	if err != nil {
		return 0, err
	}
	raw, err := jsjson.Parse(scanText(setting, "value"))
	config, ok := raw.(*jsjson.Object)
	if err != nil || !ok || numberingValue(config, "library") != true || numberingValue(config, "revision") != job.revision {
		return 0, api.Fail(499, "Automation configuration changed.")
	}
	actor := numberingValue(config, "actorId")
	profile, err := firstRow(q, `SELECT a.id account_id,a.is_admin,a.disabled OR p.disabled disabled,p.is_manager
		FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`, actor)
	if err != nil {
		return 0, err
	}
	if profile == nil {
		return 0, api.Fail(403, "The administrator who enabled automation is no longer available.")
	}
	if profile["disabled"].Truthy() || !profile["is_manager"].Truthy() || !profile["is_admin"].Truthy() {
		return 0, api.Fail(403, api.MessageOwnerOnly)
	}
	if scanText(profile, "account_id") == api.DemoHousehold {
		return 0, api.Fail(403, api.MessageDemoAdmin)
	}
	delay := 60 * time.Minute
	if minutes, found := config.Get("libraryMinutes"); found {
		delay = time.Duration(api.Number(minutes) * float64(time.Minute))
	}
	return delay, nil
}

func (job libraryJob) run(ctx context.Context, kernel *api.Kernel, scanner *libraryScanner) (libraryJobOutcome, error) {
	read := func(work func(*api.Background) error) error { return kernel.BackgroundRead(ctx, work) }
	var delay time.Duration
	check := func(q recordingQueries, now int64) error {
		var err error
		delay, err = job.check(q, now)
		return err
	}
	if err := read(func(b *api.Background) error { return check(b, b.Now()) }); err != nil {
		return libraryJobOutcome{}, err
	}
	access := scanAccess{
		ctx: ctx, kernel: kernel,
		read: func(work func(recordingQueries) error) error {
			return read(func(b *api.Background) error {
				if err := check(b, b.Now()); err != nil {
					return err
				}
				return work(b)
			})
		},
		write: func(work func(scanWriter) error) error {
			return kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				if err := check(b, b.Now()); err != nil {
					return err
				}
				return work(b)
			})
		},
		finish: func(work func(scanWriter) error) error {
			return kernel.BackgroundWrite(kernel.Context(), func(b *api.Background) error { return work(b) })
		},
		claim: func(ctx context.Context, scopes []api.ClaimResource) (*api.Claim, error) {
			return kernel.AcquireIOClaim(ctx, "scan", scopes)
		},
	}
	if _, err := scanner.run(access, ""); err != nil {
		return libraryJobOutcome{}, err
	}
	if err := read(func(b *api.Background) error { return check(b, b.Now()) }); err != nil {
		return libraryJobOutcome{}, err
	}
	return libraryJobOutcome{"waiting", libraryJobSuccess, delay}, nil
}
