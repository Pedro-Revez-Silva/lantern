package media

import (
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"syscall"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/store"
)

const (
	ArchiveAssetLimit          = 24 * 1048576
	MessageArchiveUnconfigured = "An administrator must configure recording storage first."
	MessageArchiveSeparate     = "Recordings must be separate from the library, payloads and playback caches."
	MessageArchiveNotEmpty     = "Choose an empty directory for recording storage."
	MessageArchiveOwner        = "This recording archive belongs to another database or has unknown ownership."
	MessageArchiveForeign      = "The recording archive contains foreign files."
	MessageArchiveSymlinks     = "Recording storage directories must not be symlinks."
	MessageAssetUnavailable    = "Recording asset unavailable."
	MessageAssetMissing        = "Recording media is missing. Its history is retained."
	MessageAssetInvalid        = "Recording asset is invalid."
	archiveLifecycle           = "lifecycle"
)

var (
	assetName               = regexp.MustCompile(`^[a-f0-9]{64}$`)
	ErrArchiveUninitialised = errors.New("media: the recording archive is not initialised yet, and initialising it writes")
	archiveReady            sync.Map
)

func ValidAsset(hash string) bool {
	return assetName.MatchString(hash)
}

func (o Options) configuredLibraryPaths() []string {
	var paths []string
	if o.MediaRoot != "" {
		paths = append(paths, o.MediaRoot)
	}
	parsed := parseDescriptors(o.Libraries)
	if parsed.err != nil {
		return append(paths, parsed.paths...)
	}
	for _, d := range parsed.descriptors {
		paths = append(paths, d.Path)
	}
	return paths
}

func (o Options) archiveSeparation() []string {
	sources := append(o.configuredLibraryPaths(), o.quarantinePaths()...)
	if o.DownloadRoot != "" {
		sources = append(sources, o.DownloadRoot)
	}
	playback, live := o.PlaybackCacheRoot, o.LiveCacheRoot
	if playback == "" {
		playback = defaultPlayback
	}
	if live == "" {
		live = defaultLive
	}
	return append(sources, playback, live)
}

func archiveRoot(options Options) (string, error) {
	if options.RecordingsRoot == "" {
		return "", &Refusal{409, MessageArchiveUnconfigured}
	}
	return filepath.Clean(options.RecordingsRoot), nil
}

func archiveSafe(options Options, root string) (string, error) {
	fs := system{}
	actual, err := realpath(root, fs)
	if err != nil {
		return "", err
	}
	for _, source := range options.archiveSeparation() {
		physical := filepath.Clean(source)
		if _, err := fs.stat(source); err == nil {
			if physical, err = realpath(source, fs); err != nil {
				return "", err
			}
		}
		if inside(physical, actual) || inside(actual, physical) {
			return "", &Refusal{503, MessageArchiveSeparate}
		}
	}
	return actual, nil
}

func missing(err error) bool {
	return errors.Is(err, syscall.ENOENT)
}

func archiveInitialised(options Options, db DB, root string) error {
	var identity store.Value
	err := db.QueryRow("SELECT value FROM settings WHERE key='recording_storage_id'").Scan(&identity)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrArchiveUninitialised
	}
	if err != nil {
		return err
	}
	key := root + "\x00" + identityText(identity)
	if _, done := archiveReady.Load(key); done {
		return nil
	}
	fs := system{}
	info, err := fs.stat(root)
	if missing(err) {
		return ErrArchiveUninitialised
	}
	if err != nil {
		return err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		return syscall.ENOTDIR
	}
	if _, err := archiveSafe(options, root); err != nil {
		return err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	names := map[string]bool{}
	for _, entry := range entries {
		names[entry.Name()] = true
	}
	if identityText(identity) == "" {
		return ErrArchiveUninitialised
	}
	quoted, err := jsjson.Marshal(identityText(identity))
	if err != nil {
		return err
	}
	marker := `{"format":"lantern-recordings-v1","id":` + string(quoted) + "}\n"
	if !names[".owner"] {
		if len(names) > 0 {
			return &Refusal{503, MessageArchiveNotEmpty}
		}
		return ErrArchiveUninitialised
	}
	owner, err := fs.lstat(filepath.Join(root, ".owner"))
	if err != nil {
		return err
	}
	if owner.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return &Refusal{503, MessageArchiveOwner}
	}
	content, err := os.ReadFile(filepath.Join(root, ".owner"))
	if err != nil {
		return err
	}
	if jsstring.Decode(content) != marker {
		return &Refusal{503, MessageArchiveOwner}
	}
	for name := range names {
		if name != ".owner" && name != "assets" && name != "staging" && name != archiveLifecycle {
			return &Refusal{503, MessageArchiveForeign}
		}
	}
	if names[archiveLifecycle] {
		info, err := fs.lstat(filepath.Join(root, archiveLifecycle))
		if err != nil {
			return err
		}
		if info.Mode&syscall.S_IFMT != syscall.S_IFDIR || info.Mode&0o077 != 0 {
			return &Refusal{503, MessageArchiveForeign}
		}
	}
	for _, name := range []string{"assets", "staging"} {
		info, err := fs.lstat(filepath.Join(root, name))
		if missing(err) {
			return ErrArchiveUninitialised
		}
		if err != nil {
			return err
		}
		if info.Mode&syscall.S_IFMT != syscall.S_IFDIR {
			return &Refusal{503, MessageArchiveSymlinks}
		}
	}
	archiveReady.Store(key, true)
	return nil
}

func identityText(value store.Value) string {
	text, _ := value.JS().(string)
	return text
}

type ArchiveAsset string

func (hash ArchiveAsset) open(options Options, db DB) (*os.File, error) {
	if !ValidAsset(string(hash)) {
		return nil, &Refusal{404, MessageAssetUnavailable}
	}
	root, err := archiveRoot(options)
	if err != nil {
		return nil, err
	}
	if err := archiveInitialised(options, db, root); err != nil {
		return nil, err
	}
	actual, err := archiveSafe(options, root)
	if err != nil {
		return nil, err
	}
	gone := &Refusal{404, MessageAssetMissing}
	file, err := os.OpenFile(filepath.Join(root, "assets", string(hash)+".bin"), os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, gone
	}
	refuse := func(refusal error) (*os.File, error) {
		file.Close()
		return nil, refusal
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(int(file.Fd()), &info); err != nil {
		return refuse(gone)
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG || info.Size > ArchiveAssetLimit {
		return refuse(&Refusal{503, MessageAssetInvalid})
	}
	descriptor, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(int(file.Fd())))
	if err != nil || descriptor != filepath.Join(actual, "assets", string(hash)+".bin") {
		return refuse(gone)
	}
	return file, nil
}
