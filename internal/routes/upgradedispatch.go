package routes

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type upgradeDestinationPlan struct {
	AcquisitionUpgradeDestination
	root, relative      string
	rootStat, childStat os.FileInfo
	close               func()
}

func (a *upgradeRoutes) planDestination(record media.Row) (upgradeDestinationPlan, error) {
	var plan upgradeDestinationPlan
	path, info, err := acquisitionTempRoot(a.acquisition.env.Media.DownloadRoot)
	if err != nil {
		if err.Error() == "The download root must be a directory." {
			return plan, err
		}
		return plan, api.Fail(409, "The local download root is unavailable. Nothing was submitted.")
	}
	plan.root, plan.rootStat = path, info
	root, err := os.OpenRoot(path)
	if err != nil {
		return plan, api.Fail(409, "The local download root is unavailable. Nothing was submitted.")
	}
	keepRoot := false
	defer func() {
		if !keepRoot {
			root.Close()
		}
	}()
	pinnedRoot, err := root.Stat(".")
	if err != nil || !os.SameFile(info, pinnedRoot) {
		return plan, api.Fail(409, "The upgrade destination changed. Nothing was submitted.")
	}
	const parent = "lantern-upgrades"
	if err := root.Mkdir(parent, 0777); err != nil && !errors.Is(err, os.ErrExist) {
		return plan, err
	}
	parentStat, err := root.Lstat(parent)
	if err != nil || !parentStat.IsDir() {
		return plan, api.Fail(409, "The upgrade download folder is not a plain directory. Nothing was submitted.")
	}
	parentPath := filepath.Join(path, parent)
	parentActual, err := filepath.EvalSymlinks(parentPath)
	if err != nil || parentActual != parentPath {
		return plan, api.Fail(409, "The upgrade download folder is not a plain directory. Nothing was submitted.")
	}
	directory, err := root.OpenRoot(parent)
	if err != nil {
		return plan, api.Fail(409, "The upgrade download folder is not a plain directory. Nothing was submitted.")
	}
	defer directory.Close()
	opened, err := directory.Stat(".")
	if err != nil || !os.SameFile(opened, parentStat) {
		return plan, api.Fail(409, "The upgrade download folder is not a plain directory. Nothing was submitted.")
	}
	name := acquisitionSubstring(scanText(record, "id"), 16) + "-" + randomID()[:16]
	if err := directory.Mkdir(name, 0777); err != nil {
		return plan, api.Fail(409, "The upgrade destination already exists. Nothing was submitted.")
	}
	plan.relative = parent + "/" + name
	plan.LocalPath = filepath.Join(path, plan.relative)
	child, err := filepath.EvalSymlinks(plan.LocalPath)
	if err != nil || child != plan.LocalPath {
		return plan, api.Fail(409, "The upgrade destination is not a plain directory. Nothing was submitted.")
	}
	plan.childStat, err = directory.Lstat(name)
	if err != nil || !plan.childStat.IsDir() {
		return plan, api.Fail(409, "The upgrade destination is not a plain directory. Nothing was submitted.")
	}
	pinnedChild, err := directory.OpenRoot(name)
	if err != nil {
		return plan, api.Fail(409, "The upgrade destination is not a plain directory. Nothing was submitted.")
	}
	childInfo, err := pinnedChild.Stat(".")
	if err != nil || !os.SameFile(plan.childStat, childInfo) {
		pinnedChild.Close()
		return plan, api.Fail(409, "The upgrade destination changed. Nothing was submitted.")
	}
	keepRoot = true
	plan.close = func() {
		pinnedChild.Close()
		root.Close()
	}
	dev, ino := acquisitionPhysical(plan.childStat)
	plan.Device, plan.Inode = strconv.FormatUint(dev, 10), strconv.FormatUint(ino, 10)
	plan.ClientPath = strings.TrimRight(strings.ReplaceAll(a.acquisition.downloadSavePath(), "\\", "/"), "/") + "/" + plan.relative
	return plan, nil
}

