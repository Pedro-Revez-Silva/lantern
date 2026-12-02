package media

import (
	"database/sql"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"

	"lantern/internal/jsjson"
	"lantern/internal/store"
)

const (
	MessageGone      = "The media file is no longer available. Rescan the library."
	MessageOutside   = "The file is outside the configured library."
	MessageRetention = "The media file is unavailable while its retention review is unresolved."
)

type Refusal struct {
	Status  int
	Message string
}

func (r *Refusal) Error() string { return r.Message }

type DB interface {
	QueryRow(query string, args ...any) store.Row
	Query(query string, args ...any) (*sql.Rows, error)
}

type pathResult struct {
	actual string
	err    error
}

type Resolver struct {
	point      bool
	options    Options
	db         DB
	config     *Configuration
	denied     []string
	readable   []string
	schema     map[string]bool
	segmentSQL string
	fs         *filesystem
	paths      map[string]pathResult
	download   *downloadLookup
	batch      *batch
}

func NewResolver(options Options, db DB) *Resolver {
	return &Resolver{options: options, db: db, fs: newFilesystem(), paths: map[string]pathResult{}, batch: newBatch()}
}

func (r *Resolver) FilesystemCalls() int { return r.fs.Syscalls }

func (r *Resolver) Options() Options { return r.options }

func (r *Resolver) Libraries() Configuration {
	if r.config == nil {
		config := r.options.resolve(r.fs)
		r.config = &config
	}
	return *r.config
}

func (r *Resolver) deniedRoots() []string {
	if r.denied == nil {
		r.denied = append([]string{}, r.options.deniedRoots(r.fs)...)
	}
	return r.denied
}

func (r *Resolver) readableRoots() []string {
	if r.readable == nil {
		roots := append([]string{}, r.Libraries().AuthorizedRoots()...)
		extra := []string{r.options.DownloadRoot}
		if r.options.Demo {
			extra = append(extra, DemoRoot)
		}
		for _, root := range extra {
			if root == "" {
				continue
			}
			absolute, err := filepath.Abs(root)
			if err != nil {
				continue
			}
			if real, err := r.fs.realpath(absolute); err == nil {
				roots = append(roots, real)
			}
		}
		r.readable = roots
	}
	return r.readable
}

func (r *Resolver) Table(name string) (bool, error) {
	if r.schema == nil {
		names, err := jsjson.Marshal(knownTables)
		if err != nil {
			return false, err
		}
		rows, err := r.all("SELECT name,CASE WHEN name='episode_file_segments' THEN sql END sql FROM sqlite_master WHERE type='table' AND name IN (SELECT value FROM json_each(?))", string(names))
		if err != nil {
			return false, err
		}
		r.schema = map[string]bool{}
		for _, row := range rows {
			if table, ok := row["name"].Text(); ok {
				if table == "episode_file_segments" && !r.schema[table] {
					r.segmentSQL = row.text("sql")
				}
				r.schema[table] = true
			}
		}
	}
	if present, known := r.schema[name]; known || slices.Contains(knownTables, name) {
		return present, nil
	}
	row, err := r.one("SELECT 1 one FROM sqlite_master WHERE type='table' AND name=?", name)
	if err != nil {
		return false, err
	}
	r.schema[name] = row != nil
	return row != nil, nil
}

var knownTables = []string{
	"title_redirects", "media_default_promotions", "metadata_source_identities", "jellyfin_migrations", "episode_file_segments",
	"episode_part_sets", "episode_segment_progress", "catalogued_file_identities", "combined_download_imports", "combined_episode_sets",
	"episode_part_members", "media_file_availability",
}

type fileIdentity struct {
	device, inode, size, mtime string
	regular                    bool
}

func identityOf(path string) (fileIdentity, error) {
	info, err := system{}.stat(path)
	if err != nil {
		return fileIdentity{}, err
	}
	return identityFrom(info), nil
}

func identityFrom(info syscall.Stat_t) fileIdentity {
	return fileIdentity{
		device:  strconv.FormatUint(uint64(info.Dev), 10),
		inode:   strconv.FormatUint(info.Ino, 10),
		size:    strconv.FormatInt(info.Size, 10),
		mtime:   strconv.FormatInt(info.Mtim.Sec*1_000_000_000+info.Mtim.Nsec, 10),
		regular: info.Mode&syscall.S_IFMT == syscall.S_IFREG,
	}
}

func (r *Resolver) MediaPath(path string) (string, error) {
	if known, ok := r.paths[path]; ok {
		return known.actual, known.err
	}
	actual, err := r.mediaPath(path)
	r.paths[path] = pathResult{actual, err}
	return actual, err
}

func (r *Resolver) mediaPath(path string) (string, error) {
	gone := &Refusal{404, MessageGone}
	actual, err := r.fs.realpath(path)
	if err != nil {
		return "", gone
	}
	identity, err := r.fs.identity(actual)
	if err != nil || !identity.regular {
		return "", gone
	}
	if r.fs.canRead(actual) != nil {
		return "", gone
	}
	for _, root := range r.deniedRoots() {
		if inside(root, actual) {
			return "", &Refusal{403, MessageOutside}
		}
	}
	unavailable, err := r.LifecycleUnavailable(actual, identity.device, identity.inode)
	if err != nil {
		return "", err
	}
	if unavailable {
		return "", &Refusal{404, MessageRetention}
	}
	for _, root := range r.readableRoots() {
		if inside(root, actual) {
			return actual, nil
		}
	}
	return "", &Refusal{403, MessageOutside}
}

func (r *Resolver) Readable(path string) bool {
	_, err := r.MediaPath(path)
	return err == nil
}

func (r *Resolver) LifecycleUnavailable(path, device, inode string) (bool, error) {
	present, err := r.Table("media_file_availability")
	if err != nil || !present {
		return false, err
	}
	identities, err := r.Table("catalogued_file_identities")
	if err != nil {
		return false, err
	}
	if !identities {
		return true, nil
	}
	if r.point {
		return r.pointLifecycle(path, device, inode)
	}
	if _, err := r.lifecycleRows(); err != nil {
		return false, err
	}
	return r.batch.lifePaths[path] || r.batch.lifeIdentities[identityKey(device, inode)], nil
}
