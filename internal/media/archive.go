package media

import (
	"database/sql"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"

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

func (o Options) MediaRoots() []string {
	roots := append(o.configuredLibraryPaths(), o.quarantinePaths()...)
	if o.DownloadRoot != "" {
		roots = append(roots, o.DownloadRoot)
	}
	return roots
}

func Inside(root, path string) bool {
	return inside(root, path)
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

func CheckRecordingArchiveLocation(options Options) error {
	root, err := archiveRoot(options)
	if err != nil {
		return err
	}
	actual, err := filepath.Abs(root)
	if err != nil {
		return err
	}
	return archiveSeparate(options, actual)
}

func archiveSeparate(options Options, actual string) error {
	fs := system{}
	for _, source := range options.archiveSeparation() {
		physical := filepath.Clean(source)
		if _, err := fs.stat(source); err == nil {
			var err error
			if physical, err = realpath(source, fs); err != nil {
				return err
			}
		}
		if inside(physical, actual) || inside(actual, physical) {
			return &Refusal{503, MessageArchiveSeparate}
		}
	}
	return nil
}

func missing(err error) bool {
	return errors.Is(err, syscall.ENOENT)
}

type archiveDirectory struct {
	fd int
}

func (d archiveDirectory) close() {
	syscall.Close(d.fd)
}

func (d archiveDirectory) entry(name string) (unix.Stat_t, error) {
	var info unix.Stat_t
	err := unix.Fstatat(d.fd, name, &info, unix.AT_SYMLINK_NOFOLLOW)
	return info, err
}

func (d archiveDirectory) names() (map[string]bool, error) {
	fd, err := syscall.Openat(d.fd, ".", syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	listing := os.NewFile(uintptr(fd), "archive")
	defer listing.Close()
	entries, err := listing.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	names := map[string]bool{}
	for _, entry := range entries {
		names[entry.Name()] = true
	}
	return names, nil
}

func (d archiveDirectory) read(name string) ([]byte, syscall.Stat_t, error) {
	var info syscall.Stat_t
	fd, err := syscall.Openat(d.fd, name, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, info, err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	if err := syscall.Fstat(fd, &info); err != nil || info.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return nil, info, err
	}
	content, err := io.ReadAll(file)
	return content, info, err
}

func (d archiveDirectory) open(name string, flags int) (int, error) {
	return syscall.Openat(d.fd, name, flags|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
}

func openArchive(options Options, db DB, root string) (archiveDirectory, error) {
	var identity store.Value
	err := db.QueryRow("SELECT value FROM settings WHERE key='recording_storage_id'").Scan(&identity)
	if errors.Is(err, sql.ErrNoRows) {
		return archiveDirectory{}, ErrArchiveUninitialised
	}
	if err != nil {
		return archiveDirectory{}, err
	}
	fd, err := syscall.Open(root, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_CLOEXEC, 0)
	if missing(err) {
		return archiveDirectory{}, ErrArchiveUninitialised
	}
	if err != nil {
		return archiveDirectory{}, err
	}
	dir := archiveDirectory{fd}
	if err := dir.verify(options, identityText(identity)); err != nil {
		dir.close()
		return archiveDirectory{}, err
	}
	return dir, nil
}

func (d archiveDirectory) verify(options Options, identity string) error {
	return d.verifyLayout(options, identity, false)
}

func (d archiveDirectory) verifyLayout(options Options, identity string, initializing bool) error {
	actual, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(d.fd))
	if err != nil {
		return err
	}
	if err := archiveSeparate(options, actual); err != nil {
		return err
	}
	names, err := d.names()
	if err != nil {
		return err
	}
	if identity == "" {
		return ErrArchiveUninitialised
	}
	marker, err := archiveMarker(identity)
	if err != nil {
		return err
	}
	if !names[".owner"] {
		if len(names) > 0 {
			return &Refusal{503, MessageArchiveNotEmpty}
		}
		return ErrArchiveUninitialised
	}
	content, owner, err := d.read(".owner")
	if errors.Is(err, syscall.ELOOP) || (err == nil && owner.Mode&syscall.S_IFMT != syscall.S_IFREG) {
		return &Refusal{503, MessageArchiveOwner}
	}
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
		info, err := d.entry(archiveLifecycle)
		if err != nil {
			return err
		}
		if info.Mode&unix.S_IFMT != unix.S_IFDIR || info.Mode&0o077 != 0 {
			return &Refusal{503, MessageArchiveForeign}
		}
	}
	for _, name := range []string{"assets", "staging"} {
		info, err := d.entry(name)
		if missing(err) {
			if initializing {
				continue
			}
			return ErrArchiveUninitialised
		}
		if err != nil {
			return err
		}
		if info.Mode&unix.S_IFMT != unix.S_IFDIR {
			return &Refusal{503, MessageArchiveSymlinks}
		}
	}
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
	archive, err := openArchive(options, db, root)
	if err != nil {
		return nil, err
	}
	defer archive.close()
	gone := &Refusal{404, MessageAssetMissing}
	assets, err := archive.open("assets", syscall.O_RDONLY|syscall.O_DIRECTORY)
	if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.ENOTDIR) {
		return nil, &Refusal{503, MessageArchiveSymlinks}
	}
	if err != nil {
		return nil, gone
	}
	defer syscall.Close(assets)
	fd, err := syscall.Openat(assets, string(hash)+".bin", syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, gone
	}
	file := os.NewFile(uintptr(fd), string(hash)+".bin")
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		file.Close()
		return nil, gone
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG || info.Size > ArchiveAssetLimit {
		file.Close()
		return nil, &Refusal{503, MessageAssetInvalid}
	}
	return file, nil
}
