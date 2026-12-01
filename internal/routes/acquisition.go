package routes

import (
	"context"
	"math"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const AcquisitionGroup = "acquisition"

type AcquisitionArr interface {
	TitleStatus(*api.Scope, string) (any, error)
	NativeScope(*api.Scope, string) error
	RouteFor(*api.Scope, string) (bool, error)
	Signature(*api.Scope, string) (string, error)
	Acquire(context.Context, *backgroundjobs.Attempt) (backgroundjobs.Outcome, error)
}

type AcquisitionUpgradeDestination struct {
	LocalPath, ClientPath, Device, Inode string
}

type AcquisitionUpgrades interface {
	Destination(*api.Scope, string) (*AcquisitionUpgradeDestination, error)
	Refusal(*api.Scope, string) (*string, error)
}

type acquisitionRoutes struct {
	env        nodeenv.Options
	client     *completedDownloader
	runner     *mediaproc.Runner
	metadata   *MetadataService
	arr        AcquisitionArr
	upgrades   AcquisitionUpgrades
	mu         sync.Mutex
	candidates map[string]cachedRelease
	order      []string
	cursor     string
	refreshing map[string]downloadRefresh
}

type cachedRelease struct {
	titleID, signature string
	release            *jsjson.Object
	expires            time.Time
}

type downloadRefresh struct {
	until   time.Time
	pending chan struct{}
}

func newAcquisition(env nodeenv.Options) *acquisitionRoutes {
	routes, _ := newAcquisitionServices(env)
	return routes
}

func newAcquisitionServices(env nodeenv.Options) (*acquisitionRoutes, *upgradeRoutes) {
	routes := &acquisitionRoutes{
		env: env, client: newCompletedDownloader(env.CompletedDownloader),
		candidates: make(map[string]cachedRelease), refreshing: make(map[string]downloadRefresh),
	}
	upgrades := &upgradeRoutes{acquisition: routes}
	routes.upgrades = upgrades
	return routes, upgrades
}

func (a *acquisitionRoutes) routes() []api.Route {
	routes := []api.Route{
		{Group: AcquisitionGroup, Method: http.MethodGet, Path: "acquisition/:title", StartupOnly: true,
			NotReady: "acquisition awaits independent review", Tables: acquisitionTables, Start: a.start, Handle: a.context},
		{Group: AcquisitionGroup, Method: http.MethodPost, Path: "acquisition/:title/search", Handle: a.search},
		{Group: AcquisitionGroup, Method: http.MethodPost, Path: "acquisition/:title/policy", Handle: updateAcquisitionPolicy},
		{Group: AcquisitionGroup, Method: http.MethodPost, Path: "acquisition/:title/dispatch", Handle: a.dispatch},
		{Group: AcquisitionGroup, Method: http.MethodPost, Path: "downloads/:job/refresh", Handle: a.refresh},
		{Group: AcquisitionGroup, Method: http.MethodGet, Path: "downloads/:job", Handle: a.details},
		{Group: AcquisitionGroup, Method: http.MethodPost, Path: "downloads/:job/policy", Handle: a.reviewPolicy},
		{Group: AcquisitionGroup, Method: http.MethodPost, Path: "downloads/:job/import", Handle: a.importDownload},
	}
	if a.env.Standalone {
		routes = append(routes,
			api.Route{Group: AcquisitionGroup, Method: http.MethodGet, Path: "manage/seerr-migration/holds", Handle: a.listHolds},
			api.Route{Group: AcquisitionGroup, Method: http.MethodPost, Path: "manage/seerr-migration/holds/:interest/allow", Handle: a.allowHold},
		)
	}
	return routes
}

var acquisitionTables = []store.Table{
	{Name: "acquisition_policies", Columns: []string{"title_id", "audio_mode", "original_language", "min_height", "max_height", "note"}},
	{Name: "acquisition_downloader_bindings", Columns: []string{"job_id", "backend", "endpoint", "origin"}},
	{Name: "acquisition_torrent_identities", Columns: []string{"job_id", "title_id", "v1", "v2", "complete", "claims", "downloader_id", "confirmed", "provenance"}},
	{Name: "download_jobs", Columns: []string{"id", "title_id", "info_hash", "release_title", "indexer_id", "indexer_name", "policy", "scope", "state", "selected_by", "progress", "message", "created_at", "updated_at"}},
	{Name: "request_import_holds", Columns: []string{"interest_id", "requested_at", "allowed_at"}},
	{Name: "series_sources", Columns: []string{"id", "title_id", "revision"}},
}

type acquisitionScope struct {
	Approved bool  `json:"approved"`
	Seasons  []int `json:"seasons"`
}

func approvedAcquisitionScope(s *api.Scope, titleID string) (acquisitionScope, error) {
	out := acquisitionScope{Seasons: []int{}}
	rows, err := scanAll(s, `SELECT i.profile_id,d.seasons FROM interests i
		JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id JOIN titles t ON t.id=i.title_id
		LEFT JOIN request_decisions d ON d.interest_id=i.id
		WHERE i.title_id=? AND i.withdrawn=0 AND COALESCE(d.state,'approved')='approved'
		AND p.account_id<>'demo-household' AND p.disabled=0 AND a.disabled=0 AND p.can_request=1 AND a.can_request=1
		AND (p.age_limit IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=p.age_limit))
		AND (a.age_limit IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=a.age_limit))
		AND NOT EXISTS (SELECT 1 FROM request_import_holds h JOIN request_decisions hd ON hd.interest_id=h.interest_id
			WHERE h.interest_id=i.id AND h.allowed_at IS NULL AND h.requested_at=i.requested_at)`, titleID)
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		profile, found, err := s.LiveProfile(scanText(row, "profile_id"))
		if err != nil {
			return out, err
		}
		if !found {
			continue
		}
		allowed, err := s.As(profile).LibraryAllows(titleID)
		if err != nil {
			return out, err
		}
		if !allowed {
			continue
		}
		out.Approved = true
		seasons := scanText(row, "seasons")
		if seasons == "" || seasons == "null" {
			out.Seasons = nil
		}
		if out.Seasons != nil {
			parsed, err := downloadSeasons(seasons)
			if err != nil {
				return out, err
			}
			out.Seasons = append(out.Seasons, parsed...)
		}
	}
	slices.Sort(out.Seasons)
	out.Seasons = slices.Compact(out.Seasons)
	return out, nil
}

