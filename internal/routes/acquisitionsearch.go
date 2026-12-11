package routes

import (
	"context"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type acquisitionAccess struct {
	ctx             context.Context
	kernel          *api.Kernel
	read            func(func(*api.Scope) error) error
	write           func(func(*api.Writing) error) error
	claim           func(context.Context, string, []api.ClaimResource, func(*api.Scope) error) (*api.Claim, error)
	background      bool
	readAfterImport func(func(*api.Scope) error) error
}

func acquisitionRequest(r *api.Request) acquisitionAccess {
	return acquisitionAccess{ctx: r.Context(), kernel: r.Kernel(), read: r.Read, write: r.Write, claim: r.AcquireClaim}
}

type releaseCandidate struct {
	ID        string                        `json:"id"`
	Name      string                        `json:"name"`
	Indexer   string                        `json:"indexer"`
	IndexerID float64                       `json:"indexerId"`
	Size      int64                         `json:"size"`
	Seeders   *float64                      `json:"seeders"`
	Height    *int                          `json:"height"`
	Rejected  []string                      `json:"rejected"`
	Warnings  []string                      `json:"warnings"`
	Evidence  []string                      `json:"evidence"`
	Series    jsjson.Optional[*seriesMatch] `json:"series"`
}

const seriesAcquisitionWarning = "Confirm the requested season scope. Scene/broadcast numbers require explicit file-to-episode mapping after download."

var (
	releaseHeight = regexp.MustCompile(`(?i)\b(2160|1080|720|576|480)[pi]\b`)
	releaseCamera = regexp.MustCompile(`(?i)\b(?:hdcam|camrip|telesync|hdts|cam|ts)\b`)
	releaseYear   = regexp.MustCompile(`(?:^|[\s\p{Zs}._(\[-])((?:19|20)\d{2})`)
	releaseWords  = regexp.MustCompile(`[^a-z0-9]+`)
	releasePTPT   = regexp.MustCompile(`(?i)(?:\bpt[ ._-]?pt\b|portugu[eê]s[ ._-]*(?:de[ ._-]*)?portugal|portuguese[ ._-]*portugal|portugal[ ._-]*portuguese)`)
)

var acquisitionLanguages = map[string][]string{
	"en": {"english", "eng"}, "pt": {"portuguese", "portugues", "por"},
	"es": {"spanish", "spa", "espanol"}, "fr": {"french", "fra", "fre"},
	"de": {"german", "deu", "ger"}, "ja": {"japanese", "jpn"},
	"ko": {"korean", "kor"}, "zh": {"chinese", "zho", "chi"},
	"it": {"italian", "ita"}, "ru": {"russian", "rus"},
}

func acquisitionAudioMatches(tags []string, language string) bool {
	for _, tag := range tags {
		lower := jsunicode.ToLower(tag)
		if lower == jsunicode.ToLower(language) || slices.Contains(acquisitionLanguages[language], lower) {
			return true
		}
	}
	return false
}

func acquisitionSubstring(text string, limit int) string {
	units := jsstring.Units(text)
	return jsstring.FromUnits(units[:min(limit, len(units))])
}

func stripReleaseTitle(name string, names []string) string {
	units := jsstring.Units(name)
	for end := 1; end <= len(units); end++ {
		if slices.Contains(names, acquisitionName(jsstring.FromUnits(units[:end]))) {
			return jsstring.FromUnits(units[end:])
		}
	}
	return ""
}

func torrentProtocol(value any) bool {
	return value == "torrent" || value == float64(1)
}

func releaseIndexer(indexers any, id any) *jsjson.Object {
	rows, _ := indexers.([]any)
	for _, raw := range rows {
		if row, ok := raw.(*jsjson.Object); ok {
			value, _ := row.Get("id")
			if value == id {
				return row
			}
		}
	}
	return nil
}

func releaseString(value any, fallback string) string {
	if !vod.Truthy(value) {
		return fallback
	}
	return api.JSString(value)
}

type ptPTIndexer struct {
	id   float64
	name string
}

func (a *acquisitionRoutes) ptPTIndexer() ptPTIndexer {
	return ptPTIndexer{jsstring.ToNumber(a.env.PTPTIndexerID), a.env.PTPTIndexerName}
}

func ptPTIndexerBinding(id, name string) []any {
	binding := []any{nil}
	if n := jsstring.ToNumber(id); n != 0 && !math.IsNaN(n) && !math.IsInf(n, 0) {
		binding[0] = n
	}
	if jsstring.Trim(name) != "" {
		binding = append(binding, acquisitionName(name))
	}
	return binding
}

func (p ptPTIndexer) matches(releaseIndexerID float64, indexer *jsjson.Object) bool {
	if p.id == 0 || releaseIndexerID != p.id || vod.Optional(indexer, "id") != p.id {
		return false
	}
	if jsstring.Trim(p.name) == "" {
		return true
	}
	expected := acquisitionName(p.name)
	return expected != "" && acquisitionName(releaseString(vod.Optional(indexer, "definitionName"), downloaderValue(indexer, "name"))) == expected
}

func assessAcquisitionRelease(title media.Row, original string, policy downloadJobPolicy, release, indexer *jsjson.Object, regional ptPTIndexer) releaseCandidate {
	out := releaseCandidate{Rejected: []string{}, Warnings: []string{}, Evidence: []string{}}
	out.IndexerID, _ = vod.Optional(release, "indexerId").(float64)
	out.Name = acquisitionSubstring(downloaderValue(release, "title"), 500)
	out.Indexer = acquisitionSubstring(releaseString(vod.Optional(indexer, "name"), releaseString(vod.Optional(release, "indexer"), "Unknown indexer")), 100)
	if size, ok := downloaderCount(vod.Optional(release, "size")); ok {
		out.Size = size
	}
	if seeds, ok := vod.Optional(release, "seeders").(float64); ok && !math.IsInf(seeds, 0) && math.Trunc(seeds) == seeds {
		n := max(0, seeds)
		out.Seeders = &n
	}
	if match := releaseHeight.FindStringSubmatch(out.Name); match != nil {
		n, _ := strconv.Atoi(match[1])
		out.Height = &n
	}
	if out.Name == "" {
		out.Rejected = append(out.Rejected, "Release title is missing.")
	}
	if !vod.Truthy(vod.Optional(indexer, "enable")) || !torrentProtocol(vod.Optional(indexer, "protocol")) {
		out.Rejected = append(out.Rejected, "An enabled Prowlarr torrent indexer is required.")
	}
	if !torrentProtocol(vod.Optional(release, "protocol")) {
		out.Rejected = append(out.Rejected, "This downloader supports torrent releases.")
	}
	if policy.Audio == "blocked" {
		out.Rejected = append(out.Rejected, policy.Reasons...)
	}
	if releaseCamera.MatchString(out.Name) {
		out.Rejected = append(out.Rejected, "Camera/telesync recordings are excluded.")
	}
	if limit := api.Number(policy.MinHeight); limit > 0 && (out.Height == nil || float64(*out.Height) < limit) {
		out.Rejected = append(out.Rejected, "At least "+api.JSString(policy.MinHeight)+"p is required.")
	}
	if limit := api.Number(policy.MaxHeight); policy.MaxHeight != nil && (out.Height == nil || float64(*out.Height) > limit) {
		out.Rejected = append(out.Rejected, "The "+api.JSString(policy.MaxHeight)+"p cap requires an explicit matching resolution.")
	}
	external, _ := jsjson.Parse(scanText(title, "external_ids"))
	tmdb, remote := vod.Optional(external, "tmdb"), api.Number(vod.Optional(release, "tmdbId"))
	idsMatch := vod.Truthy(tmdb) && remote == api.Number(tmdb)
	names := []string{acquisitionName(scanText(title, "name"))}
	if original != "" {
		names = append(names, acquisitionName(original))
	}
	namesMatch := false
	year := api.Number(title["year"].JS())
	for _, match := range releaseYear.FindAllStringSubmatchIndex(out.Name, -1) {
		tail := out.Name[match[1]:]
		if tail != "" && jsstring.TrimStart(tail) == tail && !strings.ContainsRune("._)]-", rune(tail[0])) {
			continue
		}
		if api.Number(out.Name[match[2]:match[3]]) == year && slices.Contains(names, acquisitionName(out.Name[:match[0]])) {
			namesMatch = true
			break
		}
	}
	if !idsMatch && !(year > 0 && namesMatch) {
		out.Rejected = append(out.Rejected, "Provider identity or exact title/year evidence is missing.")
	}
	if vod.Truthy(tmdb) && remote > 0 && remote != api.Number(tmdb) {
		out.Rejected = append(out.Rejected, "This release has a different TMDB identity.")
	}
	if idsMatch {
		out.Evidence = append(out.Evidence, "TMDB identity matches.")
	} else if namesMatch {
		out.Evidence = append(out.Evidence, "Exact title and year match.")
	}
	label := stripReleaseTitle(out.Name, names)
	switch policy.Audio {
	case "pt-PT":
		if !regional.matches(out.IndexerID, indexer) {
			out.Rejected = append(out.Rejected, "The configured PT-PT Prowlarr indexer is required.")
		}
		if releasePTPT.MatchString(label) {
			out.Evidence = append(out.Evidence, "Explicit PT-PT release label.")
		} else {
			out.Rejected = append(out.Rejected, "Explicit PT-PT evidence is required; generic Portuguese/pt-BR does not qualify.")
		}
	case "original":
		tokens := releaseWords.Split(jsunicode.ToLower(label), -1)
		language := policy.OriginalLanguage
		if slices.ContainsFunc(tokens, func(token string) bool {
			return token == language || slices.Contains(acquisitionLanguages[language], token)
		}) {
			out.Evidence = append(out.Evidence, "Original-language release label: "+strings.ToUpper(policy.OriginalLanguage)+".")
		} else {
			out.Warnings = append(out.Warnings, "Original audio is not explicit in the release name. Record release-page evidence before dispatch.")
		}
	}
	if scanText(title, "kind") == "series" {
		out.Warnings = append(out.Warnings, seriesAcquisitionWarning)
	}
	return out
}

func acquisitionServiceBase(address string) (*url.URL, error) {
	base, err := canonicalServiceBase(address, false)
	if err == nil {
		base.suffix = ""
		if u, err := url.Parse(base.String()); err == nil {
			return u, nil
		}
	}
	return nil, api.Fail(503, "Check the acquisition service URL configuration.")
}

func (a *acquisitionRoutes) prowlarr(ctx context.Context, path string) (any, error) {
	if a.env.ProwlarrKey == "" {
		return nil, api.Fail(503, "Prowlarr is not configured.")
	}
	base, err := acquisitionServiceBase(a.env.ProwlarrURL)
	if err != nil {
		return nil, err
	}
	response, err := a.client.send(ctx, http.MethodGet, base.String()+path, "", downloadQBUnreachable, "X-Api-Key", a.env.ProwlarrKey, "Accept", "application/json")
	if err != nil {
		return nil, err
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		response.Body.Close()
		return nil, api.Fail(502, "Prowlarr could not complete this request. Check its configuration and indexer health.")
	}
	data, err := downloadRead(response, 3000000, "Prowlarr returned invalid metadata.")
	if err != nil {
		return nil, err
	}
	return downloadParse(data, "Prowlarr returned invalid metadata.")
}

func acquisitionForm(text string) string {
	return strings.NewReplacer("%2A", "*", "~", "%7E").Replace(url.QueryEscape(jsstring.WellFormed(text)))
}

func (a *acquisitionRoutes) search(r *api.Request) (api.Response, error) {
	if err := acquisitionSearchFamily.hit(r, r.Profile.AccountID); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, false, []api.Field{{Name: "query", Check: api.Text(api.Trim, api.Length(1, 200)), Optional: true}})
	if err != nil {
		return api.Response{}, err
	}
	policy, results, err := a.searchReleases(acquisitionRequest(r), r.Param("title"), optionalText(input, "query"), 0)
	out := jsjson.NewObject()
	out.Set("policy", policy)
	out.Set("results", results)
	return api.JSON(out), err
}

