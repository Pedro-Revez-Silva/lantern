package routes

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const acquisitionTruncated = "The downloader reports only a truncated identifier"
const acquisitionUpgradeImport = "This download belongs to a reviewed upgrade. It is validated and imported only by that upgrade."

func acquisitionJob(s *api.Scope, id string) (media.Row, error) {
	job, err := firstRow(s, "SELECT * FROM download_jobs WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	if job == nil {
		return nil, api.Fail(404, "Download unavailable.")
	}
	_, err = s.TitleRow(scanText(job, "title_id"))
	return job, err
}

func (a *acquisitionRoutes) resultJob(access acquisitionAccess, id string) (*jsjson.Object, error) {
	var out *jsjson.Object
	err := access.read(func(s *api.Scope) error {
		job, err := acquisitionJob(s, id)
		if err != nil {
			return err
		}
		out, err = a.jobDTO(s, job)
		return err
	})
	return out, err
}

func (a *acquisitionRoutes) upgradeDestination(s *api.Scope, id string) (*AcquisitionUpgradeDestination, error) {
	if a.upgrades != nil {
		return a.upgrades.Destination(s, id)
	}
	exists, err := tableExists(s, "acquisition_upgrade_destinations")
	if err != nil || !exists {
		return nil, err
	}
	found, err := present(s.QueryRow("SELECT 1 FROM acquisition_upgrade_destinations WHERE job_id=?", id))
	if found && err == nil {
		err = api.Fail(503, "This download needs its native reviewed upgrade service.")
	}
	return nil, err
}

func (a *acquisitionRoutes) upgradeRefusal(s *api.Scope, id string) (*string, error) {
	if a.upgrades != nil {
		return a.upgrades.Refusal(s, id)
	}
	exists, err := tableExists(s, "acquisition_upgrade_attempts")
	if err != nil || !exists {
		return nil, err
	}
	found, err := present(s.QueryRow("SELECT 1 FROM acquisition_upgrade_attempts WHERE job_id=? AND state='refused' AND message IS NOT NULL", id))
	if found && err == nil {
		err = api.Fail(503, "This refused upgrade needs its native reviewed upgrade service.")
	}
	return nil, err
}

func requireAcquisitionBinding(s *api.Scope, jobID string, target downloadEndpoint) error {
	binding, err := readAcquisitionBinding(s, jobID, target)
	if err != nil {
		return err
	}
	switch binding.Binding {
	case "current":
		return nil
	case "changed":
		return api.Fail(409, binding.message())
	default:
		return api.Fail(503, "Complete the downloader configuration first.")
	}
}

func confirmAcquisitionIdentity(w *api.Writing, job media.Row, expected downloadIdentity, target downloadEndpoint, torrent completedTorrent) (downloadIdentity, error) {
	identity, row, err := readDownloadIdentity(&w.Scope, job)
	if err != nil {
		return identity, err
	}
	if identity != expected {
		return identity, api.Fail(409, "The tracked downloader identity changed during review. Refresh before retrying.")
	}
	bound, err := downloadBinding(&w.Scope, scanText(job, "id"), target)
	if err != nil {
		return identity, err
	}
	if bound == nil && target.kind == "qbittorrent" {
		if _, err := w.Exec(`INSERT OR IGNORE INTO acquisition_downloader_bindings
			(job_id,backend,endpoint,origin) VALUES (?,?,?,'legacy')`, job["id"].JS(), target.kind, target.digest); err != nil {
			return identity, err
		}
	}
	next := identity
	evidence, err := learnDownloadHashes(w, downloadJobState{job: job}, &next, torrent)
	if err != nil {
		return identity, err
	}
	if !row["confirmed"].Truthy() {
		evidence = append(evidence, torrent.proof...)
	}
	if row == nil {
		for _, hash := range []struct{ field, value string }{{"v1", identity.v1}, {"v2", identity.v2}} {
			if hash.value != "" {
				legacy := downloadHashEvidence{hash.field, hash.value, "legacy", false, jsjson.Some("Recorded before exact v2 identity tracking.")}
				evidence = append([]downloadHashEvidence{legacy}, evidence...)
			}
		}
	}
	if len(evidence) == 0 && row["confirmed"].Truthy() && jsEqual(row["downloader_id"], torrent.id) {
		return next, nil
	}
	err = writeDownloadIdentity(w, job, row, next, torrent.id, evidence)
	if err != nil && strings.Contains(err.Error(), "UNIQUE constraint") {
		return identity, nil
	}
	return next, err
}

