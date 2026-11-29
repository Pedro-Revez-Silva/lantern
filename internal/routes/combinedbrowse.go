package routes

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	combinedPath               = "manage/combined-episodes"
	combinedUnavailable        = "This file is not available for registration. Browse the folder again."
	combinedLibraryChanged     = "This library changed or went offline. Browse it again."
	combinedFolderChanged      = "This folder changed or is unavailable. Browse the library again."
	combinedRegistered         = "Already registered as reviewed episode ranges."
	combinedCatalogued         = "Already catalogued or imported. Only previously uncatalogued files can be registered."
	combinedLinked             = "This file has another hard link, so Lantern cannot prove it was never catalogued."
	combinedReviewMS           = 600000
	combinedReplayMS           = 86400000
	combinedPageSize           = 100
	combinedMaxDirectoryDepth  = 16
	combinedMaxDirectoryLength = 5000
)

var combinedCursor = regexp.MustCompile(`^[0-9]{1,5}$`)

type combinedRoutes struct {
	media  media.Options
	runner *mediaproc.Runner
	vod    *vodRoutes
}

func (c *combinedRoutes) browseRoutes(withheld string) []api.Route {
	tables := []store.Table{
		{Name: "combined_episode_staging", Columns: []string{"id", "kind", "profile_id", "account_id", "library_id", "library_digest", "path", "relative", "device", "inode", "size", "mtime", "data", "created_at", "expires_at", "confirmed_at"}},
	}
	return []api.Route{
		{Group: LibraryScanGroup, Method: http.MethodGet, Path: combinedPath + "/*", Where: combinedBrowseMatch,
			Tables: tables, Withheld: withheld, NotReady: libraryScanNotReady, Handle: c.browse},
		{Group: LibraryScanGroup, Method: http.MethodGet, Path: combinedPath + "/*", Where: combinedCandidateMatch,
			Tables: tables, Withheld: withheld, NotReady: libraryScanNotReady, Handle: c.inspectCandidate},
		{Group: LibraryScanGroup, Method: http.MethodGet, Path: combinedPath + "/*", Where: combinedTitleMatch,
			Tables: combinedTitleTables, Withheld: withheld, NotReady: libraryScanNotReady, Handle: c.titleRegistrations},
		{Group: LibraryScanGroup, Method: http.MethodPost, Path: combinedPath + "/*", Where: combinedCancelMatch,
			Tables: tables, Withheld: withheld, NotReady: libraryScanNotReady, Handle: c.cancel},
	}
}

func combinedPathParts(path string) []string {
	var parts []string
	for _, segment := range strings.Split(strings.TrimPrefix(path, combinedPath), "/") {
		if segment == "" {
			continue
		}
		decoded, err := url.PathUnescape(segment)
		if err != nil || jsstring.Length(decoded) > 100 {
			return nil
		}
		parts = append(parts, decoded)
	}
	return parts
}

func combinedBrowseMatch(path string) bool {
	parts := combinedPathParts(path)
	return slices.Equal(parts, []string{"libraries"}) || len(parts) == 2 && parts[0] == "directories"
}

func combinedCancelMatch(path string) bool {
	parts := combinedPathParts(path)
	return len(parts) == 3 && (parts[0] == "previews" || parts[0] == "conversions") && parts[2] == "cancel"
}

func combinedRequestParts(r *api.Request) []string {
	return combinedPathParts(combinedRequestPath(r))
}

func combinedRequestPath(r *api.Request) string {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	return path
}

func combinedRate(r *api.Request) error {
	path := combinedRequestPath(r)
	bucket, maximum := "combined-episodes:", 30
	if r.HTTP.Method == http.MethodGet {
		maximum = 120
		switch {
		case strings.Contains(path, "/conversions/"):
			bucket, maximum = "combined-conversion-inspect:", 20
		case strings.Contains(path, "/candidates/"):
			maximum = 20
		}
	}
	return r.RateLimit(bucket+r.Device, maximum)
}

func combinedAdmin(s *api.Scope) error {
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, "Demo profiles cannot register combined episodes. Use a native administrator.")
	}
	return scanAdministrator(s)
}

func (c combinedRoutes) browse(r *api.Request) (api.Response, error) {
	if err := combinedRate(r); err != nil {
		return api.Response{}, err
	}
	parts := combinedRequestParts(r)
	if parts[0] == "libraries" {
		return c.libraries(r)
	}
	return c.directory(r, parts[1])
}

