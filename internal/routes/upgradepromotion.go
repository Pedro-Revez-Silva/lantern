package routes

import (
	"errors"
	"fmt"
	"path"
	"strings"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/vod"
)

func (r *upgradeRun) track(record media.Row) (backgroundjobs.Outcome, error) {
	var empty backgroundjobs.Outcome
	a := r.routes.acquisition
	id := scanText(record, "job_id")
	var exists bool
	err := r.access.read(func(s *api.Scope) error {
		var err error
		exists, err = present(s.QueryRow("SELECT 1 FROM download_jobs WHERE id=?", id))
		return err
	})
	if err != nil {
		return empty, err
	}
	if !exists {
		return acquisitionOutcome("review", "The upgrade download record is unavailable."), nil
	}
	if err := r.lease.LinkDownload(r.access.ctx, id); err != nil {
		return empty, err
	}
	if err := a.reconcile(r.access, id, true); err != nil {
		return empty, err
	}
	job, err := a.resultJob(r.access, id)
	if err != nil {
		return empty, err
	}
	downloader, _ := job.Get("downloader")
	binding, _ := downloader.(acquisitionBinding)
	if binding.Binding != "current" {
		return acquisitionOutcome("review", downloaderValue(job, "message")), nil
	}
	switch downloaderValue(job, "state") {
	case "unknown", "submitting":
		return acquisitionWaiting("Reconciling an uncertain submission by its full hash; nothing is submitted again.", 60), nil
	case "failed":
		message := downloaderValue(job, "message")
		err := r.access.write(func(w *api.Writing) error {
			_, err := w.Exec("UPDATE acquisition_upgrade_attempts SET state='failed',message=?,updated_at=? WHERE id=? AND state='tracking'", message, w.Now(), record["id"].JS())
			return err
		})
		return acquisitionOutcome("review", message), err
	case "imported":
		return acquisitionOutcome("review", "This download was imported outside its upgrade review."), nil
	case "validating":
		return r.promote(record, id)
	}
	if _, err := a.downloadDetails(r.access, id); upgradeDestinationError(err) {
		return r.refuse(record, err.Error(), nil)
	}
	return acquisitionWaiting("Tracking the upgrade download.", 15), r.attemptMessage(record, fmt.Sprintf("Downloading: %s%%.", api.JSString(vod.Optional(job, "progress"))))
}

func upgradeDestinationError(err error) bool {
	var known *api.Error
	return errors.As(err, &known) && strings.Contains(known.Message, "reviewed destination")
}

func (r *upgradeRun) refuse(record media.Row, message string, incoming *upgradeFacts) (backgroundjobs.Outcome, error) {
	err := r.access.write(func(w *api.Writing) error {
		id := record["job_id"].JS()
		job, err := firstRow(w, "SELECT state FROM download_jobs WHERE id=?", id)
		if err != nil {
			return err
		}
		if !upgradeState(job, "downloading", "validating", "failed") {
			return api.Fail(409, "This upgrade download changed. Review its current outcome.")
		}
		var raw any
		if incoming != nil {
			bytes, err := jsjson.Marshal(incoming)
			if err != nil {
				return err
			}
			raw = string(bytes)
		}
		result, err := w.Exec(`UPDATE acquisition_upgrade_attempts SET state='refused',message=?,incoming=COALESCE(?,incoming),updated_at=?
			WHERE id=? AND state='tracking'`, message, raw, w.Now(), record["id"].JS())
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if count != 1 {
			return api.Fail(409, "This upgrade attempt changed. Review its current outcome.")
		}
		_, err = w.Exec("UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?", message, id)
		return err
	})
	return acquisitionOutcome("review", message), err
}

