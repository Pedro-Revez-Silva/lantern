package routes

import (
	"regexp"
	"strconv"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

var downloadVideo = regexp.MustCompile(`(?i)\.(?:mkv|mp4|m4v|webm|mov)$`)

const downloadReviewMismatch = "This review does not match. Review the ranges again."

func downloadConfirmation(s *api.Scope, id, digest string) (media.Row, error) {
	if err := combinedAdmin(s); err != nil {
		return nil, err
	}
	row, err := combinedDownloadReviewRow(s, id)
	if err != nil {
		return nil, err
	}
	switch {
	case row == nil:
		return nil, api.Fail(404, downloadReviewUnavailable)
	case !jsEqual(row["digest"], digest):
		return nil, api.Fail(409, downloadReviewMismatch)
	case row["confirmed_at"].IsNull() && api.Number(row["expires_at"].JS()) <= float64(s.Now()):
		return nil, api.Fail(409, "This review expired. Review the ranges again.")
	default:
		return row, nil
	}
}

func (d combinedDownloadAdmin) confirm(r *api.Request) (api.Response, error) {
	if err := combinedDownloadPrelude(r); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, []api.Field{
		{Name: "digest", Check: api.Text(api.Matches(bindingDigest))},
		{Name: "acknowledge", Check: func(v any) (any, bool) { return v, v == true }},
	})
	if err != nil {
		return api.Response{}, err
	}
	id, digest := combinedDownloadParts(combinedDownloadRequestPath(r))[1], input.text("digest")
	if !bindingPreviewID.MatchString(id) {
		return api.Response{}, api.Fail(404, downloadReviewUnavailable)
	}
	read := func() (media.Row, error) {
		var row media.Row
		err := r.Read(func(s *api.Scope) error {
			var err error
			row, err = downloadConfirmation(s, id, digest)
			return err
		})
		return row, err
	}
	initial, err := read()
	if err != nil {
		return api.Response{}, err
	}
	if !initial["confirmed_at"].IsNull() {
		return d.confirmationReceipt(r, scanText(initial, "set_id"), true)
	}
	proof, err := readDownloadProof(initial)
	if err != nil {
		return api.Response{}, err
	}
	claim, err := r.AcquireClaim(r.Context(), "import", []api.ClaimResource{proof.scope()}, combinedAdmin)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	current, err := read()
	if err != nil {
		return api.Response{}, err
	}
	if !current["confirmed_at"].IsNull() {
		return d.confirmationReceipt(r, scanText(current, "set_id"), true)
	}
	latest, files, err := d.proveSource(r, proof.JobID, proof.File.Index)
	if err != nil {
		if row, _ := read(); !row["confirmed_at"].IsNull() {
			return d.confirmationReceipt(r, scanText(row, "set_id"), true)
		}
		return api.Response{}, err
	}
	if latest.digest() != proof.digest() {
		return api.Response{}, api.Fail(409, downloadChanged)
	}
	var setID string
	var replayed bool
	err = r.Write(func(w *api.Writing) error {
		row, err := downloadConfirmation(&w.Scope, id, digest)
		if err != nil {
			return err
		}
		if !row["confirmed_at"].IsNull() {
			setID, replayed = scanText(row, "set_id"), true
			return nil
		}
		staged, err := readDownloadProof(row)
		if err != nil {
			return err
		}
		if staged.scope() != proof.scope() || staged.digest() != proof.digest() || scanText(row, "path") != staged.Path {
			return api.Fail(409, bindingLostSource)
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		stat, data, err := d.verifyConfirmation(&w.Scope, row, staged)
		if err != nil {
			return err
		}
		setID, err = saveDownloadImport(w, row, staged, stat, data, files)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return d.confirmationReceipt(r, setID, replayed)
}

func (d combinedDownloadAdmin) verifyConfirmation(s *api.Scope, row media.Row, proof downloadProof) (syscall.Stat_t, downloadReviewData, error) {
	_, stat, err := d.verifyLocal(s, proof)
	if err != nil {
		return stat, downloadReviewData{}, err
	}
	data, err := readDownloadData[downloadReviewData](row)
	if err != nil {
		return stat, data, err
	}
	ids := data.combined().episodes()
	title, episodes, err := downloadTargets(s, proof, ids)
	if err != nil {
		return stat, data, err
	}
	if title["id"].JS() != data.Title.ID || title["name"].JS() != data.Title.Name {
		return stat, data, api.Fail(409, "The title changed since this review. Review the ranges again.")
	}
	for i, episode := range episodes {
		if data.Ranges[i].Episode != episode {
			return stat, data, api.Fail(409, "An episode changed since this review. Review the ranges again.")
		}
	}
	if err := d.unwatched(s, proof, ids); err != nil {
		return stat, data, err
	}
	if combinedTimelineDigest(data.Timeline) != data.TimelineDigest || !data.combined().validFrames() {
		return stat, data, api.Fail(409, downloadReviewMismatch)
	}
	return stat, data, nil
}

func (d combinedDownloadAdmin) confirmationReceipt(r *api.Request, setID string, replayed bool) (api.Response, error) {
	var receipt combinedDownloadedReceipt
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		var err error
		receipt, err = d.downloadReceipt(s, setID, replayed)
		return downloadReceiptError(err)
	})
	return combinedDownloadJSON(receipt), err
}

type importedDownloadRange struct {
	EpisodeID string `json:"episodeId"`
	First     int    `json:"firstFrame"`
	End       int    `json:"endFrame"`
}

func saveDownloadImport(w *api.Writing, row media.Row, proof downloadProof, stat syscall.Stat_t, data downloadReviewData, files []completedPayloadFile) (string, error) {
	fileID, importID, now := proof.id(), randomID(), w.Now()
	mime := scanMIME[scanExtension(proof.Path)]
	if mime == "" {
		mime = "video/mp4"
	}
	if _, err := w.Exec(`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
		VALUES (?,?,NULL,?,?,?,?,1,'download',NULL)`, fileID, proof.TitleID, proof.Path, mime, data.Timeline.Duration, strconv.Itoa(data.Media.Height)+"p"); err != nil {
		return "", err
	}
	identity := proof.Identity
	if _, err := w.Exec(`INSERT OR IGNORE INTO catalogued_file_identities (file_id,path,device,inode,size,mtime)
		VALUES (?,?,?,?,?,?)`, fileID, proof.Path, identity.Device, identity.Inode, identity.Size, identity.Mtime); err != nil {
		return "", err
	}
	eligibility, err := jsjson.Marshal(struct {
		PreviouslyCatalogued bool `json:"previouslyCatalogued"`
		Download             struct {
			JobID string `json:"jobId"`
			Index int    `json:"fileIndex"`
		} `json:"download"`
		Links           int  `json:"links"`
		EpisodesWatched bool `json:"episodesWatched"`
		Sidecars        int  `json:"sidecars"`
		ReviewedAt      any  `json:"reviewedAt"`
	}{Download: struct {
		JobID string `json:"jobId"`
		Index int    `json:"fileIndex"`
	}{proof.JobID, proof.File.Index}, Links: 1, ReviewedAt: row["created_at"].JS()})
	if err != nil {
		return "", err
	}
	source := combinedSource{row: row, stat: stat, library: media.Library{ID: "download-origin:" + importID}, fileID: fileID}
	setID, err := saveCombinedSet(w, source, row, proof.Root.Digest, data.combined(), eligibility, now)
	if err != nil {
		return "", err
	}
	if _, err := w.Exec(`INSERT INTO combined_download_imports
		(id,set_id,file_id,job_id,file_index,preview_id,review_digest,title_id,path,device,inode,size,mtime,root_digest,proof,proof_digest,evidence,actor_id,actor_account_id,at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, importID, setID, fileID, proof.JobID, proof.File.Index, row["id"].JS(),
		row["digest"].JS(), proof.TitleID, proof.Path, identity.Device, identity.Inode, identity.Size, identity.Mtime, proof.Root.Digest,
		row["proof"].JS(), row["proof_digest"].JS(), data.Evidence, w.Profile.ID, w.Profile.AccountID, now); err != nil {
		return "", err
	}
	if _, err := w.Exec(`INSERT INTO download_files (job_id,file_index,file_id,evidence,verified_by)
		VALUES (?,?,?,?,?)`, proof.JobID, proof.File.Index, fileID, data.Evidence, w.Profile.ID); err != nil {
		return "", err
	}
	if err := saveDownloadImportAudit(w, row, proof, data, setID, importID); err != nil {
		return "", err
	}
	if err := finishImportedDownload(w, proof.JobID, files); err != nil {
		return "", err
	}
	_, err = w.Exec("UPDATE combined_download_staging SET confirmed_at=?,set_id=? WHERE id=?", now, setID, row["id"].JS())
	return setID, err
}

func saveDownloadImportAudit(w *api.Writing, row media.Row, proof downloadProof, data downloadReviewData, setID, importID string) error {
	ranges := make([]importedDownloadRange, 0, len(data.Ranges))
	for _, span := range data.Ranges {
		ranges = append(ranges, importedDownloadRange{span.Episode.ID, span.First, span.End})
	}
	var audio any = "operator evidence"
	if data.Media.Proof == "tags" {
		audio = data.Media.Tags
	}
	details, err := jsjson.Marshal(struct {
		Index    int                     `json:"index"`
		FileID   string                  `json:"fileId"`
		SetID    string                  `json:"setId"`
		ImportID string                  `json:"importId"`
		ReviewID any                     `json:"reviewId"`
		Ranges   []importedDownloadRange `json:"ranges"`
		Evidence string                  `json:"evidence"`
		Audio    any                     `json:"audio"`
		Quality  int                     `json:"quality"`
		Policy   string                  `json:"policy"`
		Torrent  struct {
			V1 *string `json:"v1"`
			V2 *string `json:"v2"`
		} `json:"torrent"`
	}{proof.File.Index, proof.id(), setID, importID, row["id"].JS(), ranges, data.Evidence, audio, data.Media.Height,
		proof.Signature, struct {
			V1 *string `json:"v1"`
			V2 *string `json:"v2"`
		}{proof.Torrent.V1, proof.Torrent.V2}})
	if err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO acquisition_audit (id,job_id,actor_id,action,details)
		VALUES (?,?,?,?,?)`, randomID(), proof.JobID, w.Profile.ID, "combined-file-import", string(details))
	return err
}

func finishImportedDownload(w *api.Writing, jobID string, files []completedPayloadFile) error {
	state, message := "validating", "Some files are imported. Review the remaining media files."
	videos, imported := 0, 0
	for _, file := range files {
		if !file.Selected || !downloadVideo.MatchString(file.Name) {
			continue
		}
		videos++
		row, err := firstRow(w, "SELECT 1 FROM download_files WHERE job_id=? AND file_index=?", jobID, file.Index)
		if err != nil {
			return err
		}
		if row != nil {
			imported++
		}
	}
	if videos > 0 && imported == videos {
		state, message = "imported", "Media files imported. Subtitle verification remains pending; no audio tracks or seeding settings were changed."
	}
	_, err := w.Exec("UPDATE download_jobs SET state=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='validating'", state, message, jobID)
	return err
}
