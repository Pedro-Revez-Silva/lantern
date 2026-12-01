package routes

import (
	"net/http"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const LibraryCleanupGroup = "library-cleanup"

const (
	mediaKeepPath      = "manage/media-keep"
	mediaKeepFields    = "Check the keep scope and review fields and try again."
	mediaKeepReviewMS  = 600000
	mediaKeepRelease   = "Removing this protection does not remove media or viewing history. It may let a future, separately reviewed cleanup act on this scope and its recorded physical aliases. Other keep protections still apply. Unknown viewing history never proves inactivity."
	mediaKeepReview404 = "This protection review is unavailable."
)

type keepScope struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
}

type keepSelection struct {
	Scope            keepScope `json:"scope"`
	ExpectedRevision int64     `json:"expectedRevision"`
}

type keepRequest struct {
	keepSelection
	RequestID string `json:"requestId"`
	Note      string `json:"note"`
}

type keepReleaseRequest struct {
	keepSelection
	Note string `json:"note"`
}

func mediaKeepRoute(env recordingEnv) api.Route {
	return api.Route{
		Group: LibraryCleanupGroup, Method: "*", Path: mediaKeepPath + "/*",
		NotReady: "library cleanup awaits review", StartupOnly: true,
		Tables: []store.Table{
			{Name: "media_keep_current", Columns: []string{"scope", "scope_id", "kept", "revision", "change_id", "updated_at"}},
			{Name: "media_keep_changes", Columns: []string{"id", "request_id", "request_digest", "scope", "scope_id", "revision", "target", "snapshot_digest"}},
			{Name: "media_keep_previews", Columns: []string{"id", "profile_id", "account_id", "base_revision", "expires_at", "confirmed_at"}},
		},
		Handle: env.mediaKeep,
	}
}

func keepAdmin(s *api.Scope) error {
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, "Demo profiles cannot manage permanent media protections.")
	}
	_, err := s.RequireAdministrator()
	return err
}

func parseKeepScope(kind, id any) (keepScope, error) {
	action, _ := kind.(string)
	switch action {
	case "title", "episode", "file", "recording":
	default:
		return keepScope{}, api.Fail(400, mediaKeepFields)
	}
	key, ok := id.(string)
	if !ok || key == "" || jsstring.CodePoints(key) > 200 ||
		strings.ContainsFunc(key, func(c rune) bool { return c < 32 || c == 127 }) {
		return keepScope{}, api.Fail(400, mediaKeepFields)
	}
	return keepScope{action, key}, nil
}

func parseKeepRequest(input any, positive bool) (keepRequest, error) {
	invalid := api.Fail(400, mediaKeepFields)
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return keepRequest{}, invalid
	}
	scope, ok := cleanupField(obj, "scope").(*jsjson.Object)
	if !ok || scope.Len() != 2 {
		return keepRequest{}, invalid
	}
	selection, err := parseKeepScope(cleanupField(scope, "kind"), cleanupField(scope, "id"))
	if err != nil {
		return keepRequest{}, err
	}
	revision, ok := cleanupRevision(cleanupField(obj, "expectedRevision"))
	if !ok || revision == 9007199254740991 {
		return keepRequest{}, invalid
	}
	fields := 2
	var requestID, note string
	if positive {
		requestID, ok = cleanupIdentity(cleanupField(obj, "requestId"))
		if !ok {
			return keepRequest{}, invalid
		}
		fields++
	}
	if raw, present := obj.Get("note"); present {
		note, ok = raw.(string)
		note = jsstring.Trim(note)
		if !ok || jsstring.CodePoints(note) > 1000 {
			return keepRequest{}, invalid
		}
		fields++
	}
	if obj.Len() != fields {
		return keepRequest{}, invalid
	}
	return keepRequest{keepSelection{selection, revision}, requestID, note}, nil
}

func parseKeepConfirmation(input any) (string, error) {
	obj, ok := input.(*jsjson.Object)
	if ok && obj.Len() == 2 && cleanupField(obj, "acknowledge") == true {
		if digest, ok := cleanupField(obj, "digest").(string); ok && fileeffects.ValidHash(digest) {
			return digest, nil
		}
	}
	return "", api.Fail(400, mediaKeepFields)
}

func (e recordingEnv) mediaKeep(r *api.Request) (api.Response, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	method := r.HTTP.Method
	key, limit := "media-keep:write:", 20
	if method == http.MethodGet {
		key, limit = "media-keep:read:", 120
	}
	if err := r.RateLimit(key+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(keepAdmin); err != nil {
		return api.Response{}, err
	}
	if method == http.MethodGet && path == mediaKeepPath {
		kinds, ids := r.SearchValues("kind"), r.SearchValues("id")
		if r.SearchSize() != 2 || len(kinds) != 1 || len(ids) != 1 {
			return api.Response{}, api.Fail(400, "Choose one native media protection scope.")
		}
		scope, err := parseKeepScope(kinds[0], ids[0])
		if err != nil {
			return api.Response{}, err
		}
		status, err := e.readKeep(r, scope)
		return purgeResponse(200, status, err)
	}
	if r.SearchSize() != 0 {
		return api.Response{}, api.Fail(400, "Media protection writes take no query parameters.")
	}
	if method == http.MethodPost {
		switch path {
		case mediaKeepPath + "/keep", mediaKeepPath + "/release-previews":
			input, err := r.ReadJSON()
			if err != nil {
				return api.Response{}, err
			}
			positive := path == mediaKeepPath+"/keep"
			body, err := parseKeepRequest(input, positive)
			if err != nil {
				return api.Response{}, err
			}
			if positive {
				return e.keepMedia(r, body)
			}
			return e.previewKeepRelease(r, keepReleaseRequest{body.keepSelection, body.Note})
		}
		if tail, ok := strings.CutPrefix(path, mediaKeepPath+"/release-previews/"); ok {
			if id, ok := strings.CutSuffix(tail, "/confirm"); ok && fileeffects.ValidID(id) {
				input, err := r.ReadJSON()
				if err != nil {
					return api.Response{}, err
				}
				digest, err := parseKeepConfirmation(input)
				if err != nil {
					return api.Response{}, err
				}
				return e.confirmKeepRelease(r, id, digest)
			}
		}
	}
	return api.Response{}, api.Fail(404, "Unknown media protection endpoint.")
}
