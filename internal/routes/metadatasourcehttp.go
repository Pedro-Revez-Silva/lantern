package routes

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

const (
	jellyfinMetadataUnreachable = "Jellyfin could not be reached. Nothing was changed."
	jellyfinMetadataRefused     = "Jellyfin refused the import API key. Check the server configuration."
	jellyfinMetadataUnreadable  = "Jellyfin returned an answer Lantern could not read. Nothing was changed."
	jellyfinMetadataOff         = "The Jellyfin import is not configured on this server."
	jellyfinMetadataStale       = "The Jellyfin connection, its library mappings or its server changed since this review. Review again; nothing was changed."
	jellyfinMetadataChanged     = "Lantern’s catalogue changed while Jellyfin was being read. Review again; nothing was changed."
	jellyfinImageLimit          = 4 * 1048576
)

var (
	jellyfinMetadataKey     = regexp.MustCompile(`^[A-Za-z0-9._~-]{16,256}$`)
	jellyfinMetadataTag     = regexp.MustCompile(`^[A-Za-z0-9]{1,64}$`)
	jellyfinMetadataLibrary = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)
	jellyfinBrowseLibrary   = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	jellyfinMetadataTMDB    = regexp.MustCompile(`^[1-9][0-9]{0,9}$`)
)

type jellyfinMetadataOptions struct {
	address, key, user, mappings string
	client                       *http.Client
}

type jellyfinMetadataMapping struct {
	library       media.Library
	remote, local string
	parent        *string
	online        bool
}

type jellyfinMetadataConfig struct {
	base     *url.URL
	key      string
	user     *string
	mappings []jellyfinMetadataMapping
	revision string
	client   *http.Client
}

func jellyfinMetadataGUID(value any) string {
	text, _ := value.(string)
	id := strings.ToLower(strings.ReplaceAll(text, "-", ""))
	if metadataReviewID.MatchString(id) {
		return id
	}
	return ""
}

func cleanMetadataPath(value string, trim bool) string {
	if !strings.HasPrefix(value, "/") || strings.ContainsRune(value, 0) || jsstring.Length(value) > 4096 {
		return ""
	}
	if trim {
		value = strings.TrimRight(value, "/")
	}
	clean := path.Clean(value)
	if !trim && len(value) > 1 && strings.HasSuffix(value, "/") {
		clean += "/"
	}
	if clean != value {
		return ""
	}
	return value
}

func (m jellyfinMetadataMapping) mapPath(source string) string {
	if rel, ok := strings.CutPrefix(source, m.remote+"/"); ok && rel != "" {
		return path.Join(m.local, rel)
	}
	return ""
}

func jellyfinMetadataBase(raw string) (*url.URL, error) {
	base, err := url.Parse(raw)
	if err != nil {
		return nil, api.Fail(503, "The Jellyfin import URL is not a valid address.")
	}
	base.Scheme = strings.ToLower(base.Scheme)
	if base.Scheme != "http" && base.Scheme != "https" || base.User != nil || base.RawQuery != "" || base.Fragment != "" {
		return nil, api.Fail(503, "The Jellyfin import URL must be a plain http(s) address without credentials.")
	}
	if base.Hostname() == "" || strings.ContainsAny(base.Hostname(), "%") {
		return nil, api.Fail(503, "The Jellyfin import URL is not a valid address.")
	}
	base.Host = strings.ToLower(base.Host)
	port := base.Port()
	if port != "" {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return nil, api.Fail(503, "The Jellyfin import URL is not a valid address.")
		}
	}
	if base.Scheme == "http" && port == "80" || base.Scheme == "https" && port == "443" {
		base.Host = strings.TrimSuffix(base.Host, ":"+port)
	}
	base.Path = strings.TrimRight(base.Path, "/") + "/"
	if base.RawPath != "" {
		base.RawPath = strings.TrimRight(base.RawPath, "/") + "/"
	}
	base.ForceQuery = false
	return base, nil
}

func (o jellyfinMetadataOptions) configured() bool {
	return o.address != "" || o.key != "" || o.mappings != ""
}