func (a *acquisitionRoutes) searchReleases(access acquisitionAccess, id, query string, indexerID float64) (*jsjson.Object, []releaseCandidate, error) {
	var title media.Row
	var original, signature string
	var policy downloadJobPolicy
	err := access.read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		var err error
		title, original, err = acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		policy, signature, err = downloadPolicyFor(s, title)
		return err
	})
	if err != nil {
		return nil, nil, err
	}
	if a.env.ProwlarrURL == "" || a.env.ProwlarrKey == "" {
		return nil, nil, api.Fail(503, "Prowlarr search is not configured.")
	}
	if query == "" {
		query = jsstring.Trim(releaseString(original, scanText(title, "name")) + " " + releaseString(title["year"].JS(), ""))
	}
	params := "query=" + acquisitionForm(query) + "&type=search&limit=100"
	regional := a.ptPTIndexer()
	if policy.Audio == "pt-PT" {
		if regional.id == 0 || math.IsNaN(regional.id) {
			return nil, nil, api.Fail(409, "Configure the PT-PT Prowlarr indexer ID before searching PT-PT acquisitions.")
		}
		indexerID = regional.id
	}
	if indexerID != 0 {
		params += "&indexerIds=" + acquisitionForm(api.JSString(indexerID))
	}
	var indexers any
	var indexerErr error
	var requests sync.WaitGroup
	requests.Go(func() {
		indexers, indexerErr = a.prowlarr(access.ctx, "api/v1/indexer")
	})
	releases, searchErr := a.prowlarr(access.ctx, "api/v1/search?"+params)
	requests.Wait()
	if indexerErr != nil {
		return nil, nil, indexerErr
	}
	if searchErr != nil {
		return nil, nil, searchErr
	}
	found, valid := releases.([]any)
	if _, ok := indexers.([]any); !valid || !ok {
		return nil, nil, api.Fail(502, "Prowlarr returned unexpected search metadata.")
	}
	results := []releaseCandidate{}
	err = access.read(func(s *api.Scope) error {
		var scope acquisitionScope
		if scanText(title, "kind") == "series" {
			var err error
			scope, err = approvedAcquisitionScope(s, id)
			if err != nil {
				return err
			}
		}
		for _, raw := range found[:min(200, len(found))] {
			release, ok := raw.(*jsjson.Object)
			if !ok {
				continue
			}
			indexer, ok := vod.Optional(release, "indexerId").(float64)
			if !ok || math.IsInf(indexer, 0) || math.Trunc(indexer) != indexer {
				continue
			}
			candidate := assessAcquisitionRelease(title, original, policy, release, releaseIndexer(indexers, indexer), regional)
			if scanText(title, "kind") == "series" {
				match, err := matchSeriesRelease(s, title, original, release, scope.Seasons)
				if err != nil {
					return err
				}
				candidate.Series = jsjson.Some(&match)
				if match.Automatic {
					candidate.Warnings = slices.DeleteFunc(candidate.Warnings, func(w string) bool { return w == seriesAcquisitionWarning })
					candidate.Evidence = append(candidate.Evidence, match.Message)
				} else {
					candidate.Warnings = append(candidate.Warnings, match.Message)
				}
			}
			candidate.ID = randomID()
			a.cacheRelease(candidate.ID, cachedRelease{id, signature, release, time.Now().Add(15 * time.Minute)})
			results = append(results, candidate)
		}
		return nil
	})
	slices.SortStableFunc(results, func(x, y releaseCandidate) int {
		if n := len(x.Rejected) - len(y.Rejected); n != 0 {
			return n
		}
		return compareReleaseCandidates(x, y, false)
	})
	return acquisitionPolicyObject(policy, signature), results, err
}

