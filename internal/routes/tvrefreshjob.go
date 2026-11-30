package routes

import (
	"context"
	"net/http"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

type tvJobResult struct {
	State   string
	Message string
	Delay   time.Duration
}

func (g *tvRefresh) refreshJob(ctx context.Context, k *api.Kernel, jobID, owner string) (tvJobResult, error) {
	var result tvJobResult
	var revision string
	check := func(b *api.Background, prepare bool) (api.Profile, error) {
		job, err := firstRow(b, `SELECT signature FROM background_jobs
			WHERE id=? AND kind='iptv' AND target='default' AND title_id IS NULL
			AND owner=? AND state='running' AND lease_until>?`, jobID, owner, b.Now())
		if err != nil {
			return api.Profile{}, err
		}
		if job == nil {
			return api.Profile{}, api.Fail(499, "Background work was cancelled or its lease expired.")
		}
		row, err := firstRow(b, "SELECT value FROM settings WHERE key='automation'")
		if err != nil {
			return api.Profile{}, err
		}
		configText, _ := row["value"].Text()
		config, err := jsjson.Parse(configText)
		if err != nil && row != nil {
			return api.Profile{}, api.ErrUnproven
		}
		fields, _ := config.(*jsjson.Object)
		if fields == nil {
			return api.Profile{}, api.Fail(499, "Automation configuration changed.")
		}
		active, found := fields.Get("iptv")
		current, _ := fields.Get("revision")
		currentRevision, _ := current.(string)
		if !found || !truthy(active) || !jsEqual(job["signature"], currentRevision) || !prepare && revision != currentRevision {
			return api.Profile{}, api.Fail(499, "Automation configuration changed.")
		}
		actor, _ := fields.Get("actorId")
		profile, found, err := b.LiveProfile(api.JSString(actor))
		if err != nil {
			return api.Profile{}, err
		}
		if !found {
			return api.Profile{}, api.Fail(http.StatusForbidden, "The administrator who enabled automation is no longer available.")
		}
		if err := b.As(profile).RequireAcquisitionAdministrator(); err != nil {
			return api.Profile{}, err
		}
		if prepare {
			revision = currentRevision
			result.Delay = 360 * time.Minute
			if interval, exists := fields.Get("iptvMinutes"); exists {
				result.Delay = time.Duration(api.Number(interval) * float64(time.Minute))
			}
		}
		return profile, nil
	}
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		_, err := check(b, true)
		return err
	}); err != nil {
		return result, err
	}
	if g.keys.tv.Playlist == "" {
		return result, api.Fail(http.StatusConflict, "Configure an IPTV playlist before scheduling refresh.")
	}
	if err := g.refresh(ctx, true, func(work func(*api.Writing) error) error {
		return k.BackgroundWrite(ctx, func(b *api.Background) error {
			profile, err := check(b, false)
			if err != nil {
				return err
			}
			return work(b.As(profile))
		})
	}); err != nil {
		return result, err
	}
	if err := k.BackgroundRead(ctx, func(b *api.Background) error {
		_, err := check(b, false)
		return err
	}); err != nil {
		return result, err
	}
	if warning := g.currentCatalog().warning; warning != nil {
		return result, api.Fail(http.StatusBadGateway, *warning)
	}
	g.wakeRecordingRules()
	result.State, result.Message = "waiting", "Channels and programme guide refreshed."
	return result, nil
}
