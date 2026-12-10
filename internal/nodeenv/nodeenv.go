package nodeenv

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"lantern/internal/backgroundjobs"
	"lantern/internal/delivery"
	"lantern/internal/identityprovider"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const FileRecordOwnerVariable = "LANTERN_FILE_RECORD_OWNER"
const SubtitleRequestOwnerVariable = "LANTERN_SUBTITLE_REQUEST_OWNER"

var standaloneOwnerVariables = []string{
	FileRecordOwnerVariable, SubtitleRequestOwnerVariable, backgroundjobs.OwnerVariable,
	delivery.OwnerVariable, "LANTERN_TV_TUNER_OWNER",
}

func StandaloneLookup(lookup func(string) (string, bool)) (func(string) (string, bool), error) {
	defaults := map[string]string{}
	var problems []error
	for _, name := range standaloneOwnerVariables {
		value, _ := lookup(name)
		if value != "" && value != "lanternd" {
			problems = append(problems, fmt.Errorf("LANTERN_NATIVE_ROUTES=standalone requires %s=lanternd or unset", name))
		}
		defaults[name] = "lanternd"
	}
	if err := errors.Join(problems...); err != nil {
		return nil, err
	}
	return func(name string) (string, bool) {
		if value, ok := defaults[name]; ok {
			return value, true
		}
		return lookup(name)
	}, nil
}

func (o Options) LanterndOwnsFileRecords() bool { return o.FileRecordOwner == "lanternd" }

type Options struct {
	BackgroundWorkOwner  string
	FileRecordOwner      string
	LibraryScanMaxFiles  string
	Demo                 bool
	AllowSignup          bool
	JellyfinURL          string
	RecordingsConfigured bool
	AcquisitionReady     bool
	NativeDownloadReview bool
	ArrConfigured        bool
	ArrTargets           string
	ArrPathMaps          string
	SeerrImport          SeerrImport
	MetadataConfigured   bool
	MetadataCountry      string
	Standalone           bool
	SecureCookies        bool
	SingleSignOnDefined  bool
	NativeSingleSignOn   bool
	SingleSignOn         identityprovider.Settings
	Compat               Compat
	Media                media.Options
	Notification         delivery.Env
	TV                   TV
	Playback             Playback
	CompletedDownloader  CompletedDownloader
	SubtitleEvidence     SubtitleEvidence
	SubtitleOwner        SubtitleOwner

	MediaFilesystemHelper      string
	NativeRecordingCleanup     bool
	NativeLibraryCleanup       bool
	NativeJellyfinMigration    bool
	NativeJellyfinOrganisation bool

	NativeAcquisition         bool
	NativeUpgrades            bool
	NativeArr                 bool
	NativeSeerrMigration      bool
	NativeHistoryImport       bool
	AcquisitionMissing        []string
	ProwlarrURLDefined        bool
	DownloadRootDefined       bool
	DownloadClientPathDefined bool
	ProwlarrURL               string
	ProwlarrKey               string
	PTPTIndexerID             string
	PTPTIndexerName           string
	PTPTTitleExceptions       []string
}

type SeerrImport struct {
	URL, APIKey, Instance, JellyfinServer string
}

type SubtitleOwner struct {
	Owner, Command, Config, State, PathMap, Environment string
}

type SubtitleEvidence struct {
	Catalogue, PathMap string
}

type CompletedDownloader struct {
	Kind                                                    string
	QBURL, QBUser, QBPassword                               string
	TransmissionURL, TransmissionUser, TransmissionPassword string
	DelugeURL, DelugePassword, DelugeHost                   string
}

type Playback struct {
	Concurrency       string
	CacheMB           string
	Encoder           string
	VAAPIDevice       string
	InvolvementSocket string
}

type TV struct {
	Playlist               string
	PlaylistDefined        bool
	Guide                  string
	GuideDefined           bool
	ProgramSelections      string
	RecordingsMB           string
	RecordingEditsRoot     string
	RecordingEditsSourceMB string
	GuideSocket            string
	AllowedOrigins         []string
	TunerOwner             string
	Tuners                 string
	TunerGroups            string
	VideoMode              string
	TimeshiftMinutes       string
	CacheMB                string
	Catchup                string
}

