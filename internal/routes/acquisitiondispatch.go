package routes

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type acquisitionDispatchPlan struct {
	title               media.Row
	original, signature string
	policy              downloadJobPolicy
	scope               acquisitionScope
	seasons             []int
	series              *seriesMatch
}

func (a *acquisitionRoutes) dispatch(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, []api.Field{
		{Name: "candidateId", Check: api.Text(api.Length(0, 100))},
		{Name: "evidence", Check: api.Text(api.Trim, api.Length(0, 2000)), Optional: true},
		{Name: "seasons", Check: api.Nullable(checkedArray(100, api.Integer(0, 999))), Optional: true},
	})
	if err != nil {
		return api.Response{}, err
	}
	var seasons []int
	if list, ok := vod.Optional(input.Object, "seasons").([]any); ok {
		seasons = make([]int, 0, len(list))
		for _, raw := range list {
			seasons = append(seasons, int(api.Number(raw)))
		}
	}
	out, err := a.dispatchRelease(acquisitionRequest(r), r.Param("title"), input.text("candidateId"), optionalText(input, "evidence"), seasons, nil)
	return api.JSON(out), err
}

func acquisitionTempRoot(root string) (string, os.FileInfo, error) {
	real, err := filepath.EvalSymlinks(root)
	if err == nil {
		real, err = filepath.Abs(real)
	}
	if err != nil {
		return "", nil, api.Fail(409, "The local download root is unavailable. Restore its mapping before dispatch.")
	}
	st, err := os.Stat(real)
	if err != nil {
		return "", nil, api.Fail(409, "The local download root is unavailable. Restore its mapping before dispatch.")
	}
	if !st.IsDir() {
		return "", nil, api.Fail(409, "The download root must be a directory.")
	}
	return real, st, nil
}

func acquisitionPhysical(info os.FileInfo) (uint64, uint64) {
	if info == nil {
		return 0, 0
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0
	}
	return uint64(stat.Dev), stat.Ino
}

