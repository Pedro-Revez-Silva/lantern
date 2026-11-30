package routes

import (
	"context"
	"database/sql"
	"errors"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

type MetadataJobApproval struct {
	ActorID  string
	Approved bool
	Seasons  []int64
}

type MetadataJobGuard func(*api.Background, string) (MetadataJobApproval, error)

func (h MetadataService) LoadAcquisitionMetadata(ctx context.Context, kernel *api.Kernel, id, owner string, guard MetadataJobGuard) (bool, error) {
	var titleID string
	var seasons []int64
	authority := func(b *api.Background, season *int64) (*api.Writing, string, error) {
		var target, data string
		err := b.QueryRow(`SELECT target,data FROM background_jobs WHERE id=? AND kind='acquire'
			AND state='running' AND owner=? AND lease_until>? AND title_id=target`, id, owner, b.Now()).Scan(&target, &data)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, "", api.Fail(499, "Background work was cancelled or its lease expired.")
		}
		if err != nil {
			return nil, "", err
		}
		if _, err := jsjson.Parse(data); err != nil {
			return nil, "", api.ErrUnproven
		}
		approved, err := guard(b, target)
		if err != nil {
			return nil, "", err
		}
		if !approved.Approved || (season != nil && approved.Seasons != nil && !slices.Contains(approved.Seasons, *season)) {
			return nil, "", api.Fail(409, "No active approved request remains.")
		}
		actor, ok, err := b.LiveProfile(approved.ActorID)
		if err != nil {
			return nil, "", err
		}
		if !ok {
			return nil, "", api.Fail(403, "The administrator who enabled automation is no longer available.")
		}
		w := b.As(actor)
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return nil, "", err
		}
		seasons = approved.Seasons
		return w, target, nil
	}
	var unloaded []int64
	err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
		w, target, err := authority(b, nil)
		if err != nil {
			return err
		}
		titleID = target
		if _, err := w.TitleRow(target); err != nil {
			return err
		}
		if h.tmdb.token == "" {
			return nil
		}
		present, err := reviewedMetadata(&w.Scope, target)
		if present || err != nil {
			return err
		}
		rows, err := w.Query(`SELECT s.number FROM title_seasons s JOIN title_metadata m ON m.title_id=s.title_id AND m.kind='series'
			WHERE s.title_id=? AND s.episode_count>(SELECT COUNT(*) FROM episodes e WHERE e.title_id=s.title_id AND e.season=s.number)
			ORDER BY s.number`, target)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var n int64
			if err := rows.Scan(&n); err != nil {
				return err
			}
			if seasons == nil || slices.Contains(seasons, n) {
				unloaded = append(unloaded, n)
			}
		}
		return rows.Err()
	})
	if err != nil {
		return false, err
	}
	for _, season := range unloaded[:min(2, len(unloaded))] {
		read := func(fn func(*api.Scope) error) error {
			return kernel.BackgroundRead(ctx, func(b *api.Background) error {
				w, current, err := authority(b, &season)
				if err != nil {
					return err
				}
				if current != titleID {
					return api.Fail(499, "Background work was cancelled or its lease expired.")
				}
				return fn(&w.Scope)
			})
		}
		write := func(fn func(*api.Writing) error) error {
			return kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				w, current, err := authority(b, &season)
				if err != nil {
					return err
				}
				if current != titleID {
					return api.Fail(499, "Background work was cancelled or its lease expired.")
				}
				return fn(w)
			})
		}
		if err := h.populateSeason(ctx, kernel, read, write, titleID, season, false); err != nil {
			return false, err
		}
	}
	return len(unloaded) > 2, nil
}