func (c combinedRoutes) cancel(r *api.Request) (api.Response, error) {
	if err := combinedRate(r); err != nil {
		return api.Response{}, err
	}
	if _, err := shaped(r, true, nil); err != nil {
		return api.Response{}, err
	}
	id := combinedRequestParts(r)[1]
	err := r.Write(func(w *api.Writing) error {
		if err := combinedAdmin(&w.Scope); err != nil {
			return err
		}
		if !bindingPreviewID.MatchString(id) {
			return api.Fail(404, combinedUnavailable)
		}
		_, err := w.Exec(`DELETE FROM combined_episode_staging
			WHERE id=? AND kind='preview' AND profile_id=? AND account_id=? AND confirmed_at IS NULL`,
			id, w.Profile.ID, w.Profile.AccountID)
		return err
	})
	return api.JSON(struct {
		OK bool `json:"ok"`
	}{true}), err
}

func combinedPrune(w *api.Writing, now int64) error {
	if _, err := w.Exec("DELETE FROM combined_episode_staging WHERE kind<>'preview' AND expires_at<?", now); err != nil {
		return err
	}
	if _, err := w.Exec(`DELETE FROM combined_episode_staging WHERE kind='preview' AND expires_at<?
		AND (confirmed_at IS NULL OR confirmed_at<?)`, now, now-combinedReplayMS); err != nil {
		return err
	}
	_, err := w.Exec(`DELETE FROM combined_episode_staging WHERE profile_id=? AND kind<>'preview' AND id NOT IN
		(SELECT id FROM combined_episode_staging WHERE profile_id=? AND kind<>'preview' ORDER BY created_at DESC LIMIT 199)`,
		w.Profile.ID, w.Profile.ID)
	return err
}

type combinedToken struct {
	kind, path, relative, data string
	identity                   scanIdentity
}

func (t combinedToken) save(w *api.Writing, libraryID, libraryDigest string, now int64) (string, error) {
	id := randomID()
	_, err := w.Exec(`INSERT INTO combined_episode_staging
		(id,kind,profile_id,account_id,library_id,library_digest,path,relative,device,inode,size,mtime,created_at,expires_at,data)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, t.kind, w.Profile.ID, w.Profile.AccountID, libraryID, libraryDigest, t.path, t.relative,
		t.identity.device, t.identity.inode, t.identity.size, t.identity.mtime, now, now+combinedReviewMS, t.data)
	return id, err
}

func combinedOnline(library media.Library) bool {
	return library.Online && library.Problem == "" && library.Physical != "" && library.Kind != "movies"
}

func (c combinedRoutes) stagedLibrary(row media.Row) (media.Library, error) {
	for _, library := range c.media.Resolve().Libraries {
		if library.ID == scanText(row, "library_id") && combinedOnline(library) &&
			(scanRoot{Library: library}).contains(scanText(row, "path")) &&
			media.CombinedLibraryDigest(library) == scanText(row, "library_digest") {
			return library, nil
		}
	}
	return media.Library{}, api.Fail(409, combinedLibraryChanged)
}

func combinedDirToken(path, relative string) (combinedToken, bool) {
	var stat syscall.Stat_t
	if syscall.Lstat(path, &stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		return combinedToken{}, false
	}
	identity := scanIdentityOf(stat)
	identity.size, identity.mtime = "0", "0"
	return combinedToken{"directory", path, relative, "{}", identity}, true
}

type combinedLibraryDTO struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"`
	Root string `json:"root"`
}

func (c combinedRoutes) libraries(r *api.Request) (api.Response, error) {
	if err := r.Read(combinedAdmin); err != nil {
		return api.Response{}, err
	}
	now := r.Now()
	configured := c.media.Resolve().Libraries
	libraries := []combinedLibraryDTO{}
	err := r.Write(func(w *api.Writing) error {
		if err := combinedAdmin(&w.Scope); err != nil {
			return err
		}
		if err := combinedPrune(w, now); err != nil {
			return err
		}
		for _, library := range configured {
			if !combinedOnline(library) {
				continue
			}
			token, ok := combinedDirToken(library.Physical, "")
			if !ok {
				continue
			}
			id, err := token.save(w, library.ID, media.CombinedLibraryDigest(library), now)
			if err != nil {
				return err
			}
			libraries = append(libraries, combinedLibraryDTO{library.ID, library.Name, library.Kind, id})
		}
		return nil
	})
	return api.JSON(struct {
		Libraries []combinedLibraryDTO `json:"libraries"`
	}{libraries}), err
}

func stagedCombined(s *api.Scope, kind, id string, now int64) (media.Row, error) {
	if !bindingPreviewID.MatchString(id) {
		return nil, api.Fail(404, combinedUnavailable)
	}
	row, err := firstRow(s, "SELECT * FROM combined_episode_staging WHERE id=? AND kind=? AND profile_id=? AND account_id=?",
		id, kind, s.Profile.ID, s.Profile.AccountID)
	if err != nil {
		return nil, err
	}
	if row == nil || kind != "preview" && api.Number(row["expires_at"].JS()) <= float64(now) {
		return nil, api.Fail(404, combinedUnavailable)
	}
	return row, nil
}

type combinedDirEntry struct {
	name        string
	isDirectory bool
}

func combinedList(row media.Row) ([]combinedDirEntry, error) {
	path, ok := row["path"].Text()
	if !ok || !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, api.ErrUnproven
	}
	canonical, err := media.Realpath(path)
	if err != nil || canonical != path {
		return nil, api.Fail(409, combinedFolderChanged)
	}
	dir, err := os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, api.Fail(409, combinedFolderChanged)
	}
	defer dir.Close()
	var stat syscall.Stat_t
	if syscall.Fstat(int(dir.Fd()), &stat) != nil {
		return nil, api.Fail(409, combinedFolderChanged)
	}
	identity := scanIdentityOf(stat)
	actual, err := os.Readlink("/proc/self/fd/" + strconv.FormatUint(uint64(dir.Fd()), 10))
	if err != nil || actual != path || identity.device != scanText(row, "device") || identity.inode != scanText(row, "inode") {
		return nil, api.Fail(409, combinedFolderChanged)
	}
	listed, err := dir.ReadDir(combinedMaxDirectoryLength + 1)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, api.Fail(409, combinedFolderChanged)
	}
	if len(listed) > combinedMaxDirectoryLength {
		return nil, api.Fail(409, "This folder has too many entries to browse.")
	}
	entries := make([]combinedDirEntry, 0, len(listed))
	for _, entry := range listed {
		name := jsstring.Decode([]byte(entry.Name()))
		if strings.HasPrefix(name, ".") || !entry.IsDir() && (!entry.Type().IsRegular() || scanMIME[scanExtension(name)] == "") {
			continue
		}
		entries = append(entries, combinedDirEntry{name, entry.IsDir()})
	}
	slices.SortStableFunc(entries, func(a, b combinedDirEntry) int {
		if a.isDirectory != b.isDirectory {
			if a.isDirectory {
				return -1
			}
			return 1
		}
		return slices.Compare(jsstring.Units(a.name), jsstring.Units(b.name))
	})
	return entries, nil
}