func (p upgradeDestinationPlan) beforeMutation(root string) error {
	path, st, err := acquisitionTempRoot(root)
	if err != nil {
		return api.Fail(409, "The download root is unavailable.")
	}
	child, err := os.Lstat(p.LocalPath)
	if err != nil {
		return api.Fail(409, "The upgrade destination disappeared. Nothing was submitted.")
	}
	real, err := filepath.EvalSymlinks(p.LocalPath)
	if err != nil || path != p.root || !os.SameFile(st, p.rootStat) || !child.IsDir() || !os.SameFile(child, p.childStat) || real != p.LocalPath {
		return api.Fail(409, "The upgrade destination changed. Nothing was submitted.")
	}
	files, err := os.ReadDir(p.LocalPath)
	if err != nil {
		return err
	}
	if len(files) != 0 {
		return api.Fail(409, "The upgrade destination is not empty. Nothing was submitted.")
	}
	return nil
}

func upgradeDuplicate(s *api.Scope, title string, id downloadIdentity) (bool, error) {
	return present(s.QueryRow(`SELECT 1 FROM download_jobs j LEFT JOIN acquisition_torrent_identities i ON i.job_id=j.id
		WHERE j.title_id=? AND (j.info_hash IN (?,?) OR i.v1=? OR i.v2=?) LIMIT 1`, title, id.v1, id.v2, id.v1, id.v2))
}

func (r *upgradeRun) exclude(record media.Row, release *jsjson.Object, message string) (backgroundjobs.Outcome, error) {
	err := r.access.write(func(w *api.Writing) error {
		current, err := firstRow(w, "SELECT excluded FROM acquisition_upgrade_attempts WHERE id=?", record["id"].JS())
		if err != nil {
			return err
		}
		var exclusions []string
		if err := json.Unmarshal([]byte(scanText(current, "excluded")), &exclusions); err != nil {
			return err
		}
		key := upgradeExclusionKey(release)
		if !slices.Contains(exclusions, key) {
			exclusions = append(exclusions, key)
		}
		raw, err := jsjson.Marshal(exclusions[max(0, len(exclusions)-50):])
		if err != nil {
			return err
		}
		_, err = w.Exec("UPDATE acquisition_upgrade_attempts SET excluded=?,message=?,updated_at=? WHERE id=?", string(raw), message, w.Now(), record["id"].JS())
		return err
	})
	return acquisitionWaiting(message, 1), err
}

func (r *upgradeRun) dispatch(record media.Row, chosen upgradeCandidate) (backgroundjobs.Outcome, error) {
	var empty backgroundjobs.Outcome
	a := r.routes.acquisition
	ctx := r.access.ctx
	endpoint, err := a.client.endpoint()
	if err != nil {
		return empty, err
	}
	if err := r.fresh(); err != nil {
		return empty, err
	}
	indexers, err := a.prowlarr(ctx, "api/v1/indexer")
	if err != nil {
		return empty, err
	}
	var policy downloadJobPolicy
	var signature string
	var assessed releaseCandidate
	var again upgradeProof
	err = r.access.read(func(s *api.Scope) error {
		var err error
		policy, signature, err = downloadPolicyFor(s, r.context.title)
		if err != nil {
			return err
		}
		release := chosen.release
		assessed = assessAcquisitionRelease(r.context.title, r.context.original, policy, release,
			releaseIndexer(indexers, vod.Optional(release, "indexerId")), jsstring.ToNumber(a.env.PTPTIndexerID))
		assessed.Series = chosen.item.Series
		again, err = r.context.verdict(s, assessed, release)
		return err
	})
	if err != nil {
		return empty, err
	}
	if again.reason != "" {
		return acquisitionOutcome("waiting", "The chosen release no longer qualifies: "+again.reason), nil
	}
	artifact, err := a.downloadArtifact(ctx, chosen.release)
	if err != nil {
		return empty, err
	}
	if err := r.fresh(); err != nil {
		return empty, err
	}
	if err := a.client.preflightAcquisition(ctx, endpoint, artifact.identity); err != nil {
		return empty, err
	}
	var duplicate bool
	err = r.access.read(func(s *api.Scope) error {
		var err error
		duplicate, err = upgradeDuplicate(s, r.bound.TitleID, artifact.identity)
		return err
	})
	if err != nil {
		return empty, err
	}
	if duplicate {
		return r.exclude(record, chosen.release, "That release is already tracked for this title. Nothing was submitted; another release will be considered.")
	}
	found, err := a.client.acquisitionLocate(ctx, endpoint, artifact.identity, "")
	if err != nil {
		return empty, err
	}
	if err := r.fresh(); err != nil {
		return empty, err
	}
	if found.status != "absent" {
		return r.exclude(record, chosen.release, "The downloader already holds that release outside a reviewed upgrade destination. It was not adopted; another release will be considered.")
	}
	plan, err := r.routes.planDestination(record)
	if err != nil {
		return empty, err
	}
	defer plan.close()
	job := randomID()
	err = r.access.write(func(w *api.Writing) error {
		return r.reserveDispatch(w, record, chosen, assessed, policy, signature, artifact, endpoint, plan, job)
	})
	if err != nil {
		return empty, err
	}
	if err := r.lease.LinkDownload(ctx, job); err != nil {
		return empty, err
	}
	before := func() error {
		if err := plan.beforeMutation(a.env.Media.DownloadRoot); err != nil {
			return err
		}
		return r.access.read(func(s *api.Scope) error {
			row, err := firstRow(s, "SELECT * FROM acquisition_upgrade_attempts WHERE id=?", record["id"].JS())
			if err != nil {
				return err
			}
			if !upgradeState(row, "dispatching") || row["job_id"].JS() != job {
				return api.Fail(409, "This upgrade attempt changed. Nothing was submitted.")
			}
			return nil
		})
	}
	return r.submit(record, job, endpoint, artifact, plan, before)
}