func (o jellyfinMetadataOptions) configuration(s *api.Scope, options media.Options) (jellyfinMetadataConfig, error) {
	var out jellyfinMetadataConfig
	if !o.configured() {
		return out, api.Fail(503, jellyfinMetadataOff)
	}
	if o.address == "" || o.key == "" || o.mappings == "" {
		return out, api.Fail(503, "Set the Jellyfin import URL, API key and library mappings together, then restart Lantern.")
	}
	base, err := jellyfinMetadataBase(o.address)
	if err != nil {
		return out, err
	}
	if !jellyfinMetadataKey.MatchString(o.key) {
		return out, api.Fail(503, "The Jellyfin import API key is malformed.")
	}
	if o.user != "" {
		user := jellyfinMetadataGUID(o.user)
		if user == "" {
			return out, api.Fail(503, "The Jellyfin import user id is malformed.")
		}
		out.user = &user
	}
	value, err := jsjson.Parse(o.mappings)
	if err != nil {
		return out, api.Fail(503, "The Jellyfin library mappings are not valid JSON.")
	}
	check := metadataList(16, api.Field{Name: "library", Check: api.Text(api.Matches(jellyfinMetadataLibrary))},
		api.Field{Name: "path", Check: api.Text(api.Length(1, 4096))},
		api.Field{Name: "jellyfinLibrary", Check: api.Text(api.Length(32, 36)), Optional: true})
	raw, ok := check(value)
	if !ok || len(raw.([]*jsjson.Object)) == 0 {
		return out, api.Fail(503, "The Jellyfin library mappings are malformed.")
	}
	libraries := media.NewResolver(options, s).Libraries().Libraries
	facts := [][]any{}
	seen := map[string]bool{}
	for _, entry := range raw.([]*jsjson.Object) {
		remote := cleanMetadataPath(metadataField(entry, "path").(string), true)
		if remote == "" || remote == "/" {
			return out, api.Fail(503, "A Jellyfin library path must be an absolute, normalised folder.")
		}
		id := metadataField(entry, "library").(string)
		index := slices.IndexFunc(libraries, func(l media.Library) bool { return l.ID == id })
		if index < 0 {
			return out, api.Fail(503, "A Jellyfin mapping names a library Lantern does not have.")
		}
		library := libraries[index]
		mapping := jellyfinMetadataMapping{library: library, remote: remote, local: library.Physical, online: library.Online && library.Problem == "" && library.Physical != ""}
		if mapping.local == "" {
			mapping.local = library.Path
		}
		if parent := metadataField(entry, "jellyfinLibrary"); parent != nil {
			value := jellyfinMetadataGUID(parent)
			if value == "" {
				return out, api.Fail(503, "A Jellyfin library id is malformed.")
			}
			mapping.parent = &value
		}
		if seen[id] {
			return out, api.Fail(503, "Each Lantern library can be mapped once.")
		}
		seen[id] = true
		out.mappings = append(out.mappings, mapping)
		facts = append(facts, []any{id, mapping.local, remote, mapping.parent})
	}
	for i, a := range out.mappings {
		for j, b := range out.mappings {
			if i != j && (a.remote == b.remote || strings.HasPrefix(a.remote, b.remote+"/")) {
				return out, api.Fail(503, "Jellyfin library paths must not contain one another.")
			}
		}
	}
	out.base, out.key, out.client = base, o.key, o.client
	revision := jsjson.NewObject()
	revision.Set("base", base.String())
	revision.Set("key", api.Digest("lantern-jellyfin-import:"+o.key))
	revision.Set("user", out.user)
	revision.Set("mappings", facts)
	out.revision, err = metadataDigest(revision)
	return out, err
}

func (c jellyfinMetadataConfig) mapping(library, kind string) (jellyfinMetadataMapping, error) {
	for _, m := range c.mappings {
		if m.library.ID != library {
			continue
		}
		if !m.online {
			return m, api.Fail(503, "This Lantern library is offline. Nothing was read.")
		}
		if m.library.Kind != "mixed" && (m.library.Kind == "movies") != (kind == "movie") {
			return m, api.Fail(400, "This library does not hold this kind of title.")
		}
		return m, nil
	}
	return jellyfinMetadataMapping{}, api.Fail(404, "This library is not mapped to Jellyfin.")
}

