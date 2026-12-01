package routes

import (
	"errors"
	"net/http"
	"net/url"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const combinedDownloadPath = "manage/combined-downloads"
const downloadReviewUnavailable = "This review is unavailable. Review the ranges again."
const downloadExpiredGraceMS = 60000

var combinedDownloadTables = []store.Table{
	{Name: "combined_download_staging", Columns: []string{"id", "kind", "profile_id", "account_id", "confirmed_at", "expires_at", "set_id"}},
	{Name: "combined_download_imports", Columns: []string{"id", "set_id", "preview_id", "review_digest", "job_id", "file_index", "actor_id", "actor_account_id"}},
	{Name: "download_jobs", Columns: []string{"id", "state", "scope", "policy", "info_hash", "release_title", "updated_at"}},
	{Name: "download_files", Columns: []string{"job_id", "file_index", "file_id", "evidence", "verified_by"}},
	{Name: "acquisition_policies", Columns: []string{"title_id", "audio_mode", "original_language", "min_height", "max_height", "note"}},
	{Name: "acquisition_torrent_identities", Columns: []string{"job_id", "v1", "v2", "complete", "claims", "downloader_id", "confirmed", "provenance"}},
	{Name: "acquisition_downloader_bindings", Columns: []string{"job_id", "backend", "endpoint", "origin"}},
	{Name: "acquisition_audit", Columns: []string{"id", "job_id", "actor_id", "action", "details"}},
}

type combinedDownloadAdmin struct {
	combined *combinedRoutes
	client   *completedDownloader
}

func combinedDownloadParts(path string) []string {
	var parts []string
	for _, segment := range strings.Split(strings.TrimPrefix(path, combinedDownloadPath), "/") {
		if segment == "" {
			continue
		}
		text, err := url.PathUnescape(segment)
		if err != nil || jsstring.Length(text) > 100 {
			return nil
		}
		parts = append(parts, text)
	}
	return parts
}

func combinedDownloadRequestPath(r *api.Request) string {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	return path
}

func (d combinedDownloadAdmin) routes(standalone bool) []api.Route {
	var routes []api.Route
	if standalone {
		routes = append(routes, api.Route{Group: CombinedReviewGroup, Method: http.MethodGet,
			Path: combinedDownloadPath + "/titles/:title/jobs", Handle: d.completedJobs})
	}
	return append(routes, []api.Route{
		{Group: CombinedReviewGroup, Method: http.MethodGet, Path: combinedDownloadPath + "/*",
			Tables: combinedDownloadTables, Where: func(path string) bool {
				parts := combinedDownloadParts(path)
				return len(parts) == 4 && parts[0] == "jobs" && parts[2] == "candidates"
			}, Handle: d.inspect},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: combinedDownloadPath + "/*",
			Where: func(path string) bool {
				parts := combinedDownloadParts(path)
				return len(parts) == 1 && parts[0] == "reviews"
			}, Handle: d.preview},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: combinedDownloadPath + "/*",
			Where: func(path string) bool {
				parts := combinedDownloadParts(path)
				return len(parts) == 3 && parts[0] == "reviews" && parts[2] == "confirm"
			}, Handle: d.confirm},
		{Group: CombinedReviewGroup, Method: http.MethodGet, Path: combinedDownloadPath + "/*",
			Where: func(path string) bool {
				parts := combinedDownloadParts(path)
				return len(parts) == 2 && parts[0] == "reviews"
			}, Handle: d.status},
		{Group: CombinedReviewGroup, Method: http.MethodPost, Path: combinedDownloadPath + "/*",
			Where: func(path string) bool {
				parts := combinedDownloadParts(path)
				return len(parts) == 3 && parts[0] == "reviews" && parts[2] == "cancel"
			}, Handle: d.cancel},
		{Group: CombinedReviewGroup, Method: "*", Path: combinedDownloadPath + "/*",
			Handle: func(r *api.Request) (api.Response, error) {
				if err := combinedDownloadPrelude(r); err != nil {
					return api.Response{}, err
				}
				return api.Response{}, api.Fail(404, "Unknown combined download endpoint.")
			}},
	}...)
}

func combinedDownloadRate(r *api.Request) error {
	bucket, maximum := "write", 30
	if r.HTTP.Method == http.MethodGet {
		bucket, maximum = "read", 120
		if strings.Contains(combinedDownloadRequestPath(r), "/candidates/") {
			bucket, maximum = "inspect", 20
		}
	}
	return r.RateLimit("combined-downloads:"+bucket+":"+r.Device, maximum)
}

func combinedDownloadPrelude(r *api.Request) error {
	if err := combinedDownloadRate(r); err != nil {
		return err
	}
	if err := r.Read(combinedAdmin); err != nil {
		return err
	}
	if len(r.SearchPairs()) != 0 {
		return api.Fail(400, "Combined download review routes take no query parameters.")
	}
	return nil
}