func (a *acquisitionRoutes) missing() []string {
	if a.env.AcquisitionMissing != nil {
		return a.env.AcquisitionMissing
	}
	return []string{}
}

func acquisitionBackend(kind string) string {
	switch kind {
	case "qbittorrent":
		return "qBittorrent"
	case "transmission":
		return "Transmission"
	case "deluge":
		return "Deluge"
	default:
		return "Unsupported downloader selection"
	}
}

func (a *acquisitionRoutes) downloaderStatus() *jsjson.Object {
	kind := strings.ToLower(strings.TrimSpace(a.env.CompletedDownloader.Kind))
	if kind == "" {
		kind = "qbittorrent"
	}
	label := acquisitionBackend(kind)
	if label == "Unsupported downloader selection" {
		kind = ""
	}
	_, err := a.client.configuredEndpoint(false)
	result := jsjson.NewObject()
	result.Set("backend", downloadNullable(kind))
	result.Set("label", label)
	result.Set("ready", err == nil)
	return result
}

const acquisitionBindingChanged = "This download is bound to a different downloader configuration"

type acquisitionBinding struct {
	Backend string `json:"backend"`
	Label   string `json:"label"`
	Binding string `json:"binding"`
	Legacy  bool   `json:"legacy"`
}

func (b acquisitionBinding) message() string {
	return acquisitionBindingChanged + " (" + b.Label + "). It is not reconciled, imported or resubmitted on the current downloader; restore that configuration to continue."
}

func readAcquisitionBinding(s *api.Scope, jobID string, endpoint downloadEndpoint) (acquisitionBinding, error) {
	row, err := firstRow(s, "SELECT backend,endpoint,origin FROM acquisition_downloader_bindings WHERE job_id=?", jobID)
	if err != nil {
		return acquisitionBinding{}, err
	}
	backend := "qbittorrent"
	legacy := row == nil || scanText(row, "origin") == "legacy"
	if row != nil {
		backend = scanText(row, "backend")
	}
	state := "changed"
	switch {
	case endpoint.kind == "":
		state = "unconfigured"
	case endpoint.kind == backend && (row["endpoint"].IsNull() || jsEqual(row["endpoint"], endpoint.digest)):
		state = "current"
	}
	return acquisitionBinding{backend, acquisitionBackend(backend), state, legacy}, nil
}

func (a *acquisitionRoutes) jobDTO(s *api.Scope, job media.Row) (*jsjson.Object, error) {
	identity, row, err := readDownloadIdentity(s, job)
	if err != nil {
		return nil, err
	}
	version := "v1"
	if identity.v2 != "" {
		version = "v2"
	}
	if identity.v1 != "" && identity.v2 != "" {
		version = "hybrid"
	} else if !identity.complete {
		version += "-or-hybrid"
	}
	target, _ := a.client.configuredEndpoint(false)
	binding, err := readAcquisitionBinding(s, scanText(job, "id"), target)
	if err != nil {
		return nil, err
	}
	title, err := firstRow(s, "SELECT name FROM titles WHERE id=?", job["title_id"].JS())
	if err != nil {
		return nil, err
	}
	policy, err := jsjson.Parse(scanText(job, "policy"))
	if err != nil {
		return nil, api.ErrUnproven
	}
	out := jsjson.NewObject()
	torrent := jsjson.NewObject()
	torrent.Set("version", version)
	torrent.Set("v1", downloadNullable(identity.v1))
	torrent.Set("v2", downloadNullable(identity.v2))
	torrent.Set("downloaderId", row["downloader_id"].JS())
	torrent.Set("confirmed", row["confirmed"].Truthy())
	out.Set("torrent", torrent)
	out.Set("downloader", binding)
	out.Set("id", job["id"].JS())
	out.Set("titleId", job["title_id"].JS())
	out.Set("titleName", title["name"].JS())
	out.Set("name", job["release_title"].JS())
	out.Set("indexer", job["indexer_name"].JS())
	out.Set("state", job["state"].JS())
	out.Set("progress", math.Floor(api.Number(job["progress"].JS())*100+0.5))
	out.Set("message", job["message"].JS())
	out.Set("updatedAt", job["updated_at"].JS())
	out.Set("policy", policy)
	return out, nil
}

