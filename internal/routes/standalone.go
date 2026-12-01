package routes

import (
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
)

const routeID = "[a-f0-9]{32}"

func StandaloneGroups(all []api.Route) []string {
	return slices.DeleteFunc(api.Groups(all), func(group string) bool { return group == "tv-guide" || group == RecordingCleanupGroup })
}

type nodeOnlyFeature struct {
	name       string
	read       *regexp.Regexp
	write      *regexp.Regexp
	admin      bool
	methodHint bool
}

func routePattern(path string) *regexp.Regexp {
	return regexp.MustCompile("^(?:" + path + ")$")
}

var nodeOnlyFeatures = []nodeOnlyFeature{
	{"acquisition and downloads", routePattern("(?:acquisition|downloads)/[^/]+"),
		routePattern("acquisition/[^/]+/(?:search|dispatch|policy)|downloads/[^/]+/(?:refresh|import|policy)"), false, false},
	{"Radarr and Sonarr setup", routePattern("manage/arr(?:/setup)?"),
		routePattern("manage/arr/(?:setup/(?:refresh|link|unlink|review)|routes/(?:review|confirm|(?:movie|series)/standard/disable)|(?:series-)?submissions/" + routeID + "/release)"), true, false},
	{"automatic upgrades", routePattern("manage/acquisition-upgrades/titles/[^/]+"),
		routePattern("manage/acquisition-upgrades/(?:reviews(?:/" + routeID + "/(?:confirm|cancel))?|policies/" + routeID + "/(?:pause|disable)|attempts/" + routeID + "/reconcile)"), true, false},
	{"permanent media protection", routePattern("manage/media-keep"),
		routePattern("manage/media-keep/(?:keep|release-previews(?:/" + routeID + "/confirm)?)"), true, false},
	{"library recovery", routePattern("manage/media-lifecycle/(?:status|candidates|operations(?:/" + routeID + ")?)"),
		routePattern("manage/media-lifecycle/(?:policy|quarantine|recovery|purge-policy|purge|reconciliation)-previews(?:/" + routeID + "/confirm)?"), false, false},
	{"library retention", routePattern("manage/library-retention/(?:status|libraries|proposals(?:/" + routeID + ")?|(?:policy-previews|reviews)/" + routeID + ")"),
		routePattern("manage/library-retention/(?:(?:policy|review)-previews(?:/" + routeID + "/confirm)?|proposals/" + routeID + "/dismiss)"), false, false},
	{"recording media recovery", routePattern("manage/recording-lifecycle/(?:status|(?:recordings|operations)/" + routeID + ")"),
		routePattern("manage/recording-lifecycle/(?:policy|hide|recovery)-previews(?:/" + routeID + "/confirm)?"), true, false},
	{"recording removal", routePattern("manage/recording-purge/(?:status|(?:recordings|operations|returns)/" + routeID + ")"),
		routePattern("manage/recording-purge/(?:policy|purge|continue|return|reconcile)-previews(?:/" + routeID + "/confirm)?"), true, false},
	{"recording orphan administration", routePattern("manage/recording-orphans/(?:status|candidates|operations(?:/" + routeID + ")?)"),
		routePattern("manage/recording-orphans/(?:policy|stage|recovery|reconcile)-previews(?:/" + routeID + "/confirm)?"), true, false},
	{"recording orphan removal", routePattern("manage/recording-orphan-purge/(?:status|candidates|operations(?:/" + routeID + ")?)"),
		routePattern("manage/recording-orphan-purge/(?:policy|purge|reconcile)-previews(?:/" + routeID + "/confirm)?"), true, false},
	{"recording retention", routePattern("manage/recording-retention/(?:status|owners|proposals(?:/" + routeID + ")?|(?:policy-previews|reviews)/" + routeID + ")"),
		routePattern("manage/recording-retention/(?:(?:policy|review)-previews(?:/" + routeID + "/confirm)?|proposals/" + routeID + "/dismiss)"), true, false},
	{"Jellyfin migration", routePattern("manage/jellyfin-migration(?:/migrations/" + routeID + "(?:/items|/report)?)?"),
		routePattern("manage/jellyfin-migration/(?:migrations(?:/" + routeID + "/(?:steps|confirm|cancel|options|attachments(?:/preview)?|users/" + routeID + "))?|activations/" + routeID + "/revoke)"), true, true},
	{"Jellyfin organisation", routePattern("manage/jellyfin-organisation(?:/runs/" + routeID + "(?:/groups(?:/" + routeID + "/members)?)?)?"),
		routePattern("manage/jellyfin-organisation/runs(?:/" + routeID + "/(?:steps|confirm|cancel|people/" + routeID + "|groups/" + routeID + "/plans/" + routeID + "))?"), true, true},
	{"Seerr migration and watchlist sync", routePattern("manage/seerr-migration(?:/holds|/migrations/[^/]+(?:/requests|/report)?|/watchlists(?:/[^/]+(?:/items)?)?)?"),
		routePattern("manage/seerr-migration/(?:migrations(?:/[^/]+/(?:steps|users/[^/]+|confirm|titles/[^/]+/[^/]+/unavailable|cancel))?|holds/" + routeID + "/allow|watchlists(?:/[^/]+/(?:steps|confirm|titles/[^/]+/[^/]+/leave-out|cancel))?)"), true, false},
	{"viewing history import", routePattern("history-import(?:/previews/" + routeID + ")?"),
		routePattern("history-import/(?:previews(?:/" + routeID + "/(?:decisions|commit|discard))?|sources/[a-f0-9]{64}/unlink)"), false, false},
}