type combinedDownloadedReceipt struct {
	combinedReceipt
	ImportID     any `json:"importId"`
	ReviewID     any `json:"reviewId"`
	ReviewDigest any `json:"reviewDigest"`
	JobID        any `json:"jobId"`
	FileIndex    any `json:"fileIndex"`
	JobState     any `json:"jobState"`
}

func (d combinedDownloadAdmin) downloadReceipt(s *api.Scope, setID string, replayed bool) (combinedDownloadedReceipt, error) {
	result, err := d.combined.registrationReceipt(s, setID, replayed)
	if err != nil {
		return combinedDownloadedReceipt{}, err
	}
	record, err := firstRow(s, "SELECT * FROM combined_download_imports WHERE set_id=?", setID)
	if err != nil {
		return combinedDownloadedReceipt{}, err
	}
	if record == nil {
		return combinedDownloadedReceipt{}, api.ErrUnproven
	}
	job, err := firstRow(s, "SELECT state FROM download_jobs WHERE id=?", record["job_id"].JS())
	if err != nil {
		return combinedDownloadedReceipt{}, err
	}
	return combinedDownloadedReceipt{result, record["id"].JS(), record["preview_id"].JS(), record["review_digest"].JS(),
		record["job_id"].JS(), record["file_index"].JS(), job["state"].JS()}, nil
}

type combinedDownloadStatusDTO struct {
	ID      string                     `json:"id"`
	State   string                     `json:"state"`
	Receipt *combinedDownloadedReceipt `json:"receipt"`
}

func combinedDownloadReviewRow(s *api.Scope, id string) (media.Row, error) {
	return firstRow(s, `SELECT * FROM combined_download_staging
		WHERE id=? AND kind='preview' AND profile_id=? AND account_id=?`, id, s.Profile.ID, s.Profile.AccountID)
}

func (d combinedDownloadAdmin) status(r *api.Request) (api.Response, error) {
	if err := combinedDownloadPrelude(r); err != nil {
		return api.Response{}, err
	}
	id := combinedDownloadParts(combinedDownloadRequestPath(r))[1]
	body := combinedDownloadStatusDTO{ID: id, State: "absent"}
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		if !bindingPreviewID.MatchString(id) {
			return api.Fail(404, downloadReviewUnavailable)
		}
		row, err := combinedDownloadReviewRow(s, id)
		if err != nil {
			return err
		}
		record, err := firstRow(s, `SELECT set_id FROM combined_download_imports
			WHERE preview_id=? AND actor_id=? AND actor_account_id=?`, id, s.Profile.ID, s.Profile.AccountID)
		if err != nil {
			return err
		}
		setID := scanText(record, "set_id")
		if !row["confirmed_at"].IsNull() && !row["set_id"].IsNull() {
			setID = scanText(row, "set_id")
		}
		if setID != "" {
			receipt, err := d.downloadReceipt(s, setID, true)
			if err != nil {
				return downloadReceiptError(err)
			}
			body.State, body.Receipt = "confirmed", &receipt
		} else if row != nil {
			body.State = "pending"
			if float64(s.Now()) >= api.Number(row["expires_at"].JS())+downloadExpiredGraceMS {
				body.State = "expired"
			}
		}
		return nil
	})
	return combinedDownloadJSON(body), err
}

func (d combinedDownloadAdmin) cancel(r *api.Request) (api.Response, error) {
	if err := combinedDownloadPrelude(r); err != nil {
		return api.Response{}, err
	}
	if _, err := shaped(r, true, nil); err != nil {
		return api.Response{}, err
	}
	id := combinedDownloadParts(combinedDownloadRequestPath(r))[1]
	err := r.Write(func(w *api.Writing) error {
		if err := combinedAdmin(&w.Scope); err != nil {
			return err
		}
		if !bindingPreviewID.MatchString(id) {
			return api.Fail(404, downloadReviewUnavailable)
		}
		_, err := w.Exec(`DELETE FROM combined_download_staging WHERE id=? AND kind='preview'
			AND profile_id=? AND account_id=? AND confirmed_at IS NULL`, id, w.Profile.ID, w.Profile.AccountID)
		return err
	})
	return combinedDownloadJSON(struct {
		OK bool `json:"ok"`
	}{true}), err
}

func combinedDownloadJSON(body any) api.Response {
	response := api.JSON(body)
	response.CacheControl = "private, no-store"
	return response
}

func downloadReceiptError(err error) error {
	var failure *api.Error
	if errors.As(err, &failure) && failure.Status == http.StatusNotFound {
		return api.Fail(404, downloadReviewUnavailable)
	}
	return err
}