func (r *upgradeRun) promote(record media.Row, id string) (backgroundjobs.Outcome, error) {
	var empty backgroundjobs.Outcome
	a := r.routes.acquisition
	details, err := a.downloadDetails(r.access, id)
	if upgradeDestinationError(err) {
		return r.refuse(record, err.Error(), nil)
	}
	if err != nil {
		return empty, err
	}
	files, _ := vod.Optional(details, "files").([]*jsjson.Object)
	var selected []*jsjson.Object
	for _, file := range files {
		if vod.Optional(file, "complete") == true && vod.Optional(file, "selected") == true {
			selected = append(selected, file)
		}
	}
	if len(selected) != 1 {
		return r.refuse(record, "The upgrade download must contain exactly one complete video file. Nothing was imported; the download was kept.", nil)
	}
	file := selected[0]
	episode, _ := r.bound.EpisodeID.(string)
	if episode != "" && vod.Optional(file, "suggestedEpisodeId") != episode {
		return r.refuse(record, "The downloaded file is not mapped by reviewed source numbering to exactly this episode. Combined or other-episode files are never imported by an upgrade.", nil)
	}
	name := downloaderValue(file, "name")
	base := strings.TrimSuffix(path.Base(strings.ReplaceAll(name, "\\", "/")), nodepath.Ext(name))
	expected := record["provider_edition"].JS()
	if label, bounded := r.context.labelOutsideIdentity(base); bounded {
		claims, unknown := upgradeEditionClaims(label)
		for _, claim := range claims {
			unknown = unknown || claim != expected
		}
		if unknown {
			return r.refuse(record, "The downloaded file name declares a conflicting edition. Nothing was imported.", nil)
		}
	}
	claim, err := r.access.claim(r.access.ctx, "import", []api.ClaimResource{r.bound.resource()}, func(*api.Scope) error { return nil })
	if api.IsClaimConflict(err) {
		return acquisitionOutcome("waiting", "The current version is held by another operation. The upgrade waits."), nil
	}
	if err != nil {
		return empty, err
	}
	defer claim.Release()
	var change string
	err = r.access.read(func(s *api.Scope) error {
		title, _, err := acquisitionTitle(s, r.bound.TitleID)
		if err != nil {
			return err
		}
		change = r.liveChange(s, title)
		return claim.Check(s)
	})
	if err != nil {
		return empty, err
	}
	if change != "" {
		return r.pause("changed", change)
	}
	review := &upgradeImport{run: r, record: record, job: id, claim: claim, index: int(api.Number(vod.Optional(file, "index"))), name: name}
	result, err := a.importAcquisition(r.access, id, []importFileMapping{{index: review.index, episode: episode}}, review)
	var refusal upgradeRefused
	if errors.As(err, &refusal) {
		return r.refuse(record, refusal.Error(), &review.incoming)
	}
	if err != nil {
		return empty, err
	}
	message := "Upgrade imported."
	if downloaderValue(result, "state") == "imported" {
		message = "Upgrade validated, imported and made the default for new starts. The former version was kept."
	}
	return acquisitionOutcome("completed", message), nil
}

type upgradeImport struct {
	run      *upgradeRun
	record   media.Row
	job      string
	claim    *api.Claim
	index    int
	name     string
	incoming upgradeFacts
}

func (i *upgradeImport) Inspect(metadata any, index int, name string) error {
	if index != i.index || acquisitionSubstring(name, 500) != i.name {
		return api.Fail(409, "The downloaded file changed during inspection. Review the files again.")
	}
	facts, err := inspectUpgradeFacts(metadata)
	if err != nil {
		return err
	}
	i.incoming = facts
	return i.run.context.verifyIncoming(facts, int(api.Number(i.record["candidate_height"].JS())))
}

