package routes

import (
	"errors"
	"math"
	"net/http"
	"strings"
	"sync"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	RecordingCleanupGroup    = "recording-cleanup"
	recordingLifecyclePath   = "manage/recording-lifecycle"
	recordingCleanupRefusal  = "Recording media actions require an unrestricted native server administrator."
	recordingCleanupFields   = "Check the recording media action fields."
	recordingCleanupReviewMs = 10 * 60 * 1000
)

type recordingCleanup struct {
	media             media.Options
	root              string
	viewers           *viewerRegistry
	mu                sync.Mutex
	cutover           <-chan struct{}
	observed          int64
	retentionPause    retentionPause
	orphanPurgePause  retentionPause
	orphanPause       retentionPause
	purgeRuns         map[string]bool
	purgeHelper       string
	purgeRunner       *mediaproc.Runner
	purgeJournalAhead bool
	retentionWake     chan struct{}
	browses           orphanBrowses
}

func (c *recordingCleanup) routes() []api.Route {
	return []api.Route{
		{
			Group: RecordingCleanupGroup, Method: "*", Path: recordingLifecyclePath + "/*",
			NotReady: "recording cleanup awaits review", StartupOnly: true,
			Tables: append([]store.Table{
				{Name: "recording_lifecycle_policy", Columns: []string{"state", "revision", "profile_id", "account_id", "reason", "updated_at"}},
				{Name: "recording_lifecycle_policy_events", Columns: []string{"id", "revision", "state"}},
				{Name: "recording_lifecycle_policy_previews", Columns: []string{"id", "action", "revision", "expires_at", "confirmed_at"}},
				{Name: "recording_lifecycle_reviews", Columns: []string{"id", "snapshot", "confirmed_at", "operation_id"}},
				{Name: "recording_lifecycle_metadata_claims", Columns: []string{"claim_id", "owner", "resources"}},
				{Name: "recording_lifecycle_operations", Columns: []string{"id", "review_id", "action"}},
				{Name: "recording_lifecycle_operation_items", Columns: []string{"operation_id", "recording_id", "state", "revision"}},
				{Name: "recording_lifecycle_audit", Columns: []string{"id", "operation_id", "recording_id"}},
				{Name: "dvr_recording_media", Columns: []string{"recording_id", "state", "operation_id", "revision", "updated_at"}},
			}, api.ClaimTables...),
			Handle: c.lifecycle,
		},
		c.retentionRoute(),
		{Group: RecordingCleanupGroup, Method: "*", Path: recordingPurgePath + "/*",
			NotReady: "recording cleanup awaits review", StartupOnly: true, Handle: c.purgeHTTP},
		{Group: RecordingCleanupGroup, Method: "*", Path: orphanPurgePath + "/*",
			NotReady: "recording cleanup awaits review", StartupOnly: true, Handle: c.orphanPurgeHTTP},
		c.orphanRoute(http.MethodGet, orphanCandidatesPath, c.orphanCandidates),
		c.orphanRoute(http.MethodGet, "manage/recording-orphans/status", c.orphanStatus),
		c.orphanRoute(http.MethodGet, orphanOperationsPath, c.orphanOperations),
		c.orphanRoute(http.MethodGet, orphanOperationsPath+"/:operation", c.orphanOperations),
		c.orphanRoute(http.MethodPost, orphanPolicyPath, c.previewOrphanPolicy),
		c.orphanRoute(http.MethodPost, orphanPolicyPath+"/:review/confirm", c.confirmOrphanPolicy),
		c.orphanRoute(http.MethodPost, orphanStagePath, c.previewOrphanStage),
		c.orphanRoute(http.MethodPost, orphanStagePath+"/:review/confirm", c.confirmOrphanStage),
		c.orphanRoute(http.MethodPost, orphanRecoveryPath, c.previewOrphanRecover),
		c.orphanRoute(http.MethodPost, orphanRecoveryPath+"/:review/confirm", c.confirmOrphanRecover),
		c.orphanRoute(http.MethodPost, orphanReconcilePath, c.previewOrphanReconcile),
		c.orphanRoute(http.MethodPost, orphanReconcilePath+"/:review/confirm", c.confirmOrphanReconcile),
		c.orphanRoute("*", "manage/recording-orphans/*", func(*api.Request) (api.Response, error) {
			return api.Response{}, api.Fail(http.StatusNotFound, "Unknown orphan media endpoint.")
		}),
	}
}