type Compat struct {
	Defined        bool
	Enabled        string
	ServerID       string
	ServerName     string
	LegacyServerID string
	QuickConnect   string
	QuickDefined   bool
}

func Load(lookup func(string) (string, bool)) Options {
	text := func(name string) string {
		value, _ := lookup(name)
		return value
	}
	set := func(name string) bool { return text(name) != "" }
	demo := text("LANTERN_DEMO") == "true"
	signup := text("LANTERN_ALLOW_SIGNUP")
	_, singleSignOn := lookup("LANTERN_OIDC")
	enabled, compat := lookup("LANTERN_JELLYFIN_COMPAT")
	quick, quickDefined := lookup("LANTERN_JELLYFIN_COMPAT_QUICK_CONNECT")
	missing := acquisitionMissing(text)
	_, prowlarrURLDefined := lookup("LANTERN_PROWLARR_URL")
	_, downloadRootDefined := lookup("LANTERN_DOWNLOAD_ROOT")
	_, downloadClientPathDefined := lookup("LANTERN_DOWNLOAD_CLIENT_PATH")
	return Options{
		SubtitleOwner: SubtitleOwner{
			Owner:   text(SubtitleRequestOwnerVariable),
			Command: text("LANTERN_SUBTITLE_OWNER_COMMAND"), Config: text("LANTERN_SUBTITLE_OWNER_CONFIG"),
			State: text("LANTERN_SUBTITLE_OWNER_STATE"), PathMap: text("LANTERN_SUBTITLE_OWNER_PATH_MAP"),
			Environment: text("LANTERN_SUBTITLE_OWNER_ENV"),
		},
		SubtitleEvidence: SubtitleEvidence{Catalogue: text("LANTERN_SUBTITLER_CATALOGUE"), PathMap: text("LANTERN_SUBTITLER_PATH_MAP")},
		CompletedDownloader: CompletedDownloader{
			Kind:  text("LANTERN_DOWNLOADER"),
			QBURL: text("LANTERN_QBITTORRENT_URL"), QBUser: text("LANTERN_QBITTORRENT_USERNAME"), QBPassword: text("LANTERN_QBITTORRENT_PASSWORD"),
			TransmissionURL: text("LANTERN_TRANSMISSION_URL"), TransmissionUser: text("LANTERN_TRANSMISSION_USERNAME"), TransmissionPassword: text("LANTERN_TRANSMISSION_PASSWORD"),
			DelugeURL: text("LANTERN_DELUGE_URL"), DelugePassword: text("LANTERN_DELUGE_PASSWORD"), DelugeHost: text("LANTERN_DELUGE_HOST_ID"),
		},
		MediaFilesystemHelper: text("LANTERN_MEDIA_FILESYSTEM_HELPER"),

		AcquisitionMissing:        missing,
		ProwlarrURLDefined:        prowlarrURLDefined,
		DownloadRootDefined:       downloadRootDefined,
		DownloadClientPathDefined: downloadClientPathDefined,
		ProwlarrURL:               text("LANTERN_PROWLARR_URL"),
		ProwlarrKey:               text("LANTERN_PROWLARR_KEY"),
		PTPTIndexerID:             text("LANTERN_PT_PT_INDEXER_ID"),
		PTPTIndexerName:           text("LANTERN_PT_PT_INDEXER_NAME"),
		PTPTTitleExceptions:       strings.Split(text("LANTERN_PT_PT_TITLE_EXCEPTIONS"), ","),

		BackgroundWorkOwner:  text(backgroundjobs.OwnerVariable),
		FileRecordOwner:      text(FileRecordOwnerVariable),
		LibraryScanMaxFiles:  text("LANTERN_SCAN_MAX_FILES"),
		Demo:                 demo,
		AllowSignup:          signup == "true" || (demo && signup != "false"),
		JellyfinURL:          text("JELLYFIN_URL"),
		RecordingsConfigured: set("LANTERN_RECORDINGS_ROOT"),
		AcquisitionReady:     len(missing) == 0,
		ArrConfigured:        arrConfigured(text("LANTERN_ARR_TARGETS")),
		ArrTargets:           text("LANTERN_ARR_TARGETS"),
		ArrPathMaps:          text("LANTERN_ARR_PATH_MAPS"),
		SeerrImport: SeerrImport{
			URL: text("LANTERN_SEERR_IMPORT_URL"), APIKey: text("LANTERN_SEERR_IMPORT_API_KEY"),
			Instance: text("LANTERN_SEERR_IMPORT_INSTANCE"), JellyfinServer: text("LANTERN_SEERR_IMPORT_JELLYFIN_SERVER"),
		},
		MetadataConfigured:  set("LANTERN_TMDB_TOKEN"),
		MetadataCountry:     text("LANTERN_METADATA_COUNTRY"),
		SecureCookies:       text("LANTERN_SECURE_COOKIES") == "true",
		SingleSignOnDefined: singleSignOn,
		SingleSignOn:        identityprovider.Load(lookup),
		Media:               media.LoadOptions(lookup),
		Notification:        delivery.LoadEnv(lookup),
		TV:                  loadTV(lookup),
		Playback:            Playback{Concurrency: text("LANTERN_PLAYBACK_CONCURRENCY"), CacheMB: text("LANTERN_PLAYBACK_CACHE_MB"), Encoder: text("LANTERN_VOD_ENCODER"), VAAPIDevice: text("LANTERN_VAAPI_DEVICE"), InvolvementSocket: text("LANTERN_VOD_INVOLVEMENT_SOCKET")},
		Compat: Compat{
			Defined:        compat,
			Enabled:        enabled,
			ServerID:       text("LANTERN_JELLYFIN_COMPAT_SERVER_ID"),
			ServerName:     text("LANTERN_JELLYFIN_COMPAT_SERVER_NAME"),
			LegacyServerID: text("LANTERN_JELLYFIN_COMPAT_LEGACY_SERVER_ID"),
			QuickConnect:   quick,
			QuickDefined:   quickDefined,
		},
	}
}

