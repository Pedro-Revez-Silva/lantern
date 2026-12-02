package routes

import (
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"sync"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const metadataSourcesPath = "manage/metadata-sources"
const metadataSourcesRefused = "Metadata sources are managed by an unrestricted native server administrator."

var metadataSourceReviewPath = regexp.MustCompile(`^reviews/([a-f0-9]{32})(?:/(confirm|discard)|/art/([a-f0-9]{32})/(poster|backdrop))?$`)

type metadataSourceCheck struct {
	OK      bool                             `json:"ok"`
	At      int64                            `json:"at"`
	Message string                           `json:"message"`
	Server  jsjson.Optional[*metadataServer] `json:"server"`
}

type metadataSources struct {
	jellyfin                 jellyfinMetadataOptions
	lock                     sync.Mutex
	tmdbCheck, jellyfinCheck *metadataSourceCheck
}

func newMetadataSources(lookup func(string) (string, bool), client *http.Client) *metadataSources {
	return &metadataSources{jellyfin: newJellyfinMetadataOptions(lookup, client)}
}

func newJellyfinMetadataOptions(lookup func(string) (string, bool), client *http.Client) jellyfinMetadataOptions {
	text := func(name string) string {
		v, _ := lookup(name)
		return jsstring.Trim(v)
	}
	return jellyfinMetadataOptions{
		address:  text("LANTERN_JELLYFIN_IMPORT_URL"),
		key:      text("LANTERN_JELLYFIN_IMPORT_API_KEY"),
		user:     text("LANTERN_JELLYFIN_IMPORT_USER"),
		mappings: text("LANTERN_JELLYFIN_IMPORT_LIBRARIES"),
		client:   client,
	}
}

func metadataAdministrator(s *api.Scope) error {
	if s.Profile.AgeLimit != nil {
		return api.Fail(403, metadataSourcesRefused)
	}
	_, err := s.RequireNonDemoAdministrator()
	var authority *api.Error
	if errors.As(err, &authority) {
		return api.Fail(403, metadataSourcesRefused)
	}
	return err
}

func sourceMessage(err error, fallback string) string {
	var failure *api.Error
	if errors.As(err, &failure) {
		return failure.Message
	}
	return fallback
}

func (h MetadataService) sourceConfiguration(r *api.Request) (jellyfinMetadataConfig, error) {
	var config jellyfinMetadataConfig
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		var err error
		config, err = h.sources.jellyfin.configuration(s, h.media)
		return err
	})
	return config, err
}

func (h MetadataService) sourceGuard(s *api.Scope, revision string) error {
	if err := metadataAdministrator(s); err != nil {
		return err
	}
	config, err := h.sources.jellyfin.configuration(s, h.media)
	if err != nil || config.revision != revision {
		return api.Fail(409, jellyfinMetadataStale)
	}
	return nil
}

func sourceQuery(r *api.Request, names ...string) bool {
	seen := map[string]bool{}
	for _, pair := range r.SearchPairs() {
		if seen[pair[0]] || !slices.Contains(names, pair[0]) {
			return false
		}
		seen[pair[0]] = true
	}
	return true
}