var migratedArtwork = routePattern("jellyfin-migration/(?:episode-art/[a-zA-Z0-9._:-]{1,100}/" + routeID + "|person-art/[a-zA-Z0-9._:-]{1,100}/" + routeID + "/" + routeID + ")")

func nodeOnlyAPI(r *api.Request, path string) error {
	path = acquisitionUpgradePath(path)
	method := r.HTTP.Method
	if migratedArtwork.MatchString(path) {
		if method != http.MethodGet && method != http.MethodHead {
			return api.Fail(405, "This artwork is read-only.")
		}
		return unsupportedFeature("imported Jellyfin artwork")
	}
	for _, feature := range nodeOnlyFeatures {
		read, write := feature.read.MatchString(path), feature.write.MatchString(path)
		switch {
		case read && method == http.MethodGet, write && method == http.MethodPost:
		case feature.methodHint && read:
			return api.Fail(405, "Use GET.")
		case feature.methodHint && write:
			return api.Fail(405, "Use POST.")
		default:
			continue
		}
		if feature.admin {
			if err := r.Read(func(s *api.Scope) error {
				_, err := s.RequireNonDemoAdministrator()
				return err
			}); err != nil {
				return err
			}
		}
		return unsupportedFeature(feature.name)
	}
	return nil
}

func acquisitionUpgradePath(path string) string {
	const prefix = "manage/acquisition-upgrades/"
	remaining, matches := strings.CutPrefix(path, prefix)
	if !matches {
		return path
	}
	var parts []string
	for part := range strings.SplitSeq(remaining, "/") {
		if part == "" {
			continue
		}
		decoded, err := url.PathUnescape(part)
		if err != nil || len(jsstring.Units(decoded)) > 100 || strings.ContainsFunc(decoded, func(r rune) bool { return r < 32 }) {
			return ""
		}
		parts = append(parts, strings.ReplaceAll(decoded, "/", "%2F"))
	}
	return prefix + strings.Join(parts, "/")
}

func unsupportedFeature(name string) error {
	return &api.Error{Status: http.StatusNotImplemented, Code: "standalone-feature-unavailable", Message: "Lantern with Node is required for " + name + "."}
}