func arrConfigured(value string) bool {
	if jsstring.Trim(value) == "" {
		return false
	}
	parsed, err := jsjson.Parse(value)
	list, empty := parsed.([]any)
	return err != nil || !empty || len(list) != 0
}

func loadTV(lookup func(string) (string, bool)) TV {
	playlist, playlistDefined := lookup("LANTERN_IPTV_PLAYLIST")
	guide, guideDefined := lookup("LANTERN_IPTV_GUIDE")
	selections, _ := lookup("LANTERN_IPTV_PROGRAM_SELECTIONS")
	megabytes, _ := lookup("LANTERN_RECORDINGS_MB")
	editsRoot, _ := lookup("LANTERN_RECORDING_EDITS_ROOT")
	editsMB, _ := lookup("LANTERN_RECORDING_EDITS_SOURCE_MB")
	socket, _ := lookup("LANTERN_TV_GUIDE_SOCKET")
	allowed, defined := lookup("LANTERN_IPTV_ALLOWED_ORIGINS")
	var origins []string
	if defined {
		origins = []string{}
		for origin := range strings.SplitSeq(allowed, ",") {
			if trimmed := jsstring.Trim(origin); trimmed != "" {
				origins = append(origins, trimmed)
			}
		}
	}
	owner, _ := lookup("LANTERN_TV_TUNER_OWNER")
	tuners, _ := lookup("LANTERN_IPTV_TUNERS")
	groups, _ := lookup("LANTERN_IPTV_TUNER_GROUPS")
	mode, _ := lookup("LANTERN_IPTV_VIDEO_MODE")
	timeshift, _ := lookup("LANTERN_IPTV_TIMESHIFT_MINUTES")
	cache, _ := lookup("LANTERN_IPTV_CACHE_MB")
	catchup, _ := lookup("LANTERN_IPTV_CATCHUP")
	return TV{Playlist: playlist, PlaylistDefined: playlistDefined, Guide: guide, GuideDefined: guideDefined, ProgramSelections: selections, RecordingEditsRoot: editsRoot, RecordingEditsSourceMB: editsMB, RecordingsMB: megabytes, GuideSocket: socket, AllowedOrigins: origins, TunerOwner: owner, Tuners: tuners, TunerGroups: groups, VideoMode: mode, TimeshiftMinutes: timeshift, CacheMB: cache, Catchup: catchup}
}

