package media

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

const (
	LegacyLibraryID   = "media"
	maxLibraries      = 32
	legacyName        = "Media library"
	overlapProblem    = "This library folder overlaps another configured library."
	protectedProblem  = "Library folders must be separate from downloads, playback caches, live caches, recordings and demo media."
	defaultPlayback   = ".data/playback-cache"
	defaultLive       = ".data/iptv-cache"
	invalidJSON       = "LANTERN_LIBRARIES is not valid JSON."
	notArray          = "LANTERN_LIBRARIES must be a JSON array."
	libraryIDPattern  = `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`
	defaultKind       = "mixed"
	invalidEntryHint  = "Use id (lowercase letters, digits, hyphens), name, absolute path and kind (movies, series or mixed)."
	reservedLegacyFmt = "Library id \"%s\" is reserved while LANTERN_MEDIA_ROOT is set. Choose another id or remove LANTERN_MEDIA_ROOT."
)

var libraryID = regexp.MustCompile(libraryIDPattern)

type Options struct {
	Libraries          string
	MediaRoot          string
	DownloadRoot       string
	DownloadClientPath string
	PlaybackCacheRoot  string
	NativeCacheRoot    string
	LiveCacheRoot      string
	RecordingsRoot     string
	Demo               bool
	Standalone         bool
}

const DemoRoot = ".data/demo-media"

func LoadOptions(lookup func(string) (string, bool)) Options {
	text := func(name string) string {
		value, _ := lookup(name)
		return value
	}
	return Options{
		Libraries:          text("LANTERN_LIBRARIES"),
		MediaRoot:          text("LANTERN_MEDIA_ROOT"),
		DownloadRoot:       text("LANTERN_DOWNLOAD_ROOT"),
		DownloadClientPath: text("LANTERN_DOWNLOAD_CLIENT_PATH"),
		PlaybackCacheRoot:  text("LANTERN_PLAYBACK_CACHE_ROOT"),
		NativeCacheRoot:    text("LANTERN_NATIVE_PLAYBACK_CACHE_ROOT"),
		LiveCacheRoot:      text("LANTERN_IPTV_CACHE_ROOT"),
		RecordingsRoot:     text("LANTERN_RECORDINGS_ROOT"),
		Demo:               text("LANTERN_DEMO") != "false",
	}
}

func (o Options) NodeRelative() string {
	if o.Standalone {
		return ""
	}
	if o.Demo {
		return "the demo is on and Node keeps demo media under its own working directory"
	}
	for _, setting := range []struct{ name, value string }{
		{"LANTERN_PLAYBACK_CACHE_ROOT", o.PlaybackCacheRoot},
		{"LANTERN_IPTV_CACHE_ROOT", o.LiveCacheRoot},
	} {
		if !strings.HasPrefix(setting.value, "/") {
			return setting.name + " is not an absolute path, so Node resolves it against its own working directory"
		}
	}
	for _, setting := range []struct{ name, value string }{
		{"LANTERN_MEDIA_ROOT", o.MediaRoot},
		{"LANTERN_DOWNLOAD_ROOT", o.DownloadRoot},
		{"LANTERN_RECORDINGS_ROOT", o.RecordingsRoot},
	} {
		if setting.value != "" && !strings.HasPrefix(setting.value, "/") {
			return setting.name + " is not an absolute path, so Node resolves it against its own working directory"
		}
	}
	return ""
}

type Descriptor struct {
	ID, Name, Path, Kind string
	Quarantine           string
}

type parsed struct {
	descriptors []Descriptor
	err         *string
	paths       []string
}

func failed(message string, paths []string) parsed {
	return parsed{err: &message, paths: paths}
}

func absolute(value any) (string, bool) {
	text, ok := value.(string)
	return text, ok && strings.HasPrefix(text, "/")
}