type combinedDirectoryLibrary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type combinedDirectoryDTO struct {
	Library   combinedDirectoryLibrary `json:"library"`
	Folder    string                   `json:"folder"`
	Parent    *string                  `json:"parent"`
	Entries   []any                    `json:"entries"`
	Next      *string                  `json:"next"`
	ExpiresAt int64                    `json:"expiresAt"`
}

type combinedDirectoryVideo struct {
	Kind            string  `json:"kind"`
	Name            string  `json:"name"`
	ConversionToken *string `json:"conversionToken"`
	Token           *string `json:"token"`
	Status          string  `json:"status"`
	Reason          *string `json:"reason"`
	SizeBytes       int64   `json:"sizeBytes"`
}

func (c combinedRoutes) directory(r *api.Request, id string) (api.Response, error) {
	now := r.Now()
	var row media.Row
	var library media.Library
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		var err error
		row, err = stagedCombined(s, "directory", id, now)
		if err != nil {
			return err
		}
		library, err = c.stagedLibrary(row)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	entries, err := combinedList(row)
	if err != nil {
		return api.Response{}, err
	}
	offset := 0
	if cursor, exists := r.SearchParam("cursor"); exists {
		if !combinedCursor.MatchString(cursor) {
			return api.Response{}, api.Fail(400, "Choose a page of this folder.")
		}
		offset, _ = strconv.Atoi(cursor)
	}
	path, relative := scanText(row, "path"), scanText(row, "relative")
	pageEntries := []any{}
	var parent, next *string
	end := min(offset+combinedPageSize, len(entries))
	if end < len(entries) {
		cursor := strconv.Itoa(end)
		next = &cursor
	}
	err = r.Write(func(w *api.Writing) error {
		if err := combinedAdmin(&w.Scope); err != nil {
			return err
		}
		current, err := stagedCombined(&w.Scope, "directory", id, now)
		if err != nil {
			return err
		}
		if _, err := c.stagedLibrary(current); err != nil {
			return err
		}
		if token, ok := combinedDirToken(path, relative); !ok || token.identity.device != scanText(row, "device") || token.identity.inode != scanText(row, "inode") {
			return api.Fail(409, combinedFolderChanged)
		}
		if err := combinedPrune(w, now); err != nil {
			return err
		}
		digest := scanText(row, "library_digest")
		for _, entry := range entries[min(offset, end):end] {
			item, err := entry.record(w, library, digest, path, relative, now)
			if err != nil {
				return err
			}
			if item != nil {
				pageEntries = append(pageEntries, item)
			}
		}
		if relative != "" {
			parentFolder := filepath.Dir(relative)
			if parentFolder == "." {
				parentFolder = ""
			}
			token, ok := combinedDirToken(filepath.Dir(path), parentFolder)
			if !ok {
				return api.Fail(409, combinedFolderChanged)
			}
			id, err := token.save(w, library.ID, digest, now)
			if err != nil {
				return err
			}
			parent = &id
		}
		return nil
	})
	return api.JSON(combinedDirectoryDTO{
		Library: combinedDirectoryLibrary{library.ID, library.Name}, Folder: relative, Parent: parent,
		Entries: pageEntries, Next: next, ExpiresAt: now + combinedReviewMS,
	}), err
}