func downloader(value string) string {
	value = jsstring.Trim(value)
	var lowered strings.Builder
	for _, r := range value {
		switch {
		case r >= 'A' && r <= 'Z':
			lowered.WriteRune(r + 'a' - 'A')
		case r == 'K':
			lowered.WriteRune('k')
		default:
			lowered.WriteRune(r)
		}
	}
	switch lowered.String() {
	case "", "qbittorrent":
		return "qbittorrent"
	case "transmission", "deluge":
		return lowered.String()
	}
	return ""
}

func acquisitionMissing(text func(string) string) []string {
	missing := []string{}
	need := func(name, variable string) {
		if text(variable) == "" {
			missing = append(missing, name)
		}
	}
	need("Prowlarr URL", "LANTERN_PROWLARR_URL")
	need("Prowlarr API key", "LANTERN_PROWLARR_KEY")
	switch downloader(text("LANTERN_DOWNLOADER")) {
	case "qbittorrent":
		need("qBittorrent URL", "LANTERN_QBITTORRENT_URL")
		need("qBittorrent username", "LANTERN_QBITTORRENT_USERNAME")
		need("qBittorrent password", "LANTERN_QBITTORRENT_PASSWORD")
	case "transmission":
		need("Transmission RPC URL", "LANTERN_TRANSMISSION_URL")
		if text("LANTERN_TRANSMISSION_USERNAME") != "" {
			need("Transmission password", "LANTERN_TRANSMISSION_PASSWORD")
		} else if text("LANTERN_TRANSMISSION_PASSWORD") != "" {
			missing = append(missing, "Transmission username")
		}
	case "deluge":
		need("Deluge Web UI URL", "LANTERN_DELUGE_URL")
		need("Deluge Web UI password", "LANTERN_DELUGE_PASSWORD")
		need("Deluge daemon host ID", "LANTERN_DELUGE_HOST_ID")
	default:
		missing = append(missing, "a supported downloader (deluge, qbittorrent or transmission)")
	}
	need("download root", "LANTERN_DOWNLOAD_ROOT")
	return missing
}

var guid = regexp.MustCompile(`^[0-9a-f]{32}$`)

func validGUID(value string) bool {
	plain := strings.ToLower(strings.NewReplacer("{", "", "}", "", "-", "").Replace(value))
	return guid.MatchString(plain)
}

func flag(value string, defined, fallback bool) (bool, bool) {
	if !defined || value == "" {
		return fallback, true
	}
	switch value {
	case "on", "true":
		return true, true
	case "off", "false":
		return false, true
	}
	return false, false
}

func (c Compat) QuickConnectAvailable() bool {
	if !c.Defined || c.Enabled == "" || c.Enabled == "off" || c.Enabled == "false" {
		return false
	}
	if c.QuickDefined && (c.QuickConnect == "off" || c.QuickConnect == "false") {
		return false
	}
	enabled, valid := flag(c.Enabled, true, false)
	if !valid || !enabled {
		return false
	}
	quick, valid := flag(c.QuickConnect, c.QuickDefined, true)
	if !valid {
		return false
	}
	if c.ServerID != "" && !validGUID(c.ServerID) {
		return false
	}
	if c.LegacyServerID != "" && !validGUID(c.LegacyServerID) {
		return false
	}
	return quick
}

func (c Compat) NeedsStoredServerID() bool {
	return c.QuickConnectAvailable() && c.ServerID == ""
}