func (a *acquisitionRoutes) dispatchRelease(access acquisitionAccess, id, key, evidence string, seasons []int, attempt *backgroundjobs.Attempt) (*jsjson.Object, error) {
	var plan acquisitionDispatchPlan
	var selected cachedRelease
	var target downloadEndpoint
	err := access.read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		if err := a.nativeScope(s, id); err != nil {
			return err
		}
		if len(a.missing()) != 0 {
			return api.Fail(503, "Complete the acquisition connector configuration before dispatch.")
		}
		var err error
		target, err = a.client.endpoint()
		if err != nil {
			return err
		}
		var ok bool
		selected, ok = a.cached(key)
		if !ok || selected.titleID != id {
			return api.Fail(409, "This search result expired. Search again before dispatch.")
		}
		plan.title, plan.original, err = acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		plan.policy, plan.signature, err = downloadPolicyFor(s, plan.title)
		if err == nil && plan.signature != selected.signature {
			err = api.Fail(409, "The acquisition policy changed. Search again and review the release.")
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	indexers, err := a.prowlarr(access.ctx, "api/v1/indexer")
	if err != nil {
		return nil, err
	}
	assessed := assessAcquisitionRelease(plan.title, plan.original, plan.policy, selected.release,
		releaseIndexer(indexers, vod.Optional(selected.release, "indexerId")), jsstring.ToNumber(a.env.PTPTIndexerID))
	if len(assessed.Rejected) != 0 {
		return nil, api.Fail(409, strings.Join(assessed.Rejected, " "))
	}
	err = access.read(func(s *api.Scope) error {
		var err error
		plan.scope, err = approvedAcquisitionScope(s, id)
		if err != nil {
			return err
		}
		if scanText(plan.title, "kind") == "series" {
			match, err := matchSeriesRelease(s, plan.title, plan.original, selected.release, plan.scope.Seasons)
			if err != nil {
				return err
			}
			plan.series = &match
			if match.Automatic {
				assessed.Warnings = slices.DeleteFunc(assessed.Warnings, func(v string) bool { return v == seriesAcquisitionWarning })
			}
		}
		if len(assessed.Warnings) != 0 && jsstring.Length(evidence) < 5 {
			return api.Fail(400, "Record release-language/season evidence before dispatching this candidate.")
		}
		if !plan.scope.Approved {
			return api.Fail(409, "No active approved request remains for this title.")
		}
		if plan.series == nil {
			return nil
		}
		plan.seasons = seasons
		if plan.seasons == nil {
			plan.seasons = plan.scope.Seasons
		}
		return validateDispatchSeasons(s, id, plan)
	})
	if err != nil {
		return nil, err
	}
	root, initialRoot, err := acquisitionTempRoot(a.env.Media.DownloadRoot)
	if err != nil {
		return nil, err
	}
	heldRoot, err := os.OpenFile(root, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, api.Fail(409, "The local download root is unavailable. Restore its mapping before dispatch.")
	}
	defer heldRoot.Close()
	pinnedRoot, err := heldRoot.Stat()
	if err != nil {
		return nil, api.Fail(409, "The local download root is unavailable. Restore its mapping before dispatch.")
	}
	if !os.SameFile(initialRoot, pinnedRoot) {
		return nil, api.Fail(409, "The local download root changed. Restore its mapping before dispatch.")
	}
	guard := func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		if err := a.nativeScope(s, id); err != nil {
			return err
		}
		return ensureDispatchPolicy(s, id, plan, true)
	}
	beforeMutation := func() error {
		current, st, err := acquisitionTempRoot(a.env.Media.DownloadRoot)
		if err != nil {
			return err
		}
		if current != root || !os.SameFile(pinnedRoot, st) {
			return api.Fail(409, "The local download root changed. Restore its mapping before dispatch.")
		}
		return access.read(guard)
	}
	artifact, err := a.downloadArtifact(access.ctx, selected.release)
	if err != nil {
		return nil, err
	}
	if err := a.client.preflightAcquisition(access.ctx, target, artifact.identity); err != nil {
		return nil, err
	}
	var prior media.Row
	var identity downloadIdentity
	err = access.read(func(s *api.Scope) error {
		if err := ensureDispatchPolicy(s, id, plan, false); err != nil {
			return err
		}
		var err error
		prior, identity, err = dispatchPrior(s, id, artifact.identity)
		if err != nil || prior == nil {
			return err
		}
		refusal, err := a.upgradeRefusal(s, scanText(prior, "id"))
		if err != nil {
			return err
		}
		if refusal != nil {
			return api.Fail(409, "This payload belongs to a refused upgrade and is retained without resubmission. Choose a different release.")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if prior != nil {
		out, reused, err := a.reuseDispatch(access, plan, target, prior, artifact, identity)
		if err != nil || reused {
			return out, err
		}
	}
	location, err := a.client.acquisitionLocate(access.ctx, target, identity, "")
	if err != nil {
		return nil, err
	}
	if location.status == "conflict" {
		return nil, api.Fail(409, location.reason+" Nothing was submitted.")
	}
	if err := beforeMutation(); err != nil {
		return nil, err
	}
	record := dispatchRecord{plan: plan, artifact: artifact, release: selected.release, candidate: assessed, evidence: evidence}
	jobID := randomID()
	reused := false
	err = access.write(func(w *api.Writing) error {
		if err := guard(&w.Scope); err != nil {
			return err
		}
		existing, currentIdentity, err := dispatchPrior(&w.Scope, id, artifact.identity)
		if err != nil {
			return err
		}
		identity = currentIdentity
		if existing != nil {
			jobID = scanText(existing, "id")
			reused, err = usableAcquisitionJob(&w.Scope, existing)
			if err != nil || reused {
				return err
			}
			if prior == nil || scanText(prior, "id") != jobID {
				return api.Fail(409, "This payload is tracked by another download record. Refresh and review it.")
			}
			if err := requireAcquisitionBinding(&w.Scope, jobID, target); err != nil {
				return err
			}
		}
		if err := insertAcquisitionDispatch(w, existing, jobID, target, identity, record); err != nil {
			return err
		}
		if attempt != nil {
			return attempt.WriteDownloadLink(w, jobID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if reused {
		return a.resultJob(access, jobID)
	}
	if attempt != nil {
		attempt.Data.Set("downloadId", jobID)
	}
	artifact.identity = identity
	return a.finishDispatch(access, jobID, target, artifact, location, beforeMutation)
}

func validateDispatchSeasons(s *api.Scope, id string, plan acquisitionDispatchPlan) error {
	if plan.seasons == nil {
		return nil
	}
	if len(plan.seasons) == 0 {
		return api.Fail(400, "Choose seasons covered by an active approved request.")
	}
	for _, season := range plan.seasons {
		known, err := present(s.QueryRow(`SELECT 1 FROM title_seasons WHERE title_id=?1 AND number=?2
			UNION ALL SELECT 1 FROM episodes WHERE title_id=?1 AND season=?2 LIMIT 1`, id, season))
		if err != nil {
			return err
		}
		if !known || plan.scope.Seasons != nil && !slices.Contains(plan.scope.Seasons, season) {
			return api.Fail(400, "Choose seasons covered by an active approved request.")
		}
	}
	if plan.series.Automatic && slices.ContainsFunc(plan.series.NativeSeasons, func(n int) bool { return !slices.Contains(plan.seasons, n) }) {
		return api.Fail(400, "The selected native scope does not cover this release.")
	}
	return nil
}

func ensureDispatchPolicy(s *api.Scope, id string, plan acquisitionDispatchPlan, full bool) error {
	scope, err := approvedAcquisitionScope(s, id)
	if err != nil {
		return err
	}
	title, _, err := acquisitionTitle(s, id)
	if err != nil {
		return err
	}
	_, signature, err := downloadPolicyFor(s, title)
	if err != nil {
		return err
	}
	changed := !scope.Approved || signature != plan.signature
	switch {
	case full && (changed || plan.series != nil && scope.Seasons != nil && (plan.seasons == nil || slices.ContainsFunc(plan.seasons, func(n int) bool { return !slices.Contains(scope.Seasons, n) }))):
		return api.Fail(409, "Approved scope or policy changed before dispatch. Review again.")
	case changed:
		return api.Fail(409, "The request or policy changed. Review it before dispatch.")
	}
	return nil
}

func mergeAcquisitionIdentity(a, b downloadIdentity) (downloadIdentity, error) {
	if a.v1 != "" && b.v1 != "" && a.v1 != b.v1 {
		return downloadIdentity{}, api.Fail(409, "This release conflicts with the tracked v1 identity.")
	}
	if a.v2 != "" && b.v2 != "" && a.v2 != b.v2 {
		return downloadIdentity{}, api.Fail(409, "This release conflicts with the tracked v2 identity.")
	}
	if (a.complete && a.v1 == "" && b.v1 != "") || (b.complete && b.v1 == "" && a.v1 != "") {
		return downloadIdentity{}, api.Fail(409, "This release conflicts with a tracked v2-only identity.")
	}
	if (a.complete && a.v2 == "" && b.v2 != "") || (b.complete && b.v2 == "" && a.v2 != "") {
		return downloadIdentity{}, api.Fail(409, "This release conflicts with a tracked v1-only identity.")
	}
	choose := func(x, y string) string {
		if x != "" {
			return x
		}
		return y
	}
	result := downloadIdentity{v1: choose(a.v1, b.v1), v2: choose(a.v2, b.v2), complete: a.complete || b.complete}
	for _, field := range []struct {
		x, y, known string
		claim       *string
	}{{a.claim1, b.claim1, result.v1, &result.claim1}, {a.claim2, b.claim2, result.v2, &result.claim2}} {
		if field.x != "" && field.y != "" && field.x != field.y {
			return downloadIdentity{}, api.Fail(409, "Release metadata declares conflicting identifiers for this payload.")
		}
		claim := choose(field.x, field.y)
		if claim != "" && field.known != "" && claim != field.known {
			return downloadIdentity{}, api.Fail(409, "Release metadata contradicts the tracked identity.")
		}
		if field.known == "" {
			*field.claim = claim
		}
	}
	return result, nil
}

func dispatchPrior(s *api.Scope, id string, identity downloadIdentity) (media.Row, downloadIdentity, error) {
	rows, err := scanAll(s, `SELECT j.* FROM download_jobs j LEFT JOIN acquisition_torrent_identities i ON i.job_id=j.id
		WHERE j.title_id=? AND (j.info_hash IN (?,?) OR i.v1=? OR i.v2=?) ORDER BY j.created_at,j.rowid`, id, identity.v1, identity.v2, identity.v1, identity.v2)
	if err != nil || len(rows) == 0 {
		return nil, identity, err
	}
	if len(rows) > 1 {
		return nil, identity, api.Fail(409, "Several tracked downloads share identifiers with this release. Review them before dispatch.")
	}
	known, _, err := readDownloadIdentity(s, rows[0])
	if err != nil {
		return nil, identity, err
	}
	merged, err := mergeAcquisitionIdentity(known, identity)
	return rows[0], merged, err
}

func usableAcquisitionJob(s *api.Scope, job media.Row) (bool, error) {
	state := scanText(job, "state")
	switch state {
	case "failed":
		return false, nil
	case "imported":
		rows, err := scanAll(s, "SELECT f.path,f.present FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=?", job["id"].JS())
		if err != nil {
			return false, err
		}
		for _, row := range rows {
			_, err := os.Stat(scanText(row, "path"))
			if err != nil || !row["present"].Truthy() {
				return false, nil
			}
		}
	}
	return true, nil
}

func (a *acquisitionRoutes) reuseDispatch(access acquisitionAccess, plan acquisitionDispatchPlan, target downloadEndpoint, job media.Row, artifact torrentArtifact, identity downloadIdentity) (*jsjson.Object, bool, error) {
	var reuse bool
	jobID, titleID := scanText(job, "id"), scanText(plan.title, "id")
	err := access.read(func(s *api.Scope) error {
		var err error
		reuse, err = usableAcquisitionJob(s, job)
		if err != nil || reuse {
			return err
		}
		return requireAcquisitionBinding(s, jobID, target)
	})
	if err != nil || !reuse {
		return nil, reuse, err
	}
	err = access.write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		if err := a.nativeScope(&w.Scope, titleID); err != nil {
			return err
		}
		current, err := acquisitionJob(&w.Scope, jobID)
		if err != nil {
			return err
		}
		known, row, err := readDownloadIdentity(&w.Scope, current)
		if err != nil {
			return err
		}
		merged, err := mergeAcquisitionIdentity(known, identity)
		if err != nil {
			return err
		}
		if known.v1 == merged.v1 && known.v2 == merged.v2 && known.complete == merged.complete {
			return nil
		}
		err = writeDownloadIdentity(w, current, row, merged, "", artifact.evidence)
		if err != nil && strings.Contains(err.Error(), "UNIQUE constraint") {
			return nil
		}
		return err
	})
	if err != nil {
		return nil, reuse, err
	}
	result, err := a.resultJob(access, jobID)
	return result, reuse, err
}

type dispatchRecord struct {
	plan      acquisitionDispatchPlan
	artifact  torrentArtifact
	release   *jsjson.Object
	candidate releaseCandidate
	evidence  string
}

func insertAcquisitionDispatch(w *api.Writing, existing media.Row, jobID string, target downloadEndpoint, identity downloadIdentity, selected dispatchRecord) error {
	titleID := scanText(selected.plan.title, "id")
	if selected.plan.series == nil {
		other, err := present(w.QueryRow("SELECT 1 FROM download_jobs WHERE title_id=? AND id<>? AND state NOT IN ('failed','imported')", titleID, jobID))
		if err != nil {
			return err
		}
		if other {
			return api.Fail(409, "Another acquisition already tracks this film. Review it before dispatching a different payload.")
		}
	}
	if scanText(existing, "state") == "imported" {
		if _, err := w.Exec("UPDATE files SET present=0 WHERE id IN (SELECT file_id FROM download_files WHERE job_id=?)", jobID); err != nil {
			return err
		}
	}
	snapshot := acquisitionPolicyObject(selected.plan.policy, selected.plan.signature)
	release := jsjson.NewObject()
	for _, name := range []string{"title", "indexerId", "protocol", "tmdbId", "size", "seeders"} {
		if value, ok := selected.release.Get(name); ok {
			release.Set(name, value)
		}
	}
	snapshot.Set("release", release)
	snapshot.Set("note", acquisitionReviewNote(selected.plan.policy.Note, selected.evidence))
	if selected.plan.series != nil {
		snapshot.Set("series", selected.plan.series)
	}
	infoKey := scanText(existing, "info_hash")
	if infoKey == "" {
		infoKey = identity.v1
		if infoKey == "" {
			infoKey = identity.v2
		}
	}
	policy, err := jsjson.Marshal(snapshot)
	if err != nil {
		return err
	}
	scope, err := jsjson.Marshal(acquisitionSeasons(selected.plan.seasons))
	if err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by)
		VALUES (?,?,?,?,?,?,?,?,'submitting',?)
		ON CONFLICT(id) DO UPDATE SET policy=excluded.policy,scope=excluded.scope,state='submitting',message='',progress=0,selected_by=excluded.selected_by,updated_at=CURRENT_TIMESTAMP`,
		jobID, titleID, infoKey, selected.candidate.Name, selected.candidate.IndexerID, selected.candidate.Indexer,
		string(policy), string(scope), w.Profile.ID)
	if err != nil {
		return err
	}
	details := jsjson.NewObject()
	details.Set("policy", snapshot)
	details.Set("scope", acquisitionSeasons(selected.plan.seasons))
	details.Set("infoHash", infoKey)
	proof := jsjson.NewObject()
	proof.Set("v1", downloadNullable(identity.v1))
	proof.Set("v2", downloadNullable(identity.v2))
	proof.Set("complete", identity.complete)
	details.Set("identity", proof)
	if err := acquisitionAudit(w, jobID, "dispatch", details); err != nil {
		return err
	}
	job, err := acquisitionJob(&w.Scope, jobID)
	if err != nil {
		return err
	}
	_, old, err := readDownloadIdentity(&w.Scope, job)
	if err != nil {
		return err
	}
	if err := writeDownloadIdentity(w, job, old, identity, "", selected.artifact.evidence); err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO acquisition_downloader_bindings (job_id,backend,endpoint,origin) VALUES (?,?,?,'dispatch')
		ON CONFLICT(job_id) DO UPDATE SET backend=excluded.backend,endpoint=excluded.endpoint,origin='dispatch',updated_at=CURRENT_TIMESTAMP`,
		jobID, target.kind, target.digest)
	if err != nil {
		return err
	}
	return acquisitionEvent(w, titleID, "searching")
}

func acquisitionReviewNote(note any, evidence string) string {
	prior, _ := note.(string)
	if prior == "" {
		return evidence
	}
	if evidence == "" {
		return prior
	}
	return prior + "\n" + evidence
}

func acquisitionAudit(w *api.Writing, jobID, action string, details *jsjson.Object) error {
	raw, err := jsjson.Marshal(details)
	if err != nil {
		return err
	}
	_, err = w.Exec("INSERT INTO acquisition_audit (id,job_id,actor_id,action,details) VALUES (?,?,?,?,?)",
		randomID(), jobID, w.Profile.ID, action, string(raw))
	return err
}

func (a *acquisitionRoutes) finishDispatch(access acquisitionAccess, jobID string, target downloadEndpoint, artifact torrentArtifact, located acquisitionLocation, guard func() error) (*jsjson.Object, error) {
	state, message, event := "downloading", "Sent to the downloader. Awaiting status.", "downloading"
	adopted := located.status == "verified"
	var rejected error
	markUnknown := func(note string) { state, event, message = "unknown", "", note }
	switch located.status {
	case "truncated":
		markUnknown(acquisitionTruncated + " for this payload. Nothing was submitted; confirm its full v2 hash before import.")
	case "verified":
	default:
		outcome, conflict, err := a.client.addAcquisition(access.ctx, target, artifact, "lantern-"+jobID, a.downloadSavePath(), guard)
		var blocked *blockedDownloadMutation
		var notSubmitted *notSubmittedDownload
		switch {
		case errors.As(err, &blocked):
			state, event, rejected = "failed", "", blocked.error
			message = "Submission stopped before the downloader accepted it. Access, approval or storage changed; review before retrying."
		case errors.As(err, &notSubmitted):
			state, event, message, rejected = "failed", "", notSubmitted.Error(), notSubmitted.error
		case conflict != "":
			state, event, message = "failed", "failed", conflict
		case err != nil || outcome == "uncertain":
			markUnknown("Dispatch outcome is unknown. Refresh to reconcile the torrent hash; do not submit another copy.")
		case outcome == "rejected" || outcome == "duplicate":
			again, err := a.client.acquisitionLocate(access.ctx, target, artifact.identity, "")
			switch {
			case err != nil:
				markUnknown("The downloader rejected the torrent and could not be re-checked. Refresh to reconcile; do not submit another copy.")
			case again.status == "verified":
				adopted, located = true, again
			default:
				state, event, message = "failed", "failed", "The downloader rejected the torrent."
			}
		}
	}
	if adopted {
		message = "Tracking the existing payload without changing its location, tags or seeding rules."
	}
	err := access.write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		job, err := acquisitionJob(&w.Scope, jobID)
		if err != nil {
			return err
		}
		if scanText(job, "state") != "submitting" {
			return nil
		}
		if err := requireAcquisitionBinding(&w.Scope, jobID, target); err != nil {
			return err
		}
		if adopted {
			if _, err := confirmAcquisitionIdentity(w, job, artifact.identity, target, located.torrent); err != nil {
				return err
			}
		}
		return acquisitionUpdate(w, job, state, message, event, nil)
	})
	if rejected != nil {
		return nil, rejected
	}
	if err != nil {
		return nil, err
	}
	return a.resultJob(access, jobID)
}

func (a *acquisitionRoutes) reviewPolicy(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, []api.Field{{Name: "evidence", Check: api.Text(api.Trim, api.Length(5, 2000))}})
	if err != nil {
		return api.Response{}, err
	}
	out, err := a.reviewDownloadPolicy(acquisitionRequest(r), r.Param("job"), input.text("evidence"))
	return api.JSON(out), err
}