func (a *acquisitionRoutes) contextResult(r *api.Request) (*jsjson.Object, error) {
	var out *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if _, err := s.RequireAdministrator(); err != nil {
			return err
		}
		if a.env.ProwlarrURL != "" || a.env.CompletedDownloader.QBURL != "" ||
			a.env.CompletedDownloader.TransmissionURL != "" || a.env.CompletedDownloader.DelugeURL != "" {
			if err := s.RequireAcquisitionAdministrator(); err != nil {
				return err
			}
		}
		title, _, err := acquisitionTitle(s, r.Param("title"))
		if err != nil {
			return err
		}
		id := scanText(title, "id")
		arr, err := a.arrStatus(s, id)
		if err != nil {
			return err
		}
		scope, err := approvedAcquisitionScope(s, id)
		if err != nil {
			return err
		}
		policy, signature, err := downloadPolicyFor(s, title)
		if err != nil {
			return err
		}
		rows, err := scanAll(s, "SELECT * FROM download_jobs WHERE title_id=? ORDER BY created_at DESC,rowid DESC", id)
		if err != nil {
			return err
		}
		jobs := make([]*jsjson.Object, 0, len(rows))
		for _, row := range rows {
			job, err := a.jobDTO(s, row)
			if err != nil {
				return err
			}
			jobs = append(jobs, job)
		}
		out = jsjson.NewObject()
		if arr != nil {
			out.Set("arr", arr)
		}
		out.Set("configured", len(a.missing()) == 0)
		out.Set("missing", a.missing())
		out.Set("downloader", a.downloaderStatus())
		out.Set("policy", acquisitionPolicyObject(policy, signature))
		out.Set("approvedInterest", scope.Approved)
		out.Set("requestedSeasons", acquisitionSeasons(scope.Seasons))
		out.Set("jobs", jobs)
		return nil
	})
	return out, err
}

func (a *acquisitionRoutes) context(r *api.Request) (api.Response, error) {
	out, err := a.contextResult(r)
	if err != nil {
		return api.Response{}, err
	}
	if err := a.refreshTitles(r, []string{r.Param("title")}); err != nil {
		return api.Response{}, err
	}
	out, err = a.contextResult(r)
	return api.JSON(out), err
}

func (a *acquisitionRoutes) arrStatus(s *api.Scope, id string) (any, error) {
	if a.arr != nil {
		return a.arr.TitleStatus(s, id)
	}
	for _, table := range []string{"arr_series_submissions", "arr_submissions"} {
		exists, err := tableExists(s, table)
		if err != nil {
			return nil, err
		}
		if exists {
			found, err := present(s.QueryRow("SELECT 1 FROM "+table+" WHERE title_id=? LIMIT 1", id))
			if err != nil {
				return nil, err
			}
			if found {
				return nil, api.Fail(503, "This title has a Radarr or Sonarr submission, which needs its native hand-off service.")
			}
		}
	}
	return nil, a.nativeScope(s, id)
}

func (a *acquisitionRoutes) nativeScope(s *api.Scope, id string) error {
	if a.arr != nil {
		return a.arr.NativeScope(s, id)
	}
	for _, row := range []struct{ table, match string }{
		{"arr_routes", "kind='movie' AND tier='standard' AND EXISTS (SELECT 1 FROM titles WHERE id=? AND kind='movie')"},
		{"arr_series_routes", "kind='series' AND tier='standard' AND EXISTS (SELECT 1 FROM titles WHERE id=? AND kind='series')"},
		{"arr_submissions", "title_id=? AND tier='standard' AND resolved_at IS NULL"},
		{"arr_series_submissions", "title_id=? AND tier='standard' AND resolved_at IS NULL"},
	} {
		exists, err := tableExists(s, row.table)
		if err != nil {
			return err
		}
		if !exists {
			continue
		}
		found, err := present(s.QueryRow("SELECT 1 FROM "+row.table+" WHERE "+row.match+" LIMIT 1", id))
		if err != nil {
			return err
		}
		if found {
			return api.Fail(503, "This title needs the native Radarr or Sonarr acquisition service.")
		}
	}
	return nil
}

func acquisitionSeasons(seasons []int) any {
	if seasons == nil {
		return nil
	}
	return seasons
}
