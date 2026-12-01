package routes

import (
	"context"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const arrScopeReady = "The approved scope is available. Subtitle verification remains separate."

type arrJob struct {
	service *arrRoutes
	access  acquisitionAccess
	title   media.Row
	titleID string
	tables  arrTables
}

func (a *arrRoutes) Acquire(ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
	job := arrJob{service: a, access: backgroundAcquisitionAccess(a.kernel, ctx, attempt), titleID: attempt.Target}
	err := job.access.read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM titles WHERE id=?", attempt.Target)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "Title unavailable.")
		}
		job.title = row
		job.tables = arrTableGroup(scanText(row, "kind") == "series")
		return nil
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if job.tables.series {
		return job.runSeries()
	}
	return job.runMovie()
}

func arrReviewOutcome(message string) backgroundjobs.Outcome {
	return acquisitionOutcome("review", message)
}

func (j arrJob) status() (media.Row, media.Row, error) {
	var route, submission media.Row
	err := j.access.read(func(s *api.Scope) error {
		var err error
		submission, err = j.tables.openSubmission(s, j.titleID)
		if err != nil || submission != nil {
			return err
		}
		route, err = j.tables.route(s)
		return err
	})
	return route, submission, err
}

func (j arrJob) availability(s *api.Scope, scope acquisitionScope) (bool, error) {
	model, err := catalogue.NewModel(s, j.service.env.Media)
	if err != nil {
		return false, err
	}
	title, err := model.Title(j.title)
	if err != nil {
		return false, err
	}
	return title.ScopeAvailability(seasonJSONValues(scope.Seasons)) == "ready", nil
}

func (t arrTables) activeNativeWork(s *api.Scope, id string) error {
	item := "film"
	if t.series {
		item = "series"
	}
	found, err := present(s.QueryRow("SELECT 1 FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported')", id))
	if err != nil {
		return err
	}
	if found {
		return api.Fail(409, fmt.Sprintf("Lantern’s own downloader still tracks a download for this %s. Nothing was sent to %s.", item, t.app))
	}
	exists, err := tableExists(s, "acquisition_upgrade_policies")
	if err != nil || !exists {
		return err
	}
	found, err = present(s.QueryRow("SELECT 1 FROM acquisition_upgrade_policies WHERE title_id=? AND state='active'", id))
	if err != nil {
		return err
	}
	if found {
		return api.Fail(409, fmt.Sprintf("An upgrade policy is active for this %s. Nothing was sent to %s.", item, t.app))
	}
	return nil
}

func arr4KIntent(s *api.Scope, titleID string) (bool, error) {
	return present(s.QueryRow(`SELECT 1 FROM request_import_holds h JOIN interests i ON i.id=h.interest_id
		WHERE i.title_id=? AND i.withdrawn=0 AND h.allowed_at IS NOT NULL AND h.requested_at=i.requested_at AND h.quality<>'standard'`, titleID))
}

func arrProviderNumber(value any) float64 {
	id := api.Number(value)
	if id > 0 && id <= 1<<53-1 && id == math.Trunc(id) {
		return id
	}
	return 0
}

func arrTitleTMDB(title media.Row) float64 {
	raw, _ := jsjson.Parse(scanText(title, "external_ids"))
	return arrProviderNumber(arrValue(raw, "tmdb"))
}

func arrMetadataLanguage(s *api.Scope, id string) (string, error) {
	row, err := firstRow(s, "SELECT details FROM title_metadata WHERE title_id=?", id)
	if err != nil || row == nil {
		return "", err
	}
	details, err := jsjson.Parse(scanText(row, "details"))
	if err != nil {
		return "", nil
	}
	value := arrValue(details, "originalLanguage")
	if value == nil {
		return "", nil
	}
	return api.JSString(value), nil
}

func arrTranslation(row media.Row) (any, error) {
	value, err := jsjson.Parse(scanText(row, "translation"))
	if err != nil || arrValue(value, "root") == nil || arrValue(value, "profile") == nil {
		return nil, api.ErrUnproven
	}
	return value, nil
}

func arrIsConflict(err error) bool {
	var failure *api.Error
	return errors.As(err, &failure) && failure.Status == 409
}

func (j arrJob) configured(row media.Row) bool {
	return slices.ContainsFunc(j.service.targets, func(t arrTarget) bool {
		return t.id == row["target_id"].JS() && t.revision == row["config_revision"].JS()
	})
}

func (j arrJob) target(row media.Row) (arrTarget, error) {
	return configuredArrTarget(j.service.targets, j.service.problems, scanText(row, "target_id"))
}