func (a *acquisitionRoutes) reviewDownloadPolicy(access acquisitionAccess, id, evidence string) (*jsjson.Object, error) {
	var job, title media.Row
	var old, release *jsjson.Object
	var policy downloadJobPolicy
	var original, signature string
	err := access.read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		var err error
		job, err = acquisitionJob(s, id)
		if err != nil {
			return err
		}
		raw, err := jsjson.Parse(scanText(job, "policy"))
		if err != nil {
			return api.ErrUnproven
		}
		old, _ = raw.(*jsjson.Object)
		if scanText(job, "state") == "imported" {
			return api.Fail(409, "Imported files need a separate quality review; their history is retained.")
		}
		release, _ = vod.Optional(old, "release").(*jsjson.Object)
		if release == nil {
			return api.Fail(409, "Search this release again to establish its policy evidence.")
		}
		title, original, err = acquisitionTitle(s, scanText(job, "title_id"))
		if err != nil {
			return err
		}
		policy, signature, err = downloadPolicyFor(s, title)
		return err
	})
	if err != nil {
		return nil, err
	}
	indexers, err := a.prowlarr(access.ctx, "api/v1/indexer")
	if err != nil {
		return nil, err
	}
	candidate := assessAcquisitionRelease(title, original, policy, release, releaseIndexer(indexers, api.Number(job["indexer_id"].JS())), jsstring.ToNumber(a.env.PTPTIndexerID))
	if len(candidate.Rejected) != 0 {
		return nil, api.Fail(409, strings.Join(candidate.Rejected, " "))
	}
	err = access.write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		current, err := acquisitionJob(&w.Scope, id)
		if err != nil {
			return err
		}
		if scanText(current, "state") == "imported" {
			return api.Fail(409, "Imported files need a separate quality review; their history is retained.")
		}
		title, original, err := acquisitionTitle(&w.Scope, scanText(current, "title_id"))
		if err != nil {
			return err
		}
		_, now, err := downloadPolicyFor(&w.Scope, title)
		if err != nil {
			return err
		}
		if now != signature || scanText(job, "policy") != scanText(current, "policy") {
			return api.Fail(409, "The policy changed during review. Review again.")
		}
		audit := jsjson.NewObject()
		if prev, exists := old.Get("signature"); exists {
			audit.Set("previous", prev)
		}
		audit.Set("current", signature)
		audit.Set("evidence", evidence)
		if err := acquisitionAudit(w, id, "policy-review", audit); err != nil {
			return err
		}
		snapshot := acquisitionPolicyObject(policy, signature)
		snapshot.Set("release", release)
		if scanText(title, "kind") == "series" {
			scope, err := approvedAcquisitionScope(&w.Scope, scanText(title, "id"))
			if err != nil {
				return err
			}
			match, err := matchSeriesRelease(&w.Scope, title, original, release, scope.Seasons)
			if err != nil {
				return err
			}
			snapshot.Set("series", match)
		}
		snapshot.Set("note", acquisitionReviewNote(policy.Note, evidence))
		data, err := jsjson.Marshal(snapshot)
		if err != nil {
			return err
		}
		_, err = w.Exec("UPDATE download_jobs SET policy=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", string(data), id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return a.resultJob(access, id)
}