func (i *upgradeImport) Commit(w *api.Writing, files []AcquisitionImportedFile) error {
	r, b := i.run, i.run.bound
	if err := i.claim.Check(&w.Scope); err != nil {
		return err
	}
	if len(files) != 1 {
		return api.Fail(409, "An upgrade imports exactly one file.")
	}
	attempt, err := firstRow(w, "SELECT * FROM acquisition_upgrade_attempts WHERE id=?", i.record["id"].JS())
	if err != nil {
		return err
	}
	revision := r.policy["revision"].JS()
	if !upgradeState(attempt, "tracking") || attempt["job_id"].JS() != i.job || attempt["policy_revision"].JS() != revision {
		return api.Fail(409, "This upgrade attempt changed. Nothing was imported.")
	}
	target := files[0].FileID
	if target == b.Source.FileID || downloadNullable(files[0].EpisodeID) != b.EpisodeID {
		return api.Fail(409, "The upgrade would not add a new version of this item.")
	}
	old, err := firstRow(w, "SELECT path FROM files WHERE id=?", b.Source.FileID)
	if err != nil {
		return err
	}
	currentPath, err := media.NewPointResolver(r.routes.acquisition.env.Media, &w.Scope).MediaPath(scanText(old, "path"))
	if err != nil {
		return api.Fail(409, "The current version changed on disk. Nothing further was submitted.")
	}
	st, err := statPath(currentPath)
	if err != nil {
		return api.Fail(409, "The current version changed on disk. Nothing further was submitted.")
	}
	current := scanIdentityOf(st)
	if current.device != b.Source.Device || current.inode != b.Source.Inode || current.size != b.Source.Size || current.mtime != b.Source.Mtime {
		return api.Fail(409, "The current version changed on disk. Nothing further was submitted.")
	}
	var boundary int64
	if err := w.QueryRow("SELECT COALESCE(MAX(activity_order),0) FROM progress").Scan(&boundary); err != nil {
		return err
	}
	policy, attemptID, edition := r.policy["id"].JS(), attempt["id"].JS(), attempt["provider_edition"].JS()
	now, promotion := w.Now(), randomID()
	var from any
	if b.Source.Kind == "file" {
		from = b.Source.FileID
	}
	if _, err := w.Exec(`INSERT INTO media_default_promotions
		(id,title_id,episode_id,item_id,from_version_key,from_file_id,to_file_id,attempt_id,policy_id,policy_revision,boundary_order,provider_edition,actor_id,at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, promotion, b.TitleID, b.EpisodeID, b.ItemID, b.Source.Key, from, target, attemptID, policy, revision, boundary, edition, w.Profile.ID, now); err != nil {
		return err
	}
	if from != nil {
		if _, err := w.Exec(`INSERT INTO media_default_resume_associations (promotion_id,profile_id,title_id,item_id,file_id,activity_order)
			SELECT ?,p.profile_id,p.title_id,p.item_id,?,p.activity_order FROM progress p
			WHERE p.title_id=? AND p.item_id=? AND p.activity_order>MAX(
				COALESCE((SELECT MAX(progress_order) FROM media_version_progress v WHERE v.profile_id=p.profile_id AND v.title_id=p.title_id AND v.item_id=p.item_id),-1),
				COALESCE((SELECT MAX(progress_order) FROM episode_segment_progress e WHERE e.profile_id=p.profile_id AND e.title_id=p.title_id AND e.item_id=p.item_id),-1))
			AND NOT EXISTS (SELECT 1 FROM media_default_resume_associations a WHERE a.profile_id=p.profile_id AND a.title_id=p.title_id AND a.item_id=p.item_id AND a.activity_order=p.activity_order)`, promotion, from, b.TitleID, b.ItemID); err != nil {
			return err
		}
	}
	raw, err := jsjson.Marshal(i.incoming)
	if err != nil {
		return err
	}
	message := fmt.Sprintf("Upgraded to %dp; it is now the default for new starts. The former version was kept.", i.incoming.NominalHeight)
	if _, err := w.Exec("UPDATE acquisition_upgrade_attempts SET state='promoted',incoming=?,message=?,updated_at=? WHERE id=? AND state='tracking'", string(raw), message, now, attemptID); err != nil {
		return err
	}
	if _, err := w.Exec("UPDATE acquisition_upgrade_policies SET state='satisfied',reason='completed',message=?,updated_at=? WHERE id=? AND revision=? AND state='active'", upgradeSatisfied, now, policy, revision); err != nil {
		return err
	}
	details := jsjson.NewObject()
	details.Set("attempt", attemptID)
	details.Set("job", i.job)
	details.Set("promotion", promotion)
	details.Set("from", b.Source.Key)
	details.Set("to", target)
	details.Set("incoming", i.incoming)
	details.Set("providerEdition", edition)
	if err := saveUpgradeEvent(w, policy, revision, "promoted", w.Profile.ID, details, now); err != nil {
		return err
	}
	audit := jsjson.NewObject()
	audit.Set("promotion", promotion)
	audit.Set("from", b.Source.Key)
	audit.Set("to", target)
	audit.Set("incoming", i.incoming)
	return acquisitionAudit(w, i.job, "upgrade-promote", audit)
}
