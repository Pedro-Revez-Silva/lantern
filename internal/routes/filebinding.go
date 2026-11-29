package routes

import (
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	bindingTitleUnavailable = "This title is not available."
	bindingFileUnavailable  = "This file is not available for correction."
	bindingUnknownEndpoint  = "Unknown file binding endpoint."
	bindingPartsRegistered  = "This file is one reviewed part of a joined episode. It plays, keeps its history and changes only with that whole episode; nothing was changed."
	bindingLostSource       = "This media has a conflicting operation or changed ownership. Nothing was changed; review it again."
)

var bindingPreviewID = regexp.MustCompile(`^[a-f0-9]{32}$`)
var bindingDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

var fileBindingTables = []store.Table{
	{Name: "file_binding_previews", Columns: []string{"id", "digest", "profile_id", "account_id", "file_id", "base_revision", "from_title_id", "from_episode_id", "to_title_id", "to_episode_id", "device", "inode", "size", "mtime", "note", "created_at", "expires_at", "confirmed_at", "correction_id"}},
	{Name: "file_binding_corrections", Columns: []string{"actor_id", "actor_account_id", "preview_id", "note"}},
	{Name: "title_seasons", Columns: []string{"title_id", "number", "name", "episode_count", "loaded"}},
	{Name: "download_files", Columns: []string{"job_id", "file_index", "file_id"}},
	{Name: "interests", Columns: []string{"title_id", "withdrawn"}},
}

type fileBindingRoutes struct{ media media.Options }

func (b fileBindingRoutes) route(withheld string) api.Route {
	return api.Route{Group: LibraryScanGroup, Method: "*", Path: "manage/file-bindings/*", Tables: fileBindingTables,
		Withheld: withheld, NotReady: libraryScanNotReady, Handle: b.handle}
}

func (b fileBindingRoutes) handle(r *api.Request) (api.Response, error) {
	maximum := 20
	if r.HTTP.Method == http.MethodGet {
		maximum = 120
	}
	if err := r.RateLimit("file-bindings:"+r.Device, maximum); err != nil {
		return api.Response{}, err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	rest := strings.TrimPrefix(path, "manage/file-bindings")
	var parts []string
	for _, part := range strings.Split(rest, "/") {
		if part == "" {
			continue
		}
		decoded, err := url.PathUnescape(part)
		if err != nil || jsstring.Length(decoded) > 100 {
			return api.Response{}, api.Fail(404, bindingUnknownEndpoint)
		}
		parts = append(parts, decoded)
	}
	switch r.HTTP.Method {
	case http.MethodGet:
		switch {
		case len(parts) == 2 && parts[0] == "titles":
			return b.read(r, func(v bindingView) (any, error) { return v.sources(parts[1]) })
		case len(parts) == 2 && parts[0] == "targets":
			return b.read(r, func(v bindingView) (any, error) { return v.target(parts[1]) })
		case len(parts) == 1 && parts[0] == "targets":
			query, _ := r.SearchParam("q")
			if jsstring.Length(query) > 100 {
				return api.Response{}, api.Fail(400, "Search with a shorter title name.")
			}
			return b.read(r, func(v bindingView) (any, error) { return v.search(query) })
		}
	case http.MethodPost:
		if slices.Equal(parts, []string{"previews"}) {
			return b.preview(r)
		}
		if len(parts) == 3 && parts[0] == "previews" && bindingPreviewID.MatchString(parts[1]) && parts[2] == "confirm" {
			return b.confirm(r, parts[1])
		}
	}
	return api.Response{}, api.Fail(404, bindingUnknownEndpoint)
}

func bindingAdmin(s *api.Scope) error {
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, "Demo profiles cannot correct file bindings. Use a native administrator.")
	}
	return scanAdministrator(s)
}

type bindingView struct {
	*api.Scope
	options  media.Options
	resolver *media.Resolver
}

func (b fileBindingRoutes) view(scope *api.Scope) bindingView {
	return bindingView{scope, b.media, media.NewPointResolver(b.media, scope)}
}