func (h MetadataService) metadataSourceRoute(r *api.Request) (api.Response, error) {
	read := r.HTTP.Method == http.MethodGet
	bucket, limit := "write", 20
	if read {
		bucket, limit = "read", 240
	}
	if err := r.RateLimit("metadata-sources:"+bucket+":"+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(metadataAdministrator); err != nil {
		return api.Response{}, err
	}
	rest := r.Param("rest")
	if read && rest == "jellyfin/items" {
		if !sourceQuery(r, "library", "kind", "start") {
			return api.Response{}, api.Fail(400, api.MessageInvalidFields)
		}
		library, _ := r.SearchParam("library")
		kind, _ := r.SearchParam("kind")
		raw, _ := r.SearchParam("start")
		start, ok := metadataInt(api.Number(raw), 0, 1000000)
		if !ok || !jellyfinBrowseLibrary.MatchString(library) || kind != "movie" && kind != "series" {
			return api.Response{}, api.Fail(400, api.MessageInvalidFields)
		}
		return h.metadataSourceBrowse(r, library, kind, start)
	}
	if !sourceQuery(r) {
		return api.Response{}, api.Fail(400, api.MessageInvalidFields)
	}
	match := metadataSourceReviewPath.FindStringSubmatch(rest)
	if read {
		switch {
		case rest == "":
			return h.metadataSourceStatus(r)
		case match != nil && match[3] != "":
			return h.metadataSourceReviewArt(r, match[1], match[3], match[4])
		case match != nil && match[2] == "":
			return h.metadataSourceReview(r, match[1])
		}
	}
	if r.HTTP.Method == http.MethodPost {
		switch {
		case rest == "tmdb/check" || rest == "jellyfin/check":
			if _, err := r.ReadJSON(); err != nil {
				return api.Response{}, err
			}
			return h.metadataSourceCheck(r, rest == "tmdb/check")
		case rest == "reviews":
			return h.metadataSourceCreate(r)
		case match != nil && match[2] == "confirm":
			return h.metadataSourceConfirm(r, match[1])
		case match != nil && match[2] == "discard":
			return h.metadataSourceDiscard(r, match[1])
		}
	}
	return api.Response{}, api.Fail(404, "Unknown metadata sources endpoint.")
}

type metadataSourceBatch struct {
	Kind    string `json:"kind"`
	Start   int64  `json:"start"`
	Count   int    `json:"count"`
	Total   int64  `json:"total"`
	Applied any    `json:"applied"`
	At      int64  `json:"at"`
}

type metadataSourceLibraryStatus struct {
	ID      string                `json:"id"`
	Name    string                `json:"name"`
	Kind    string                `json:"kind"`
	Online  bool                  `json:"online"`
	Batches []metadataSourceBatch `json:"batches"`
}

type metadataSourcePending struct {
	ID      string `json:"id"`
	Digest  string `json:"digest"`
	Expires int64  `json:"expiresAt"`
}

type metadataSourceRecent struct {
	ID        string `json:"id"`
	At        int64  `json:"at"`
	TitleID   string `json:"titleId"`
	TitleName string `json:"titleName"`
	Fields    any    `json:"fields"`
}

type metadataSourceStatus struct {
	TMDB struct {
		Configured bool                 `json:"configured"`
		Language   string               `json:"language"`
		Country    string               `json:"country"`
		Check      *metadataSourceCheck `json:"check"`
	} `json:"tmdb"`
	Jellyfin struct {
		Configured bool                          `json:"configured"`
		Problem    *string                       `json:"problem"`
		Check      *metadataSourceCheck          `json:"check"`
		Libraries  []metadataSourceLibraryStatus `json:"libraries"`
	} `json:"jellyfin"`
	Pending *metadataSourcePending `json:"pending"`
	Recent  []metadataSourceRecent `json:"recent"`
}

func metadataSourceBatches(s *api.Scope, revision, library string) ([]metadataSourceBatch, error) {
	out := []metadataSourceBatch{}
	rows, err := s.Query(`SELECT kind,start,total,payload,receipt,confirmed_at FROM metadata_source_reviews
		WHERE state='confirmed' AND config_revision=? AND library_id=? ORDER BY confirmed_at DESC LIMIT 50`, revision, library)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var batch metadataSourceBatch
		var plans, receipt string
		if err := rows.Scan(&batch.Kind, &batch.Start, &batch.Total, &plans, &receipt, &batch.At); err != nil {
			return nil, err
		}
		parsed, err := jsjson.Parse(plans)
		if err != nil {
			return nil, api.ErrUnproven
		}
		batch.Count = lenOfMetadataArray(parsed)
		data, err := jsjson.Parse(receipt)
		if err != nil {
			return nil, api.ErrUnproven
		}
		batch.Applied = metadataField(data, "titles")
		out = append(out, batch)
	}
	return out, rows.Err()
}

func (h MetadataService) metadataSourceStatus(r *api.Request) (api.Response, error) {
	var out metadataSourceStatus
	out.TMDB.Configured, out.TMDB.Language, out.TMDB.Country = h.tmdb.token != "", h.tmdb.language, h.tmdb.country
	out.Jellyfin.Configured = h.sources.jellyfin.configured()
	out.Jellyfin.Libraries = []metadataSourceLibraryStatus{}
	out.Recent = []metadataSourceRecent{}
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		h.sources.lock.Lock()
		out.TMDB.Check, out.Jellyfin.Check = h.sources.tmdbCheck, h.sources.jellyfinCheck
		h.sources.lock.Unlock()
		if out.Jellyfin.Configured {
			config, err := h.sources.jellyfin.configuration(s, h.media)
			if err != nil {
				problem := sourceMessage(err, jellyfinMetadataUnreachable)
				out.Jellyfin.Problem = &problem
			} else {
				for _, m := range config.mappings {
					batches, err := metadataSourceBatches(s, config.revision, m.library.ID)
					if err != nil {
						return err
					}
					out.Jellyfin.Libraries = append(out.Jellyfin.Libraries, metadataSourceLibraryStatus{
						ID: m.library.ID, Name: m.library.Name, Kind: m.library.Kind, Online: m.online, Batches: batches,
					})
				}
			}
		}
		var pending metadataSourcePending
		err := s.QueryRow(`SELECT id,digest,expires_at FROM metadata_source_reviews
			WHERE profile_id=? AND account_id=? AND state='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 1`,
			s.Profile.ID, s.Profile.AccountID, s.Now()).Scan(&pending.ID, &pending.Digest, &pending.Expires)
		if err == nil {
			out.Pending = &pending
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		rows, err := s.Query(`SELECT c.id,c.at,c.title_id,t.name,c.fields FROM metadata_source_changes c
			JOIN titles t ON t.id=c.title_id ORDER BY c.at DESC,c.id LIMIT 20`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var change metadataSourceRecent
			var fields string
			if err := rows.Scan(&change.ID, &change.At, &change.TitleID, &change.TitleName, &fields); err != nil {
				return err
			}
			change.Fields, err = jsjson.Parse(fields)
			if err != nil {
				return api.ErrUnproven
			}
			out.Recent = append(out.Recent, change)
		}
		return rows.Err()
	})
	return presentationResponse(out), err
}

