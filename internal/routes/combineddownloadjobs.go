package routes

import (
	"errors"
	"net/http"
	"strconv"

	"lantern/internal/api"
)

type completedDownloadJob struct {
	ID    string                  `json:"id"`
	Name  string                  `json:"name"`
	Files []completedDownloadFile `json:"files"`
}

type completedDownloadFile struct {
	Index int    `json:"index"`
	Name  string `json:"name"`
	Size  int64  `json:"size"`
}

func (d combinedDownloadAdmin) completedJobs(r *api.Request) (api.Response, error) {
	if err := combinedDownloadPrelude(r); err != nil {
		return api.Response{}, err
	}
	titleID := r.Param("title")
	var ids []string
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		title, err := visibleCombinedTitle(s, titleID)
		if err != nil {
			return err
		}
		if title == nil {
			return api.Fail(404, api.MessageTitleUnavailable)
		}
		if !jsEqual(title["kind"], "series") || d.combined.media.DownloadRoot == "" {
			return nil
		}
		rows, err := scanAll(s, "SELECT id FROM download_jobs WHERE title_id=? AND state='validating' ORDER BY created_at DESC,rowid DESC", titleID)
		if err != nil {
			return err
		}
		for _, row := range rows {
			ids = append(ids, scanText(row, "id"))
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	jobs := []completedDownloadJob{}
	if len(ids) == 0 {
		return combinedDownloadJSON(jobs), nil
	}
	endpoint, err := d.client.endpoint()
	if err != nil {
		return api.Response{}, err
	}
	root, err := d.root()
	if err != nil {
		return api.Response{}, err
	}
	for _, id := range ids {
		job, err := d.completedJob(r, titleID, id, endpoint, root)
		if errors.Is(err, errDownloadNotReviewable) {
			continue
		}
		if err != nil {
			return api.Response{}, err
		}
		if len(job.Files) != 0 {
			jobs = append(jobs, job)
		}
	}
	if err := r.Read(combinedAdmin); err != nil {
		return api.Response{}, err
	}
	return combinedDownloadJSON(jobs), nil
}

var errDownloadNotReviewable = errors.New("download has no reviewable candidate")

func (d combinedDownloadAdmin) completedJob(r *api.Request, titleID, jobID string, endpoint downloadEndpoint, root downloadProofRoot) (completedDownloadJob, error) {
	job := completedDownloadJob{ID: jobID}
	readState := func(s *api.Scope) (downloadJobState, downloadIdentity, error) {
		state, err := inspectDownloadJob(s, jobID)
		if err == nil && !jsEqual(state.job["title_id"], titleID) {
			err = api.Fail(404, downloadUnavailable)
		}
		if err == nil {
			_, err = downloadBinding(s, jobID, endpoint)
		}
		var identity downloadIdentity
		if err == nil {
			identity, _, err = readDownloadIdentity(s, state.job)
		}
		if missingDownloadCandidate(err) {
			err = errDownloadNotReviewable
		}
		return state, identity, err
	}
	var identity downloadIdentity
	err := r.Read(func(s *api.Scope) error {
		var err error
		_, identity, err = readState(s)
		return err
	})
	if err != nil {
		return job, err
	}
	torrent, err := d.client.locate(r.Context(), endpoint, identity, jobID)
	if missingDownloadCandidate(err) {
		return job, nil
	}
	if err != nil {
		return job, err
	}
	remote := d.combined.media.DownloadClientPath
	if remote == "" {
		remote = d.combined.media.DownloadRoot
	}
	if !torrent.complete || torrent.failed || preferredDownloadDir(torrent.savePath) != preferredDownloadDir(remote) {
		return job, nil
	}
	if !identity.complete &&
		(identity.v1 == "" && torrent.learned.v1 == "" || identity.v2 == "" && torrent.learned.v2 == "") {
		return job, nil
	}
	files, err := d.client.files(r.Context(), endpoint, torrent)
	if err != nil {
		return job, err
	}
	err = r.Read(func(s *api.Scope) error {
		state, current, err := readState(s)
		if err != nil {
			return err
		}
		if identity != current {
			return api.Fail(409, downloadChanged)
		}
		currentRoot, err := d.root()
		if err != nil {
			return err
		}
		if currentRoot != root {
			return api.Fail(409, downloadRootGone)
		}
		job.Name = scanText(state.job, "release_title")
		for _, file := range files {
			if _, valid := downloadIndex(strconv.Itoa(file.Index)); !valid || !file.Complete || !file.Selected {
				continue
			}
			path, stat, err := d.local(s, root, file.Name)
			switch {
			case missingDownloadCandidate(err):
				continue
			case err != nil:
				return err
			case stat.Size != file.Size:
				continue
			}
			proof := downloadProof{JobID: job.ID, File: downloadProofFile{Index: file.Index}, Path: path, Identity: downloadStoredIdentity(stat)}
			if err := d.sourceFree(s, proof); missingDownloadCandidate(err) {
				continue
			} else if err != nil {
				return err
			}
			job.Files = append(job.Files, completedDownloadFile{Index: file.Index, Name: file.Name, Size: file.Size})
		}
		return nil
	})
	return job, err
}

func missingDownloadCandidate(err error) bool {
	var known *api.Error
	return errors.Is(err, api.ErrUnproven) ||
		errors.As(err, &known) && (known.Status == http.StatusNotFound || known.Status == http.StatusConflict)
}