func (c jellyfinMetadataConfig) get(ctx context.Context, endpoint string, parameters []metadataParameter, accept string, limit int64) (int, string, []byte, error) {
	ref, err := url.Parse(endpoint)
	if err != nil {
		return 0, "", nil, api.Fail(500, jellyfinMetadataUnreachable)
	}
	target := c.base.ResolveReference(ref)
	if target.Scheme != c.base.Scheme || target.Host != c.base.Host || !strings.HasPrefix(target.EscapedPath(), c.base.EscapedPath()) || target.User != nil {
		return 0, "", nil, api.Fail(500, jellyfinMetadataUnreachable)
	}
	target.RawQuery = metadataQuery(parameters)
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", target.String(), nil)
	if err != nil {
		return 0, "", nil, api.Fail(502, jellyfinMetadataUnreachable)
	}
	metadataHeaders(req, `MediaBrowser Client="Lantern", Device="Lantern server", DeviceId="lantern-metadata-import", Version="1", Token="`+c.key+`"`, accept)
	res, err := c.client.Do(req)
	if err != nil {
		return 0, "", nil, api.Fail(502, jellyfinMetadataUnreachable)
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 301, 302, 303, 307, 308:
		return 0, "", nil, api.Fail(502, jellyfinMetadataUnreachable)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return res.StatusCode, "", nil, nil
	}
	if res.ContentLength > limit {
		return 413, "", nil, nil
	}
	data, err := readMetadataBody(res, limit)
	if errors.Is(err, errMetadataOversize) {
		return 413, "", nil, nil
	}
	if err != nil {
		return 0, "", nil, api.Fail(502, jellyfinMetadataUnreachable)
	}
	return res.StatusCode, res.Header.Get("Content-Type"), data, nil
}

func (c jellyfinMetadataConfig) getJSON(ctx context.Context, endpoint string, query ...metadataParameter) (*jsjson.Object, error) {
	status, _, raw, err := c.get(ctx, endpoint, query, "application/json", 4*1048576)
	if err != nil {
		return nil, err
	}
	switch status {
	case 401, 403:
		return nil, api.Fail(502, jellyfinMetadataRefused)
	case 404:
		return nil, api.Fail(404, "Jellyfin no longer has this library or item.")
	case 200:
	default:
		return nil, api.Fail(502, jellyfinMetadataUnreachable)
	}
	data, err := jsjson.Parse(jsstring.Decode(raw))
	object, ok := data.(*jsjson.Object)
	if err != nil || !ok {
		return nil, api.Fail(502, jellyfinMetadataUnreadable)
	}
	return object, nil
}

func jellyfinShortText(value any, maximum int) string {
	text, _ := value.(string)
	var clean strings.Builder
	for i := 0; i < len(text); {
		r, size := jsstring.DecodeRune(text[i:])
		if r < 32 || r == 127 {
			clean.WriteByte(' ')
		} else {
			clean.WriteString(text[i : i+size])
		}
		i += size
	}
	return metadataText(jsstring.Trim(clean.String()), maximum)
}

type metadataServer struct {
	id      string
	Name    string `json:"name"`
	Version string `json:"version"`
}

func (c jellyfinMetadataConfig) server(ctx context.Context) (metadataServer, error) {
	info, err := c.getJSON(ctx, "System/Info")
	if err != nil {
		return metadataServer{}, err
	}
	id := jellyfinMetadataGUID(metadataField(info, "Id"))
	if id == "" {
		return metadataServer{}, api.Fail(502, jellyfinMetadataUnreadable)
	}
	name := jellyfinShortText(metadataField(info, "ServerName"), 100)
	if name == "" {
		name = "Jellyfin"
	}
	return metadataServer{id: id, Name: name, Version: jellyfinShortText(metadataField(info, "Version"), 40)}, nil
}

type jellyfinMetadataItem struct {
	id, name, path, series, overview, poster, backdrop string
	year, tmdb                                         *int64
	genres                                             []string
	valid                                              bool
}