func (b fileBindingRoutes) read(r *api.Request, work func(bindingView) (any, error)) (api.Response, error) {
	var detail any
	err := r.Read(func(s *api.Scope) error {
		if err := bindingAdmin(s); err != nil {
			return err
		}
		var err error
		detail, err = work(b.view(s))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(detail), nil
}

func (v bindingView) visibleTitle(id any) (media.Row, error) {
	row, err := firstRow(v.Scope, "SELECT * FROM titles WHERE id=?", id)
	if err != nil || row == nil {
		return nil, err
	}
	allowed, err := v.Visible(id, row["age_rating"])
	if !allowed || err != nil {
		return nil, err
	}
	return row, nil
}

type bindingSource struct {
	file, title media.Row
	identity    scanIdentity
	stat        syscall.Stat_t
}

func (s bindingSource) claimResource() api.ClaimResource {
	return api.FileScope(scanText(s.file, "id"), scanText(s.file, "library_id"), uint64(s.stat.Dev), s.stat.Ino)
}

func (v bindingView) inspect(file media.Row) (syscall.Stat_t, string, error) {
	var info syscall.Stat_t
	if scanInt(file, "present") != 1 {
		return info, "missing", nil
	}
	origin := scanText(file, "source")
	if origin != "library" && origin != "download" {
		return info, "origin", nil
	}
	path, ok := file["path"].Text()
	if !ok || !strings.HasPrefix(path, "/") {
		return info, "", api.ErrUnproven
	}
	count, err := bindingCount(v, "SELECT COUNT(*) n FROM files WHERE path=?", path)
	if err != nil {
		return info, "", err
	}
	if count != 1 {
		return info, "duplicate", nil
	}
	if err := syscall.Lstat(path, &info); err != nil {
		return info, "missing", nil
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return info, "not-regular", nil
	}
	physical := scanIdentityOf(info)
	reserved, err := firstRow(v, "SELECT 1 FROM combined_episode_sets WHERE file_id=? OR path=? OR (device=? AND inode=?) LIMIT 1",
		file["id"].JS(), path, physical.device, physical.inode)
	if err != nil || reserved != nil {
		return info, "combined", err
	}
	if parts, err := v.resolver.Table("episode_part_members"); err != nil {
		return info, "", err
	} else if parts {
		member, err := firstRow(v, "SELECT 1 FROM episode_part_members WHERE file_id=? OR path=? OR (device=? AND inode=?) LIMIT 1",
			file["id"].JS(), path, physical.device, physical.inode)
		if err != nil || member != nil {
			return info, "parts", err
		}
	}
	real, err := media.Realpath(path)
	if err != nil {
		return info, "missing", nil
	}
	if real != path {
		return info, "not-regular", nil
	}
	if origin == "library" {
		id := scanText(file, "library_id")
		var library *media.Library
		for _, configured := range v.resolver.Libraries().Libraries {
			if id != "" && configured.ID == id || id == "" && configured.Physical != "" && scanInside(configured.Physical, path) {
				library = &configured
				break
			}
		}
		if library == nil || !library.Online || library.Problem != "" || library.Physical == "" {
			return info, "library-offline", nil
		}
		if !(scanRoot{Library: *library}).contains(path) {
			return info, "outside-library", nil
		}
	} else {
		root, err := media.Realpath(v.options.DownloadRoot)
		if err != nil || !scanInside(root, path) {
			return info, "outside-library", nil
		}
	}
	if _, err := v.resolver.MediaPath(path); err != nil {
		if known, ok := err.(*media.Refusal); ok && known.Status == 404 {
			return info, "missing", nil
		}
		return info, "outside-library", nil
	}
	return info, "", nil
}

func (v bindingView) correctable(id any) (bindingSource, error) {
	file, err := firstRow(v, "SELECT rowid rid,* FROM files WHERE id=?", id)
	if err != nil {
		return bindingSource{}, err
	}
	title, err := v.visibleTitle(file["title_id"].JS())
	if err != nil {
		return bindingSource{}, err
	}
	if file == nil || title == nil {
		return bindingSource{}, api.Fail(404, bindingFileUnavailable)
	}
	stat, reason, err := v.inspect(file)
	if err != nil {
		return bindingSource{}, err
	}
	if reason != "" {
		status, message := 409, "This file is outside the authorized media folders."
		switch reason {
		case "missing":
			status, message = 404, bindingFileUnavailable
		case "library-offline":
			message = "This file’s library is offline or invalid. Restore it before correcting the file."
		case "duplicate":
			message = "This physical file is catalogued more than once. Resolve the duplicate first."
		case "origin":
			message = "Only library and downloaded files can be corrected."
		case "combined":
			message = "This file holds reviewed episode ranges. Combined episode sources cannot be corrected as one file."
		case "parts":
			message = bindingPartsRegistered
		}
		return bindingSource{}, api.Fail(status, message)
	}
	return bindingSource{file, title, scanIdentityOf(stat), stat}, nil
}

func bindingCount(q recordingQueries, sql string, args ...any) (int, error) {
	row, err := firstRow(q, sql, args...)
	return scanInt(row, "n"), err
}

func bindingRevision(q recordingQueries, file any) (media.Row, error) {
	return firstRow(q, "SELECT revision,correction_id FROM file_binding_current WHERE file_id=?", file)
}

func bindingObject(pairs ...any) *jsjson.Object {
	value := jsjson.NewObject()
	for index := 0; index < len(pairs); index += 2 {
		value.Set(pairs[index].(string), pairs[index+1])
	}
	return value
}