func (h MetadataService) metadataSourceCheck(r *api.Request, tmdb bool) (api.Response, error) {
	check := &metadataSourceCheck{}
	if tmdb {
		switch {
		case h.tmdb.token == "":
			check.Message = "TMDB is not configured. Set LANTERN_TMDB_TOKEN and restart Lantern."
		default:
			data, err := h.tmdb.get(r.Context(), r.Kernel(), "configuration")
			if err != nil {
				check.Message = sourceMessage(err, "TMDB could not be reached.")
			} else {
				switch metadataField(data, "images").(type) {
				case *jsjson.Object, []any:
					check.OK, check.Message = true, "TMDB answered with this server’s token."
				default:
					check.Message = "TMDB returned an unexpected answer."
				}
			}
		}
	} else {
		config, err := h.sourceConfiguration(r)
		var server metadataServer
		if err == nil {
			server, err = config.server(r.Context())
		}
		check.Server = jsjson.Some[*metadataServer](nil)
		if err == nil {
			check.OK, check.Message, check.Server = true, "Jellyfin accepted the import key.", jsjson.Some(&server)
		} else {
			check.Message = sourceMessage(err, "Jellyfin could not be reached.")
		}
	}
	check.At = r.Now()
	if err := r.Read(metadataAdministrator); err != nil {
		return api.Response{}, err
	}
	h.sources.lock.Lock()
	if tmdb {
		h.sources.tmdbCheck = check
	} else {
		h.sources.jellyfinCheck = check
	}
	h.sources.lock.Unlock()
	return h.metadataSourceStatus(r)
}

type metadataBrowseItem struct {
	Ref       string  `json:"ref"`
	Name      string  `json:"name"`
	Year      *int64  `json:"year"`
	Poster    bool    `json:"hasPoster"`
	Backdrop  bool    `json:"hasBackdrop"`
	Match     string  `json:"match"`
	TitleName *string `json:"titleName"`
}

func jellyfinMetadataRef(serverID, itemID string) string {
	return api.Digest("jellyfin:" + serverID + ":" + itemID)[:32]
}

func metadataInvalidRef(start int64, index int) string {
	return api.Digest("invalid:" + strconv.FormatInt(start, 10) + ":" + strconv.Itoa(index))[:32]
}

func (h MetadataService) metadataSourceBrowse(r *api.Request, library, kind string, start int64) (api.Response, error) {
	config, err := h.sourceConfiguration(r)
	if err != nil {
		return api.Response{}, err
	}
	mapping, err := config.mapping(library, kind)
	if err != nil {
		return api.Response{}, err
	}
	server, err := config.server(r.Context())
	if err != nil {
		return api.Response{}, err
	}
	guard := func(s *api.Scope) error { return h.sourceGuard(s, config.revision) }
	if err := r.Read(guard); err != nil {
		return api.Response{}, err
	}
	data, err := config.page(r.Context(), mapping, server.id, kind, start)
	if err != nil {
		return api.Response{}, err
	}
	items := make([]metadataBrowseItem, 0, len(data.items))
	err = r.Read(func(s *api.Scope) error {
		if err := guard(s); err != nil {
			return err
		}
		for index, item := range data.items {
			out := metadataBrowseItem{Ref: metadataInvalidRef(start, index), Name: "Unreadable Jellyfin item", Match: "no-path"}
			if item != nil && item.name != "" {
				out.Name = item.name
			}
			if item != nil && item.valid {
				out.Ref, out.Year = jellyfinMetadataRef(server.id, item.id), item.year
				out.Poster, out.Backdrop = item.poster != "", item.backdrop != ""
				local := mapping.mapPath(item.path)
				switch {
				case item.path == "":
				case local == "":
					out.Match = "outside"
				default:
					var names []string
					var err error
					if kind == "movie" {
						names, err = metadataBrowseNames(s, `SELECT t.name FROM files f JOIN titles t ON t.id=f.title_id
							WHERE f.path=? AND f.present=1 AND f.source='library'`, local)
					} else {
						names, err = metadataBrowseNames(s, `SELECT DISTINCT t.name FROM files f JOIN titles t ON t.id=f.title_id
							WHERE f.path>? AND f.path<? AND f.present=1 AND f.source='library' LIMIT 2`, local+"/", local+"0")
					}
					if err != nil {
						return err
					}
					out.Match = "not-catalogued"
					if len(names) == 1 {
						out.TitleName = &names[0]
						if names[0] != "" {
							out.Match = "catalogued"
						}
					}
				}
			}
			items = append(items, out)
		}
		return nil
	})
	return presentationResponse(struct {
		Library string               `json:"library"`
		Kind    string               `json:"kind"`
		Start   int64                `json:"start"`
		Total   int64                `json:"total"`
		Items   []metadataBrowseItem `json:"items"`
	}{library, kind, start, data.total, items}), err
}

func metadataBrowseNames(s *api.Scope, query string, args ...any) ([]string, error) {
	rows, err := s.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}