func acquisitionEvent(w *api.Writing, titleID, kind string) error {
	_, err := w.Exec("INSERT INTO request_events (id,title_id,kind) VALUES (?,?,?)", randomID(), titleID, kind)
	return err
}

func acquisitionUpdate(w *api.Writing, job media.Row, state, message, event string, progress any) error {
	_, err := w.Exec(`UPDATE download_jobs SET state=COALESCE(?,state),progress=COALESCE(?,progress),message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`,
		downloadNullable(state), progress, message, job["id"].JS())
	if err == nil && event != "" {
		err = acquisitionEvent(w, scanText(job, "title_id"), event)
	}
	return err
}

func (a *acquisitionRoutes) refresh(r *api.Request) (api.Response, error) {
	access := acquisitionRequest(r)
	id := r.Param("job")
	if err := a.reconcile(access, id, true); err != nil {
		return api.Response{}, err
	}
	result, err := a.resultJob(access, id)
	return api.JSON(result), err
}

func (a *acquisitionRoutes) reconcile(access acquisitionAccess, id string, administrator bool) error {
	var job media.Row
	var identity downloadIdentity
	var binding acquisitionBinding
	var refusal *string
	var endpoint downloadEndpoint
	err := access.read(func(s *api.Scope) error {
		if administrator {
			if err := s.RequireAcquisitionAdministrator(); err != nil {
				return err
			}
		}
		var err error
		job, err = acquisitionJob(s, id)
		if err != nil {
			return err
		}
		refusal, err = a.upgradeRefusal(s, id)
		if err != nil || refusal != nil {
			return err
		}
		endpoint, err = a.client.endpoint()
		if err != nil {
			return err
		}
		binding, err = readAcquisitionBinding(s, id, endpoint)
		if err != nil || binding.Binding != "current" {
			return err
		}
		identity, _, err = readDownloadIdentity(s, job)
		return err
	})
	if err != nil {
		return err
	}
	var location acquisitionLocation
	if refusal == nil && binding.Binding == "current" {
		location, err = a.client.acquisitionLocate(access.ctx, endpoint, identity, id)
		if err != nil {
			return err
		}
	}
	return access.write(func(w *api.Writing) error {
		if administrator {
			if err := w.RequireAcquisitionAdministrator(); err != nil {
				return err
			}
		}
		current, err := acquisitionJob(&w.Scope, id)
		if err != nil {
			return err
		}
		state := scanText(current, "state")
		if refusal != nil {
			_, err := w.Exec("UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND state IN ('downloading','validating','failed')", *refusal, id)
			return err
		}
		latest, err := readAcquisitionBinding(&w.Scope, id, endpoint)
		if err != nil {
			return err
		}
		if latest != binding {
			return api.Fail(409, latest.message())
		}
		if binding.Binding != "current" {
			message := binding.message()
			if scanText(current, "message") == message {
				return nil
			}
			return acquisitionUpdate(w, current, "", message, "", nil)
		}
		if currentIdentity, _, err := readDownloadIdentity(&w.Scope, current); err != nil {
			return err
		} else if identity != currentIdentity {
			return api.Fail(409, "The tracked downloader identity changed during review. Refresh before retrying.")
		}
		return applyAcquisitionLocation(w, current, identity, endpoint, location, state)
	})
}

func applyAcquisitionLocation(w *api.Writing, job media.Row, id downloadIdentity, endpoint downloadEndpoint, location acquisitionLocation, previous string) error {
	switch location.status {
	case "conflict":
		if previous == "imported" {
			return acquisitionUpdate(w, job, "", location.reason+" Imported files were left unchanged.", "", nil)
		}
		event := ""
		if previous != "failed" {
			event = "failed"
		}
		return acquisitionUpdate(w, job, "failed", location.reason+" Nothing was imported or resubmitted; review the downloader.", event, nil)
	case "truncated":
		return acquisitionUpdate(w, job, "", acquisitionTruncated+". Tracking continues without resubmission; import waits for the full v2 hash.", "", nil)
	case "absent":
		message := "The tracked torrent is absent from the downloader. No replacement was dispatched."
		if previous == "unknown" || previous == "submitting" {
			message = "The downloader has not confirmed this hash. The dispatch outcome remains unknown."
		}
		return acquisitionUpdate(w, job, "", message, "", nil)
	case "verified":
		if _, err := confirmAcquisitionIdentity(w, job, id, endpoint, location.torrent); err != nil {
			return err
		}
	}
	t := location.torrent
	state, event, message := "downloading", "downloading", "Downloader state: "+t.state+"."
	switch {
	case previous == "imported":
		state, message = "imported", "Files imported. Existing downloader seeding rules remain in effect."
	case t.failed:
		state, event = "failed", "failed"
	case t.complete:
		state, event = "validating", "validating"
		message = "Download complete. Review file-to-title/episode mapping and audio before import."
	}
	if t.failed {
		message = "The downloader reports missing files or an error."
	}
	if previous == state {
		event = ""
	}
	return acquisitionUpdate(w, job, state, message, event, t.progress)
}