func (j arrJob) observe(row media.Row, translation any) (arrObservation, error) {
	target, err := j.target(row)
	if err != nil {
		return arrObservation{}, err
	}
	if !j.configured(row) {
		return arrObservation{}, api.Fail(409, j.drift())
	}
	if j.tables.series && target.app != "sonarr" {
		return arrObservation{}, api.Fail(409, "Series are routed only to a Sonarr target.")
	}
	if !j.tables.series && target.app != "radarr" {
		return arrObservation{}, api.Fail(409, "Films are routed only to a Radarr target.")
	}
	observation, err := j.service.observe(j.access.ctx, target)
	if err != nil {
		return observation, err
	}
	err = j.access.write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		return saveArrObservation(w, observation)
	})
	if err != nil {
		return observation, err
	}
	root := arrValue(translation, "root")
	rootIndex := slices.IndexFunc(observation.facts.RootFolders, func(r arrObservedRoot) bool { return r.Path == arrText(root, "path") })
	if rootIndex < 0 || observation.fingerprint != scanText(row, "fingerprint") {
		return observation, api.Fail(409, j.drift())
	}
	current := observation.facts.RootFolders[rootIndex]
	if current.Device == nil || *current.Device != arrText(root, "device") ||
		current.Inode == nil || *current.Inode != arrText(root, "inode") ||
		current.LibraryID == nil || *current.LibraryID != arrText(root, "libraryId") {
		return observation, api.Fail(409, j.drift())
	}
	currentMapping, _ := current.Mapping.Get()
	currentRevision := ""
	if currentMapping != nil {
		currentRevision = currentMapping.Revision
	}
	if arrText(arrValue(root, "mapping"), "revision") != currentRevision {
		return observation, api.Fail(409, j.drift())
	}
	for i, other := range observation.facts.RootFolders {
		if i != rootIndex && other.LibraryID != nil && *other.LibraryID == *current.LibraryID {
			return observation, api.Fail(409, fmt.Sprintf("Two %s root folders now resolve to the same Lantern library. Nothing was sent; review the %s route again.", j.tables.app, j.tables.app))
		}
	}
	return observation, nil
}

func (j arrJob) drift() string {
	return fmt.Sprintf("%s’s settings or folders changed since the route was reviewed. Nothing was sent; review the %s route again.", j.tables.app, j.tables.app)
}

func (j arrJob) admit(s *api.Scope) (acquisitionScope, error) {
	if err := s.RequireAcquisitionAdministrator(); err != nil {
		return acquisitionScope{}, err
	}
	scope, err := approvedAcquisitionScope(s, j.titleID)
	if err != nil {
		return scope, err
	}
	if !scope.Approved {
		return scope, api.Fail(409, "No active approved request remains.")
	}
	return scope, nil
}

func (j arrJob) resolutionRefusal(policy downloadJobPolicy, translation any) error {
	profile := arrValue(translation, "profile")
	name := arrText(profile, "name")
	item := "film"
	if j.tables.series {
		item = "series"
	}
	heights := arrList(profile, "allowedHeights")
	if api.Number(policy.MinHeight) > 0 && slices.ContainsFunc(heights, func(h any) bool { return api.Number(h) < api.Number(policy.MinHeight) }) {
		return api.Fail(409, fmt.Sprintf("Quality profile “%s” allows releases below the %sp this %s requires. Nothing was sent.", name, api.JSString(policy.MinHeight), item))
	}
	if policy.MaxHeight != nil && slices.ContainsFunc(heights, func(h any) bool { return api.Number(h) == 0 || api.Number(h) > api.Number(policy.MaxHeight) }) {
		return api.Fail(409, fmt.Sprintf("Quality profile “%s” allows releases above the %sp cap for this %s. Nothing was sent.", name, api.JSString(policy.MaxHeight), item))
	}
	return nil
}

func arrQueueState(record any) (bool, bool, any) {
	size, left := arrNumber(record, "size"), arrNumber(record, "sizeleft")
	var progress any
	if size > 0 {
		progress = min(1, max(0, (size-left)/size))
	}
	importing := slices.Contains([]string{"importPending", "importing", "imported"}, arrText(record, "trackedDownloadState"))
	troubled := slices.Contains([]string{"warning", "error"}, arrText(record, "trackedDownloadStatus"))
	return importing, troubled, progress
}

func arrNormalizedRoot(root string) string {
	if !strings.HasSuffix(root, "/") {
		return root + "/"
	}
	return root
}