func recordingAdmin(s *api.Scope) error {
	return cleanupAdministrator(s, recordingCleanupRefusal)
}

func cleanupAdministrator(s *api.Scope, refusal string) error {
	if s.Profile.AgeLimit != nil || s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, refusal)
	}
	_, err := s.RequireNonDemoAdministrator()
	var denied *api.Error
	if errors.As(err, &denied) && denied.Status == 403 {
		return api.Fail(403, refusal)
	}
	return err
}

func (c *recordingCleanup) lifecycle(r *api.Request) (response api.Response, err error) {
	defer func() {
		if err == nil {
			response.CacheControl = "private, no-store"
		}
	}()
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	method := r.HTTP.Method
	key, limit := "recording-lifecycle:write:", 20
	if method == http.MethodGet {
		key, limit = "recording-lifecycle:read:", 120
	}
	if err := r.RateLimit(key+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	defer c.observeLifecyclePause(r)
	if err := r.Read(recordingAdmin); err != nil {
		return api.Response{}, err
	}
	if strings.Trim(r.HTTP.URL.RawQuery, "&") != "" {
		return api.Response{}, api.Fail(400, "Recording media requests take no query parameters.")
	}
	parts := strings.Split(strings.TrimPrefix(path, recordingLifecyclePath+"/"), "/")
	if method == http.MethodGet {
		switch {
		case len(parts) == 1 && parts[0] == "status":
			return c.lifecycleStatus(r)
		case len(parts) == 2 && parts[0] == "recordings" && fileeffects.ValidID(parts[1]):
			return c.lifecycleRecording(r, parts[1])
		case len(parts) == 2 && parts[0] == "operations" && fileeffects.ValidID(parts[1]):
			return lifecycleOperation(r, parts[1])
		}
	}
	if method == http.MethodPost && len(parts) >= 1 {
		action := ""
		switch parts[0] {
		case "policy-previews":
			action = "policy"
		case "hide-previews":
			action = "hide"
		case "recovery-previews":
			action = "recover"
		}
		if action != "" && (len(parts) == 1 || len(parts) == 3 && fileeffects.ValidID(parts[1]) && parts[2] == "confirm") {
			input, err := r.ReadStrictJSON(recordingCleanupFields)
			if err != nil {
				return api.Response{}, err
			}
			if err := r.Read(recordingAdmin); err != nil {
				return api.Response{}, err
			}
			if len(parts) == 1 {
				if action == "policy" {
					return c.previewLifecyclePolicy(r, input)
				}
				return c.previewLifecycleReview(r, action, input)
			}
			digest, err := cleanupConfirmDigest(input)
			if err != nil {
				return api.Response{}, err
			}
			if action == "policy" {
				return c.confirmLifecyclePolicy(r, parts[1], digest)
			}
			return c.confirmLifecycleReview(r, action, parts[1], digest)
		}
	}
	return api.Response{}, api.Fail(404, "Unknown recording media endpoint.")
}

func cleanupConfirmDigest(input any) (string, error) {
	obj, ok := input.(*jsjson.Object)
	if !ok || obj.Len() != 2 || cleanupField(obj, "acknowledge") != true {
		return "", api.Fail(400, recordingCleanupFields)
	}
	digest, ok := cleanupField(obj, "digest").(string)
	if !ok || !fileeffects.ValidHash(digest) {
		return "", api.Fail(400, recordingCleanupFields)
	}
	return digest, nil
}

func cleanupField(obj *jsjson.Object, key string) any {
	value, _ := obj.Get(key)
	return value
}

func cleanupRevision(value any) (int64, bool) {
	number, ok := value.(float64)
	if !ok || number < 0 || number > 9007199254740991 || math.Trunc(number) != number {
		return 0, false
	}
	return int64(number), true
}

func cleanupIdentity(value any) (string, bool) {
	text, ok := value.(string)
	return text, ok && fileeffects.ValidID(text)
}

func cleanupNote(value any) (string, bool) {
	if value == nil {
		return "", false
	}
	note, ok := value.(string)
	return jsstring.Trim(note), ok && jsstring.CodePoints(note) <= 1000
}

func cleanupDigest(value any) (string, error) {
	data, err := jsjson.Marshal(value)
	if err != nil {
		return "", err
	}
	return fileeffects.Digest(data), nil
}
