package media

import (
	"database/sql"
	"errors"
	"strconv"
	"syscall"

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

type Resolver struct {
	options    Options
	db         DB
	config     *Configuration
	denied     []string
	tables     map[string]bool
	FileChecks int
}

func NewResolver(options Options, db DB) *Resolver {
	return &Resolver{options: options, db: db, tables: map[string]bool{}}
}

func (r *Resolver) Options() Options { return r.options }

func (r *Resolver) Libraries() Configuration {
	if r.config == nil {
		config := r.options.Resolve()
		r.config = &config
	}
	return *r.config
}

func (r *Resolver) deniedRoots() []string {
	if r.denied == nil {
		r.denied = append([]string{}, r.options.DeniedRoots()...)
	}
	return r.denied
}

func (r *Resolver) readableRoots() []string {
	roots := append([]string{}, r.Libraries().AuthorizedRoots()...)
	if r.options.DownloadRoot != "" {
		if real, err := Realpath(r.options.DownloadRoot); err == nil {
			roots = append(roots, real)
		}
	}
	return roots
}

func (r *Resolver) Table(name string) (bool, error) {
	if present, known := r.tables[name]; known {
		return present, nil
	}
	var found any
	err := r.db.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		r.tables[name] = false
		return false, nil
	}
	if err != nil {
		return false, err
	}
	r.tables[name] = true
	return true, nil
}

type fileIdentity struct {
	device, inode, size, mtime string
	regular                    bool
}

func identityOf(path string) (fileIdentity, error) {
	var info syscall.Stat_t
	if err := syscall.Stat(path, &info); err != nil {
		return fileIdentity{}, err
	}
	return fileIdentity{
		device:  strconv.FormatUint(uint64(info.Dev), 10),
		inode:   strconv.FormatUint(info.Ino, 10),
		size:    strconv.FormatInt(info.Size, 10),
		mtime:   strconv.FormatInt(info.Mtim.Sec*1_000_000_000+info.Mtim.Nsec, 10),
		regular: info.Mode&syscall.S_IFMT == syscall.S_IFREG,
	}, nil
}

func (r *Resolver) MediaPath(path string) (string, error) {
	r.FileChecks++
	gone := &Refusal{404, MessageGone}
	actual, err := Realpath(path)
	if err != nil {
		return "", gone
	}
	identity, err := identityOf(actual)
	if err != nil || !identity.regular {
		return "", gone
	}
	if syscall.Access(actual, 4) != nil {
		return "", gone
	}
	for _, root := range r.deniedRoots() {
		if inside(root, actual) {
			return "", &Refusal{403, MessageOutside}
		}
	}
	unavailable, err := r.lifecycleUnavailable(actual, identity.device, identity.inode)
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

func (r *Resolver) lifecycleUnavailable(path, device, inode string) (bool, error) {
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
	var found any
	err = r.db.QueryRow(`SELECT 1 FROM media_file_availability a JOIN files f ON f.id=a.file_id
    WHERE a.state<>'available' AND ((? IS NOT NULL AND f.id=?) OR (? IS NOT NULL AND f.path=?) OR (
      a.state<>'purged' AND ? IS NOT NULL AND EXISTS (SELECT 1 FROM catalogued_file_identities i WHERE i.file_id=f.id AND i.device=? AND i.inode=?)
    )) LIMIT 1`, nil, nil, path, path, device, device, inode).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}