func parseDescriptors(raw string) parsed {
	if raw == "" {
		return parsed{}
	}
	value, err := jsjson.Parse(raw)
	if err != nil {
		return failed(invalidJSON, nil)
	}
	list, ok := value.([]any)
	if !ok {
		return failed(notArray, nil)
	}
	var paths []string
	for _, entry := range list {
		if object, ok := entry.(*jsjson.Object); ok {
			path, _ := object.Get("path")
			if text, ok := absolute(path); ok {
				paths = append(paths, text)
			}
		}
	}
	if len(list) > maxLibraries {
		return failed(fmt.Sprintf("Configure at most %d libraries.", maxLibraries), paths)
	}
	var descriptors []Descriptor
	for index, entry := range list {
		descriptor, field := descriptorOf(entry)
		if field != "" {
			return failed(fmt.Sprintf("Library %d has an invalid %s. %s", index+1, field, invalidEntryHint), paths)
		}
		descriptors = append(descriptors, descriptor)
	}
	ids, names := map[string]bool{}, map[string]bool{}
	for _, d := range descriptors {
		if ids[d.ID] {
			return failed(fmt.Sprintf("Library id \"%s\" is used more than once.", d.ID), paths)
		}
		key := jsunicode.ToLower(d.Name)
		if names[key] {
			return failed(fmt.Sprintf("Library name \"%s\" is used more than once.", d.Name), paths)
		}
		ids[d.ID], names[key] = true, true
	}
	return parsed{descriptors: descriptors, paths: paths}
}

func validPath(value any, present bool) (string, bool) {
	text, ok := value.(string)
	length := jsstring.CodePoints(text)
	return text, present && ok && length >= 1 && length <= 4096 && strings.HasPrefix(text, "/") && !strings.ContainsRune(text, 0)
}

func descriptorOf(entry any) (Descriptor, string) {
	object, ok := entry.(*jsjson.Object)
	if !ok {
		return Descriptor{}, "entry"
	}
	var d Descriptor
	id, _ := object.Get("id")
	if text, ok := id.(string); !ok || !libraryID.MatchString(text) {
		return d, "id"
	} else {
		d.ID = text
	}
	name, _ := object.Get("name")
	if text, ok := name.(string); ok {
		text = jsstring.Trim(text)
		if count := jsstring.CodePoints(text); count >= 1 && count <= 60 {
			d.Name = text
		} else {
			return d, "name"
		}
	} else {
		return d, "name"
	}
	path, present := object.Get("path")
	if text, ok := validPath(path, present); ok {
		d.Path = filepath.Clean(text)
	} else {
		return d, "path"
	}
	kind, present := object.Get("kind")
	switch text, _ := kind.(string); {
	case !present:
		d.Kind = defaultKind
	case text == "movies" || text == "series" || text == "mixed":
		d.Kind = text
	default:
		return d, "kind"
	}
	if quarantine, present := object.Get("quarantine"); present {
		if text, ok := validPath(quarantine, true); ok {
			d.Quarantine = filepath.Clean(text)
		} else {
			return d, "quarantine"
		}
	}
	for _, key := range object.Keys() {
		switch key {
		case "id", "name", "path", "kind", "quarantine":
		default:
			return d, "entry"
		}
	}
	return d, ""
}

type Library struct {
	ID, Name, Kind string
	Legacy         bool
	Path           string
	Physical       string
	Online         bool
	Problem        string
	Exclusions     []string
	Quarantine     string
}

type Configuration struct {
	Libraries []Library
	Error     *string
}

func physicalOf(path string, fs walker) string {
	if real, err := realpath(path, fs); err == nil {
		return real
	}
	return filepath.Clean(path)
}

func contains(root, path string) bool {
	return inside(root, path)
}

func overlaps(a, b string) bool {
	return contains(a, b) || contains(b, a)
}

type protectedRoot struct {
	kind     string
	physical string
}

func (o Options) protectedRoots(fs walker) []protectedRoot {
	playback, live := o.PlaybackCacheRoot, o.LiveCacheRoot
	if playback == "" {
		playback = defaultPlayback
	}
	if live == "" {
		live = defaultLive
	}
	var roots []protectedRoot
	for _, root := range []struct{ kind, path string }{
		{"download", o.DownloadRoot},
		{"cache", playback},
		{"cache", live},
		{"recordings", o.RecordingsRoot},
	} {
		if root.path != "" {
			roots = append(roots, protectedRoot{root.kind, physicalOf(root.path, fs)})
		}
	}
	if o.Demo {
		roots = append(roots, protectedRoot{"demo", physicalOf(DemoRoot, fs)})
	}
	return roots
}

func (o Options) SeparateFromMedia(path string) bool {
	fs := system{}
	physical := physicalOf(path, fs)
	roots := append(o.quarantinePaths(), parseDescriptors(o.Libraries).paths...)
	roots = append(roots, o.MediaRoot, o.DownloadRoot)
	if o.Demo {
		roots = append(roots, DemoRoot)
	}
	for _, root := range roots {
		if root != "" && (overlaps(root, path) || overlaps(physicalOf(root, fs), physical)) {
			return false
		}
	}
	return true
}