func (r *upgradeRun) reserveDispatch(w *api.Writing, record media.Row, chosen upgradeCandidate, assessed releaseCandidate,
	policy downloadJobPolicy, signature string, artifact torrentArtifact, endpoint downloadEndpoint, plan upgradeDestinationPlan, jobID string) error {
	busy, err := upgradeTitleBusy(&w.Scope, r.bound.TitleID)
	if err != nil {
		return err
	}
	if busy {
		return api.Fail(409, "Another download for this title started. Nothing was submitted.")
	}
	identity := artifact.identity
	duplicate, err := upgradeDuplicate(&w.Scope, r.bound.TitleID, identity)
	if err != nil {
		return err
	}
	if duplicate {
		return api.Fail(409, "That release became tracked by another download. Nothing was submitted.")
	}
	policyID, revision, attemptID := r.policy["id"].JS(), r.policy["revision"].JS(), record["id"].JS()
	snapshot := acquisitionPolicyObject(policy, signature)
	release := jsjson.NewObject()
	for _, key := range []string{"title", "indexerId", "protocol", "tmdbId", "size", "seeders"} {
		if value, ok := chosen.release.Get(key); ok {
			release.Set(key, value)
		}
	}
	snapshot.Set("release", release)
	snapshot.Set("note", policy.Note)
	upgrade := jsjson.NewObject()
	upgrade.Set("policyId", policyID)
	upgrade.Set("revision", revision)
	upgrade.Set("attemptId", attemptID)
	upgrade.Set("providerEdition", chosen.proof.edition)
	snapshot.Set("upgrade", upgrade)
	raw, err := jsjson.Marshal(snapshot)
	if err != nil {
		return err
	}
	scope := "null"
	if r.context.episode != nil {
		scope = "[" + api.JSString(r.context.episode["season"].JS()) + "]"
	}
	info := releaseString(identity.v1, identity.v2)
	_, err = w.Exec(`INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by)
		VALUES (?,?,?,?,?,?,?,?,'submitting',?)`, jobID, r.bound.TitleID, info, assessed.Name, assessed.IndexerID, assessed.Indexer, string(raw), scope, w.Profile.ID)
	if err != nil {
		return err
	}
	now := w.Now()
	result, err := w.Exec(`UPDATE acquisition_upgrade_attempts SET state='dispatching',job_id=?,release=?,candidate_height=?,provider_edition=?,message=?,updated_at=?
		WHERE id=? AND state='searching'`, jobID, acquisitionSubstring(assessed.Name, 300), chosen.proof.height, chosen.proof.edition,
		"Sending the reviewed release to its own upgrade destination.", now, attemptID)
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return api.Fail(409, "Another worker already handled this upgrade attempt. Nothing was submitted.")
	}
	details := jsjson.NewObject()
	details.Set("policy", policyID)
	details.Set("revision", revision)
	details.Set("attempt", attemptID)
	details.Set("intent", r.context.intent)
	details.Set("infoHash", info)
	hashes := jsjson.NewObject()
	hashes.Set("v1", downloadNullable(identity.v1))
	hashes.Set("v2", downloadNullable(identity.v2))
	hashes.Set("complete", identity.complete)
	details.Set("identity", hashes)
	details.Set("destination", plan.relative)
	details.Set("providerEdition", chosen.proof.edition)
	if err := acquisitionAudit(w, jobID, "upgrade-dispatch", details); err != nil {
		return err
	}
	job, err := acquisitionJob(&w.Scope, jobID)
	if err != nil {
		return err
	}
	if err := writeDownloadIdentity(w, job, nil, identity, "", artifact.evidence); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO acquisition_downloader_bindings (job_id,backend,endpoint,origin) VALUES (?,?,?,'dispatch')", jobID, endpoint.kind, endpoint.digest); err != nil {
		return err
	}
	if _, err := w.Exec(`INSERT INTO acquisition_upgrade_destinations (job_id,attempt_id,relative,client_path,local_path,device,inode,created_at)
		VALUES (?,?,?,?,?,?,?,?)`, jobID, attemptID, plan.relative, plan.ClientPath, plan.LocalPath, plan.Device, plan.Inode, now); err != nil {
		return err
	}
	event := jsjson.NewObject()
	event.Set("attempt", attemptID)
	event.Set("job", jobID)
	event.Set("release", assessed.Name)
	event.Set("height", chosen.proof.height)
	event.Set("providerEdition", chosen.proof.edition)
	return saveUpgradeEvent(w, policyID, revision, "dispatch", w.Profile.ID, event, now)
}