func compareReleaseCandidates(a, b releaseCandidate, coverage bool) int {
	height := func(c releaseCandidate) int {
		if c.Height == nil {
			return 0
		}
		return *c.Height
	}
	if n := height(b) - height(a); n != 0 {
		return n
	}
	if coverage {
		left, _ := a.Series.Get()
		right, _ := b.Series.Get()
		if left != nil && right != nil && len(left.EpisodeIDs) != len(right.EpisodeIDs) {
			return len(right.EpisodeIDs) - len(left.EpisodeIDs)
		}
	}
	seeds := func(c releaseCandidate) float64 {
		if c.Seeders == nil {
			return 0
		}
		return *c.Seeders
	}
	if seeds(a) > seeds(b) {
		return -1
	}
	if seeds(a) < seeds(b) {
		return 1
	}
	return 0
}

func (a *acquisitionRoutes) cacheRelease(id string, entry cachedRelease) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if _, ok := a.candidates[id]; ok {
		a.order = slices.DeleteFunc(a.order, func(v string) bool { return v == id })
	}
	if len(a.order) >= 400 {
		delete(a.candidates, a.order[0])
		a.order = a.order[1:]
	}
	a.candidates[id] = entry
	a.order = append(a.order, id)
}

func (a *acquisitionRoutes) cached(id string) (cachedRelease, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	entry, ok := a.candidates[id]
	return entry, ok && !entry.expires.Before(time.Now())
}
