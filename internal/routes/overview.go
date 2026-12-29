package routes

import (
	"net/http"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const OperatorStatusGroup = "operator-status"

type overviewArchive struct {
	Configured bool `json:"configured"`
	Available  bool `json:"available"`
	FreeBytes  any  `json:"freeBytes"`
}

type overviewSources struct {
	Library     bool `json:"library"`
	Metadata    bool `json:"metadata"`
	Acquisition bool `json:"acquisition"`
	Television  bool `json:"television"`
}

type overviewCount struct {
	State any   `json:"state"`
	Count int64 `json:"count"`
}

type overview struct {
	CheckedAt              int64                     `json:"checkedAt"`
	Database               store.DatabaseStats       `json:"database"`
	Jobs                   []overviewCount           `json:"jobs"`
	Recordings             []overviewCount           `json:"recordings"`
	OverdueJobs            int64                     `json:"overdueJobs"`
	ExpiredRecordingLeases int64                     `json:"expiredRecordingLeases"`
	LastJobUpdate          any                       `json:"lastJobUpdate"`
	LastLibraryScan        any                       `json:"lastLibraryScan"`
	Archive                overviewArchive           `json:"archive"`
	Sources                overviewSources           `json:"sources"`
	Capabilities           serverCapabilities        `json:"capabilities"`
	BackgroundWarnings     jsjson.Optional[[]string] `json:"backgroundWarnings"`
}

func (c *backgroundControl) overviewRoutes(env nodeenv.Options) []api.Route {
	return []api.Route{operatorPreflight(OperatorStatusGroup, "manage/status", false), {
		Group: OperatorStatusGroup, Method: http.MethodGet, Path: "manage/status",
		NotReady: "server overview awaits parity review",
		Tables: []store.Table{
			{Name: "background_jobs", Columns: []string{"state", "next_at", "lease_until", "updated_at"}},
			{Name: "dvr_recordings", Columns: []string{"state", "lease_until"}},
			{Name: "settings", Columns: []string{"key", "value"}},
		},
		Handle: func(r *api.Request) (api.Response, error) {
			if err := overviewFamily.hit(r, r.Device); err != nil {
				return api.Response{}, err
			}
			out := overview{Capabilities: capabilities(env)}
			acquisition := false
			if err := r.Read(func(s *api.Scope) error {
				_, err := s.RequireAdministrator()
				out.CheckedAt = s.Now()
				if err != nil {
					return err
				}
				acquisition, err = acquisitionConnected(s, env)
				return err
			}); err != nil {
				return api.Response{}, err
			}
			out.Archive.Configured = env.Media.RecordingsRoot != ""
			if out.Archive.Configured {
				var space unix.Statfs_t
				if err := unix.Statfs(env.Media.RecordingsRoot, &space); err == nil {
					out.Archive.Available = true
					out.Archive.FreeBytes = float64(space.Bavail) * float64(space.Bsize)
				}
			}
			out.Sources = overviewSources{
				Library:     len(env.Media.Resolve().Libraries) > 0,
				Metadata:    env.MetadataConfigured,
				Acquisition: acquisition,
				Television:  env.TV.Playlist != "",
			}
			err := r.Read(func(s *api.Scope) error {
				if _, err := s.RequireAdministrator(); err != nil {
					return err
				}
				if c.worker != nil {
					warnings, err := c.worker.QueueWarnings(s)
					if err != nil {
						return err
					}
					if len(warnings) != 0 {
						out.BackgroundWarnings = jsjson.Some(warnings)
					}
				}
				return out.load(s)
			})
			return api.JSON(out), err
		},
	}}
}

func (o *overview) load(s *api.Scope) error {
	var err error
	o.Database, err = s.DatabaseStats()
	if err != nil {
		return err
	}
	if err := s.QueryRow("SELECT MAX(updated_at) FROM background_jobs").Scan(&o.LastJobUpdate); err != nil {
		return err
	}
	if err := s.QueryRow("SELECT value FROM settings WHERE key='last_scan' UNION ALL SELECT NULL LIMIT 1").Scan(&o.LastLibraryScan); err != nil {
		return err
	}
	o.Jobs, err = overviewCounts(s, "SELECT state,COUNT(*) FROM background_jobs GROUP BY state ORDER BY state")
	if err != nil {
		return err
	}
	o.Recordings, err = overviewCounts(s, "SELECT state,COUNT(*) FROM dvr_recordings GROUP BY state ORDER BY state")
	if err != nil {
		return err
	}
	if err := s.QueryRow("SELECT COUNT(*) FROM background_jobs WHERE (state IN ('queued','waiting','retry') AND next_at<?) OR (state='running' AND lease_until<?)",
		o.CheckedAt-300000, o.CheckedAt).Scan(&o.OverdueJobs); err != nil {
		return err
	}
	return s.QueryRow("SELECT COUNT(*) FROM dvr_recordings WHERE state='recording' AND lease_until<?", o.CheckedAt).Scan(&o.ExpiredRecordingLeases)
}

func overviewCounts(s *api.Scope, query string) ([]overviewCount, error) {
	rows, err := s.Query(query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []overviewCount{}
	for rows.Next() {
		var entry overviewCount
		if err := rows.Scan(&entry.State, &entry.Count); err != nil {
			return nil, err
		}
		items = append(items, entry)
	}
	return items, rows.Err()
}