func (o Options) quarantinePaths() []string {
	value, err := jsjson.Parse(o.Libraries)
	if o.Libraries == "" || err != nil {
		return nil
	}
	list, ok := value.([]any)
	if !ok {
		return nil
	}
	var paths []string
	for _, entry := range list {
		object, ok := entry.(*jsjson.Object)
		if !ok {
			continue
		}
		raw, _ := object.Get("quarantine")
		if text, ok := absolute(raw); ok && !strings.ContainsRune(text, 0) {
			paths = append(paths, filepath.Clean(text))
		}
	}
	return paths
}

func (o Options) ConfiguredLibraries() []Descriptor {
	return parseDescriptors(o.Libraries).descriptors
}

func (o Options) ConfiguredStoragePaths() (libraries, quarantines []string) {
	if o.MediaRoot != "" {
		libraries = append(libraries, o.MediaRoot)
	}
	parsed := parseDescriptors(o.Libraries)
	if parsed.err != nil {
		libraries = append(libraries, parsed.paths...)
	} else {
		for _, descriptor := range parsed.descriptors {
			libraries = append(libraries, descriptor.Path)
		}
	}
	return libraries, o.quarantinePaths()
}

func directory(path string, fs walker) string {
	real, err := realpath(path, fs)
	if err != nil {
		return ""
	}
	info, err := fs.stat(real)
	if err != nil || info.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		return ""
	}
	return real
}

func (o Options) Resolve() Configuration {
	return o.resolve(system{})
}

func (o Options) resolve(fs walker) Configuration {
	parsed := parseDescriptors(o.Libraries)
	errText := parsed.err
	var libraries []Library
	if o.MediaRoot != "" {
		libraries = append(libraries, Library{ID: LegacyLibraryID, Name: legacyName, Kind: "mixed", Legacy: true, Path: filepath.Clean(o.MediaRoot)})
	}
	if errText == nil {
		clash := false
		for _, d := range parsed.descriptors {
			if d.ID == LegacyLibraryID && o.MediaRoot != "" {
				clash = true
				break
			}
		}
		if clash {
			message := fmt.Sprintf(reservedLegacyFmt, LegacyLibraryID)
			errText = &message
		} else {
			for _, d := range parsed.descriptors {
				libraries = append(libraries, Library{ID: d.ID, Name: d.Name, Kind: d.Kind, Path: d.Path, Quarantine: d.Quarantine})
			}
		}
	}
	for i := range libraries {
		libraries[i].Physical = directory(libraries[i].Path, fs)
		libraries[i].Online = libraries[i].Physical != ""
		libraries[i].Exclusions = []string{}
	}
	key := func(l Library) string {
		if l.Physical != "" {
			return l.Physical
		}
		return l.Path
	}
	for i := range libraries {
		for j := i + 1; j < len(libraries); j++ {
			a, b := &libraries[i], &libraries[j]
			if overlaps(key(*a), key(*b)) || overlaps(a.Path, b.Path) {
				a.Problem, b.Problem = overlapProblem, overlapProblem
			}
		}
	}
	guarded := o.protectedRoots(fs)
	quarantines := o.quarantinePaths()
	for i := range libraries {
		library := &libraries[i]
		k := key(*library)
		for _, root := range quarantines {
			physical := physicalOf(root, fs)
			if overlaps(k, root) || overlaps(k, physical) || overlaps(library.Path, root) {
				library.Exclusions = append(library.Exclusions, root, physical)
			}
		}
		for _, root := range guarded {
			if !overlaps(k, root.physical) {
				continue
			}
			if library.Legacy {
				library.Exclusions = append(library.Exclusions, root.physical)
			} else if library.Problem == "" {
				library.Problem = protectedProblem
			}
		}
	}
	return Configuration{Libraries: libraries, Error: errText}
}

func (o Options) DeniedRoots() []string {
	return o.deniedRoots(system{})
}

func (o Options) deniedRoots(fs walker) []string {
	var roots []string
	for _, root := range o.quarantinePaths() {
		roots = append(roots, physicalOf(root, fs))
	}
	for _, root := range o.protectedRoots(fs) {
		if root.kind == "cache" || root.kind == "recordings" {
			roots = append(roots, root.physical)
		}
	}
	return roots
}

func (c Configuration) AuthorizedRoots() []string {
	var roots []string
	for _, l := range c.Libraries {
		if l.Online && l.Problem == "" {
			roots = append(roots, l.Physical)
		}
	}
	return roots
}