func (r *upgradeRun) submit(record media.Row, job string, endpoint downloadEndpoint, artifact torrentArtifact, plan upgradeDestinationPlan, before func() error) (backgroundjobs.Outcome, error) {
	ctx := r.access.ctx
	client := r.routes.acquisition.client
	state, conflict, err := client.addAcquisition(ctx, endpoint, artifact, "lantern-"+job, plan.ClientPath, before)
	switch {
	case conflict != "":
		return r.settleDispatch(record, job, "failed", "failed", conflict, acquisitionOutcome("review", conflict))
	case err != nil:
		var blocked *blockedDownloadMutation
		var notSubmitted *notSubmittedDownload
		if errors.As(err, &blocked) || errors.As(err, &notSubmitted) {
			note := "it could not be prepared."
			var refusal *api.Error
			if errors.As(err, &refusal) {
				note = refusal.Message
			}
			message := "Submission stopped before the downloader accepted it: " + note
			return r.settleDispatch(record, job, "failed", "failed", message, acquisitionOutcome("review", message))
		}
		state = "uncertain"
	case state == "rejected" || state == "duplicate":
		found, err := client.acquisitionLocate(ctx, endpoint, artifact.identity, "")
		if err != nil {
			state = "uncertain"
		} else if found.status == "verified" && strings.TrimRight(strings.ReplaceAll(found.torrent.savePath, "\\", "/"), "/") == strings.TrimRight(plan.ClientPath, "/") {
			state = "accepted"
		} else {
			message := "The downloader refused this upgrade or already held it elsewhere. Nothing was imported or adopted."
			return r.settleDispatch(record, job, "failed", "failed", message, acquisitionOutcome("review", message))
		}
	}
	if state != "accepted" {
		message := "Dispatch outcome is unknown. It is reconciled by its full hash at this downloader; nothing will be submitted again."
		return r.settleDispatch(record, job, "unknown", "tracking", message, acquisitionWaiting(message, 60))
	}
	return r.settleDispatch(record, job, "downloading", "tracking", "Downloading the reviewed release.", acquisitionWaiting("Upgrade download sent.", 15))
}

func (r *upgradeRun) settleDispatch(record media.Row, job, jobState, state, message string, outcome backgroundjobs.Outcome) (backgroundjobs.Outcome, error) {
	err := r.kernel.BackgroundWrite(r.access.ctx, func(b *api.Background) error {
		current, err := firstRow(b, `SELECT a.id FROM acquisition_upgrade_attempts a JOIN background_jobs j ON j.id=?
			WHERE a.id=? AND a.job_id=? AND a.state='dispatching' AND j.owner=? AND j.state='running' AND j.lease_until>?`,
			r.lease.ID, record["id"].JS(), job, r.lease.Owner, b.Now())
		if err != nil || current == nil {
			return err
		}
		note := message
		if jobState == "downloading" {
			note = "Sent to the downloader in its own upgrade destination. Awaiting status."
		}
		if _, err := b.Exec("UPDATE download_jobs SET state=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='submitting'", jobState, note, job); err != nil {
			return err
		}
		_, err = b.Exec("UPDATE acquisition_upgrade_attempts SET state=?,message=?,updated_at=? WHERE id=?", state, message, b.Now(), record["id"].JS())
		return err
	})
	return outcome, err
}
