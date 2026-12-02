package routes

import (
	"errors"
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/nodepath"
)

const APIFallbackGroup = "api-fallback"

func APIFallbackRoute() api.Route {
	return api.Route{Group: APIFallbackGroup, LastResort: true, NotReady: "unclaimed API handling awaits review", Handle: unclaimedAPI}
}

var playbackFallbackPath = regexp.MustCompile(`^playback/[a-f0-9]{32}/(.+)$`)

func unclaimedAPI(r *api.Request) (api.Response, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	method := r.HTTP.Method
	fail := func(message string) (api.Response, error) {
		return api.Response{}, api.Fail(404, message)
	}
	if err := admitFallbackNamespace(r, path); err != nil {
		return api.Response{}, err
	}
	if r.Standalone() {
		if err := nodeOnlyAPI(r, path); err != nil {
			return api.Response{}, err
		}
	}
	switch {
	case strings.HasPrefix(path, "media-versions/"):
		return fail("Unknown version endpoint.")
	case strings.HasPrefix(path, "recordings/"):
		return fail("Unknown recording endpoint.")
	case strings.HasPrefix(path, "tv-pairing/"):
		err := r.Read(func(s *api.Scope) error {
			_, err := s.RequireManager()
			return err
		})
		if err != nil {
			return api.Response{}, err
		}
		if method == http.MethodGet {
			if err := codeLookupFamily.hit(r, r.Profile.AccountID); err != nil {
				return api.Response{}, err
			}
			return fail("No pending TV connection matches this code.")
		}
	case path == "dvr-rules" || strings.HasPrefix(path, "dvr-rules/"):
		if method != http.MethodGet {
			if err := r.RateLimit("dvr-rules:"+r.Device, 30); err != nil {
				return api.Response{}, err
			}
		} else if pieces := strings.Split(path, "/"); len(pieces) == 2 && pieces[1] != "" {
			return fail("Recording rule unavailable.")
		}
		return fail("Unknown recording rule endpoint.")
	case playbackFallbackPath.MatchString(path):
		resource := playbackFallbackPath.FindStringSubmatch(path)[1]
		if resource == "ownership" || resource == "heartbeat" {
			if method != http.MethodPost {
				return api.Response{}, api.Fail(405, "This playback ownership method is not supported.")
			}
		}
		if method == http.MethodGet || method == http.MethodHead {
			return fail("Playback resource unavailable.")
		}
	case path == "tv/programmes" || strings.HasPrefix(path, "tv/programmes/"):
		if err := programmeSearchFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
		if method == http.MethodGet {
			return fail("This programme is no longer available. Search again for current airings.")
		}
		return fail("Unknown programme search endpoint.")
	case strings.HasPrefix(path, "tv/catchup/"):
		return fail("Unknown catch-up endpoint.")
	}
	for _, prefix := range unknownEndpointPrefixes {
		if path != prefix.path && !strings.HasPrefix(path, prefix.path+"/") {
			continue
		}
		if prefix.limit != 0 && (prefix.countGet || method != http.MethodGet) {
			limit := prefix.limit
			switch {
			case prefix.path == "dvr-episodes" && method == http.MethodGet:
				limit = 120
			case prefix.path == "recording-edits" && strings.HasSuffix(path, "/preview"):
				limit = 20
			}
			if err := r.RateLimit(prefix.bucket+":"+r.Device, limit); err != nil {
				return api.Response{}, err
			}
		}
		return fail(prefix.message)
	}
	return fail("Unknown endpoint.")
}

func admitFallbackNamespace(r *api.Request, path string) error {
	if path == "tv/manage" || strings.HasPrefix(path, "tv/manage/") {
		return r.Read(func(s *api.Scope) error {
			_, err := s.RequireAdministrator()
			return err
		})
	}
	for prefix, refusal := range recoveryNamespaces {
		if path != prefix && !strings.HasPrefix(path, prefix+"/") {
			continue
		}
		bucket := strings.TrimPrefix(prefix, "manage/")
		if r.HTTP.Method == http.MethodGet {
			if err := r.RateLimit(bucket+":read:"+r.Device, 120); err != nil {
				return err
			}
		} else if err := r.RateLimit(bucket+":write:"+r.Device, 20); err != nil {
			return err
		}
		return r.Read(func(s *api.Scope) error {
			if s.Profile.AgeLimit != nil || s.Profile.AccountID == api.DemoHousehold {
				return api.Fail(403, refusal)
			}
			_, err := s.RequireAdministrator()
			var denied *api.Error
			if errors.As(err, &denied) && denied.Status == http.StatusForbidden {
				return api.Fail(403, refusal)
			}
			return err
		})
	}
	return nil
}

var recoveryNamespaces = map[string]string{
	"manage/media-lifecycle":   "Library recovery actions require an unrestricted native server administrator.",
	"manage/library-retention": "Library retention requires an unrestricted native server administrator.",
}

var unknownEndpointPrefixes = []struct {
	path, message, bucket string
	limit                 int
	countGet              bool
}{
	{"notification-delivery", "Unknown notification delivery endpoint.", "notification-delivery", 20, false},
	{"history-import", "Unknown history import endpoint.", "history-import", 30, false},
	{"recording-edits", "Unknown trim endpoint.", "recording-edits", 10, false},
	{"dvr-episodes", "Unknown native-episode endpoint.", "dvr-episodes", 30, true},
	{"manage/tuner-policy", "Unknown tuner policy endpoint.", "tuner-policy", 20, false},
	{"manage/job-event-retention", "Unknown job event retention endpoint.", "job-event-retention", 20, false},
	{"manage/acquisition-upgrades", "Unknown upgrade endpoint.", "", 0, false},
	{"manage/media-keep", "Unknown media protection endpoint.", "", 0, false},
	{"manage/media-lifecycle", "Unknown library recovery endpoint.", "", 0, false},
	{"manage/library-retention", "Unknown library retention endpoint.", "", 0, false},
	{"manage/recording-lifecycle", "Unknown recording media endpoint.", "", 0, false},
	{"manage/recording-purge", "Unknown recording removal endpoint.", "", 0, false},
	{"manage/recording-orphans", "Unknown orphan media endpoint.", "", 0, false},
	{"manage/recording-orphan-purge", "Unknown orphan media removal endpoint.", "", 0, false},
	{"manage/recording-retention", "Unknown recording retention endpoint.", "", 0, false},
}

func fallbackCount(count *api.Count) *api.Count {
	withFallback := *count
	withFallback.FallbackAfterCount = true
	return &withFallback
}