func (a *acquisitionRoutes) refreshTitles(r *api.Request, ids []string) error {
	if len(a.missing()) != 0 || r.Profile.AccountID == api.DemoHousehold || len(ids) == 0 {
		return nil
	}
	unique := []string{}
	for _, id := range ids {
		if !slices.Contains(unique, id) {
			unique = append(unique, id)
		}
		if len(unique) == 100 {
			break
		}
	}
	list, err := jsjson.Marshal(unique)
	if err != nil {
		return err
	}
	var jobs []string
	err = r.Read(func(s *api.Scope) error {
		rows, err := scanAll(s, `SELECT j.id,j.title_id,t.age_rating FROM download_jobs j JOIN titles t ON t.id=j.title_id
			WHERE j.title_id IN (SELECT value FROM json_each(?)) AND j.state NOT IN ('imported','failed')
			ORDER BY j.updated_at LIMIT 10`, string(list))
		if err != nil {
			return err
		}
		for _, row := range rows {
			can, err := s.Visible(row["title_id"].JS(), row["age_rating"])
			if err != nil {
				return err
			}
			if can {
				jobs = append(jobs, scanText(row, "id"))
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	var wait sync.WaitGroup
	for _, id := range jobs {
		wait.Go(func() { a.refreshOne(r, id) })
	}
	wait.Wait()
	return nil
}

func (a *acquisitionRoutes) refreshOne(r *api.Request, id string) {
	now := time.Now()
	a.mu.Lock()
	if old := a.refreshing[id]; old.until.After(now) {
		a.mu.Unlock()
		select {
		case <-old.pending:
		case <-r.Context().Done():
		}
		return
	}
	if len(a.refreshing) > 500 {
		for key, old := range a.refreshing {
			if old.until.Before(now) {
				delete(a.refreshing, key)
			}
		}
	}
	pending := make(chan struct{})
	a.refreshing[id] = downloadRefresh{now.Add(10 * time.Second), pending}
	a.mu.Unlock()
	defer close(pending)
	if err := a.reconcile(acquisitionRequest(r), id, false); err != nil {
		_ = r.Write(func(w *api.Writing) error {
			if _, err := acquisitionJob(&w.Scope, id); err != nil {
				return err
			}
			_, err := w.Exec("UPDATE download_jobs SET message=? WHERE id=?", "Status refresh failed. Last known download state is retained.", id)
			return err
		})
	}
}

type acquisitionPayload struct {
	torrent  completedTorrent
	files    []completedPayloadFile
	root     string
	identity downloadIdentity
}

func (a *acquisitionRoutes) payload(access acquisitionAccess, id string) (acquisitionPayload, error) {
	var out acquisitionPayload
	var dest *AcquisitionUpgradeDestination
	target, err := a.client.endpoint()
	if err != nil {
		return out, err
	}
	err = access.read(func(s *api.Scope) error {
		job, err := acquisitionJob(s, id)
		if err != nil {
			return err
		}
		if err := requireAcquisitionBinding(s, id, target); err != nil {
			return err
		}
		dest, err = a.upgradeDestination(s, id)
		if err != nil {
			return err
		}
		out.identity, _, err = readDownloadIdentity(s, job)
		return err
	})
	if err != nil {
		return out, err
	}
	location, err := a.client.acquisitionLocate(access.ctx, target, out.identity, id)
	if err != nil {
		return out, err
	}
	switch location.status {
	case "verified":
	case "conflict":
		return out, api.Fail(409, location.reason)
	case "truncated":
		return out, api.Fail(409, "The downloader has not confirmed the full v2 identity of this payload.")
	default:
		return out, api.Fail(409, "The downloader has not confirmed this payload.")
	}
	out.torrent = location.torrent
	expected := out.identity
	err = access.write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		job, err := acquisitionJob(&w.Scope, id)
		if err != nil {
			return err
		}
		out.identity, err = confirmAcquisitionIdentity(w, job, expected, target, location.torrent)
		return err
	})
	if err != nil {
		return out, err
	}
	out.root, err = filepath.EvalSymlinks(a.env.Media.DownloadRoot)
	if err == nil {
		out.root, err = filepath.Abs(out.root)
	}
	if err != nil {
		return out, api.Fail(409, "The local download root is unavailable.")
	}
	remote := a.downloadSavePath()
	if dest != nil {
		child, err := filepath.EvalSymlinks(dest.LocalPath)
		if err != nil {
			return out, api.Fail(409, "The reviewed upgrade destination is unavailable. Nothing was imported.")
		}
		info, err := os.Stat(child)
		rel, relErr := filepath.Rel(out.root, child)
		device, inode := acquisitionPhysical(info)
		if err != nil || relErr != nil || child != dest.LocalPath || rel == "." || strings.HasPrefix(rel, "..") || !info.IsDir() ||
			strconv.FormatUint(device, 10) != dest.Device || strconv.FormatUint(inode, 10) != dest.Inode {
			return out, api.Fail(409, "The reviewed upgrade destination changed. Nothing was imported.")
		}
		out.root, remote = child, dest.ClientPath
	}
	if preferredDownloadDir(out.torrent.savePath) != preferredDownloadDir(remote) {
		message := "This torrent save path does not match the configured local/download-client mapping. Its files were not moved."
		if dest != nil {
			message = "The downloader did not keep this upgrade in its reviewed destination, so it cannot be imported or promoted. Its files were not moved."
		}
		return out, api.Fail(409, message)
	}
	out.files, err = a.client.files(access.ctx, target, out.torrent)
	out.files = out.files[:min(5000, len(out.files))]
	return out, err
}

func (a *acquisitionRoutes) downloadSavePath() string {
	if a.env.Media.DownloadClientPath != "" {
		return a.env.Media.DownloadClientPath
	}
	return a.env.Media.DownloadRoot
}

func (a *acquisitionRoutes) details(r *api.Request) (api.Response, error) {
	out, err := a.downloadDetails(acquisitionRequest(r), r.Param("job"))
	return api.JSON(out), err
}

func (a *acquisitionRoutes) downloadDetails(access acquisitionAccess, id string) (*jsjson.Object, error) {
	var original media.Row
	err := access.read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		var err error
		original, err = acquisitionJob(s, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	payload, err := a.payload(access, id)
	if err != nil {
		return nil, err
	}
	var out *jsjson.Object
	err = access.read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		title, _, err := acquisitionTitle(s, scanText(original, "title_id"))
		if err != nil {
			return err
		}
		out, err = a.jobDTO(s, original)
		if err != nil {
			return err
		}
		policy, err := jsjson.Parse(scanText(original, "policy"))
		if err != nil {
			return api.ErrUnproven
		}
		files := []*jsjson.Object{}
		for _, file := range payload.files {
			if !sourceVideoSuffix.MatchString(file.Name) {
				continue
			}
			data := jsjson.NewObject()
			data.Set("index", float64(file.Index))
			data.Set("name", acquisitionSubstring(file.Name, 500))
			data.Set("size", file.Size)
			data.Set("complete", file.Complete)
			data.Set("selected", file.Selected)
			if scanText(title, "kind") == "series" {
				match, _, err := matchAcquisitionFile(s, scanText(title, "id"), vod.Optional(policy, "release"), file.Name)
				if err != nil {
					return err
				}
				data.Set("suggestedEpisodeId", vod.Optional(match, "episodeId"))
				data.Set("matchingMessage", vod.Optional(match, "message"))
			}
			paths, err := scanAll(s, "SELECT f.path FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=? AND d.file_index=? AND f.present=1", id, file.Index)
			if err != nil {
				return err
			}
			imported := false
			for _, row := range paths {
				if _, err := os.Stat(scanText(row, "path")); err == nil {
					imported = true
				}
			}
			data.Set("imported", imported)
			files = append(files, data)
		}
		out.Set("files", files)
		return nil
	})
	return out, err
}