func (entry combinedDirEntry) record(w *api.Writing, library media.Library, digest, parent, folder string, now int64) (any, error) {
	path := filepath.Join(parent, entry.name)
	if !(scanRoot{Library: library}).contains(path) {
		return nil, nil
	}
	relative := filepath.Join(folder, entry.name)
	if entry.isDirectory {
		if strings.Count(relative, "/")+1 >= combinedMaxDirectoryDepth {
			return nil, nil
		}
		token, ok := combinedDirToken(path, relative)
		if !ok {
			return nil, nil
		}
		id, err := token.save(w, library.ID, digest, now)
		return struct {
			Kind  string `json:"kind"`
			Name  string `json:"name"`
			Token string `json:"token"`
		}{"directory", entry.name, id}, err
	}
	var stat syscall.Stat_t
	if syscall.Lstat(path, &stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return nil, nil
	}
	identity := scanIdentityOf(stat)
	status, reason, err := combinedProvenance(&w.Scope, path, identity)
	if err != nil {
		return nil, err
	}
	if status == "" && stat.Nlink != 1 {
		status, reason = "linked", combinedLinked
	}
	token := combinedToken{"candidate", path, relative, "{}", identity}
	item := combinedDirectoryVideo{Kind: "video", Name: entry.name, SizeBytes: stat.Size}
	switch status {
	case "":
		status = "candidate"
		id, saveErr := token.save(w, library.ID, digest, now)
		item.Token, err = &id, saveErr
	case "catalogued":
		var files []media.Row
		files, err = scanRows(w, "SELECT id FROM files WHERE path=? LIMIT 2", path)
		if err == nil && len(files) == 1 {
			data, _ := jsjson.Marshal(struct {
				Purpose string `json:"purpose"`
				FileID  any    `json:"fileId"`
			}{"conversion", files[0]["id"].JS()})
			token.data = string(data)
			id, saveErr := token.save(w, library.ID, digest, now)
			item.ConversionToken, err = &id, saveErr
		}
	}
	item.Status = status
	if reason != "" {
		item.Reason = &reason
	}
	return item, err
}

func combinedProvenance(s *api.Scope, path string, identity scanIdentity) (string, string, error) {
	var registered, catalogued bool
	err := s.QueryRow(`SELECT EXISTS(SELECT 1 FROM combined_episode_sets WHERE path=?1 OR (device=?2 AND inode=?3)),
		EXISTS(SELECT 1 FROM files WHERE path=?1)
		OR EXISTS(SELECT 1 FROM catalogued_file_identities WHERE path=?1 OR (device=?2 AND inode=?3))
		OR EXISTS(SELECT 1 FROM library_probes WHERE path=?1 OR (device=?2 AND inode=?3))
		OR EXISTS(SELECT 1 FROM file_binding_corrections WHERE device=?2 AND inode=?3)`,
		path, identity.device, identity.inode).Scan(&registered, &catalogued)
	switch {
	case err != nil:
		return "", "", err
	case registered:
		return "registered", combinedRegistered, nil
	case catalogued:
		return "catalogued", combinedCatalogued, nil
	default:
		return "", "", nil
	}
}