func sourceItem(raw any, kind, serverID string) *jellyfinMetadataItem {
	id := jellyfinMetadataGUID(metadataField(raw, "Id"))
	if id == "" {
		return nil
	}
	item := &jellyfinMetadataItem{
		id: id, name: jellyfinShortText(metadataField(raw, "Name"), 300),
		series:   jellyfinMetadataGUID(metadataField(raw, "SeriesId")),
		overview: metadataText(metadataField(raw, "Overview"), 4000), genres: []string{},
	}
	rawPath, _ := metadataField(raw, "Path").(string)
	item.path = cleanMetadataPath(rawPath, false)
	if y, ok := metadataInt(metadataField(raw, "ProductionYear"), 1870, 2100); ok {
		item.year = &y
	}
	for _, g := range metadataArray(metadataField(raw, "Genres"), 30) {
		if name := jellyfinShortText(g, 100); name != "" && !slices.Contains(item.genres, name) {
			item.genres = append(item.genres, name)
		}
		if len(item.genres) == 20 {
			break
		}
	}
	if ids, ok := metadataField(raw, "ProviderIds").(*jsjson.Object); ok {
		for _, key := range ids.Keys() {
			if jsunicode.ToLower(key) == "tmdb" {
				v, _ := metadataField(ids, key).(string)
				if jellyfinMetadataTMDB.MatchString(v) {
					n, _ := strconv.ParseInt(v, 10, 64)
					if n <= 2147483647 {
						item.tmdb = &n
					}
				}
				break
			}
		}
	}
	if tag, _ := metadataField(metadataField(raw, "ImageTags"), "Primary").(string); jellyfinMetadataTag.MatchString(tag) {
		item.poster = tag
	}
	if images := metadataArray(metadataField(raw, "BackdropImageTags"), 1); len(images) == 1 {
		if tag, _ := images[0].(string); jellyfinMetadataTag.MatchString(tag) {
			item.backdrop = tag
		}
	}
	server := jellyfinMetadataGUID(metadataField(raw, "ServerId"))
	item.valid = metadataField(raw, "Type") == kind && item.name != "" && (server == "" || server == serverID) &&
		(kind != "Episode" || item.series != "")
	return item
}

type metadataSourcePage struct {
	items []*jellyfinMetadataItem
	total int64
}

func (c jellyfinMetadataConfig) page(ctx context.Context, mapping jellyfinMetadataMapping, serverID, kind string, start int64) (metadataSourcePage, error) {
	itemType, limit := "Movie", 50
	if kind == "series" {
		itemType, limit = "Series", 20
	}
	query := []metadataParameter{
		{"Recursive", "true"}, {"IncludeItemTypes", itemType}, {"Fields", "Path,ProviderIds,Overview,Genres"},
		{"SortBy", "SortName,ProductionYear"}, {"SortOrder", "Ascending"}, {"StartIndex", strconv.FormatInt(start, 10)},
		{"Limit", strconv.Itoa(limit)}, {"EnableUserData", "false"}, {"EnableTotalRecordCount", "true"},
	}
	if mapping.parent != nil {
		query = append(query, metadataParameter{"ParentId", *mapping.parent})
	}
	if c.user != nil {
		query = append(query, metadataParameter{"userId", *c.user})
	}
	data, err := c.getJSON(ctx, "Items", query...)
	if err != nil {
		return metadataSourcePage{}, err
	}
	items, ok := metadataField(data, "Items").([]any)
	total, valid := metadataInt(metadataField(data, "TotalRecordCount"), 0, metadataSafeInt)
	if !ok || !valid || len(items) > limit {
		return metadataSourcePage{}, api.Fail(502, jellyfinMetadataUnreadable)
	}
	out := metadataSourcePage{total: total}
	for _, row := range items {
		out.items = append(out.items, sourceItem(row, itemType, serverID))
	}
	return out, nil
}

func (c jellyfinMetadataConfig) episodes(ctx context.Context, serverID, seriesID string, guard func() error) ([]*jellyfinMetadataItem, error) {
	out := []*jellyfinMetadataItem{}
	for start := 0; ; start += 500 {
		query := []metadataParameter{
			{"ParentId", seriesID}, {"Recursive", "true"}, {"IncludeItemTypes", "Episode"}, {"Fields", "Path"},
			{"SortBy", "SortName"}, {"StartIndex", strconv.Itoa(start)}, {"Limit", "500"}, {"EnableImages", "false"},
			{"EnableUserData", "false"}, {"EnableTotalRecordCount", "true"},
		}
		if c.user != nil {
			query = append(query, metadataParameter{"userId", *c.user})
		}
		data, err := c.getJSON(ctx, "Items", query...)
		if err != nil {
			return nil, err
		}
		if err := guard(); err != nil {
			return nil, err
		}
		items, ok := metadataField(data, "Items").([]any)
		total, valid := metadataInt(metadataField(data, "TotalRecordCount"), -metadataSafeInt, metadataSafeInt)
		if !ok || !valid || len(items) > 500 {
			return nil, api.Fail(502, jellyfinMetadataUnreadable)
		}
		if total > 2000 {
			return nil, nil
		}
		for _, row := range items {
			if ep := sourceItem(row, "Episode", serverID); ep != nil && ep.valid && ep.series == seriesID {
				out = append(out, ep)
			}
		}
		if len(items) < 500 || int64(start+500) >= total {
			return out, nil
		}
	}
}
