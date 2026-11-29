package routes

import (
	"errors"
	"net/http"
	"slices"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
	"lantern/internal/vod"
)

const (
	partsAdminPath        = "manage/episode-parts"
	partsAdminDenied      = "Joining files into one episode needs an unrestricted native administrator."
	partsAdminEpisode     = "Choose an episode of a series available to this profile."
	partsAdminCount       = "Choose 2–8 different files of this episode, in order."
	partsAdminRecord      = "Only present files catalogued by an ordinary scan of a configured series library, bound to this episode and never corrected, can be joined."
	partsAdminLibrary     = "A chosen file’s library is offline, changed or not a series library."
	partsAdminChanged     = "A chosen file changed since it was catalogued. Scan the library again and retry."
	partsAdminLinked      = "A chosen file is a symbolic link, has other hard links or is not a regular file, so Lantern cannot join it unambiguously."
	partsAdminScanned     = "A chosen file has no ordinary scan record of these exact bytes. Scan the library again and retry."
	partsAdminAlias       = "Another catalogue record, scan record or correction refers to a chosen file’s bytes, or the file once had other bytes or another location (moved, replaced or linked). Nothing was changed."
	partsAdminRegistered  = "A chosen file is already a reviewed episode range source or part of a joined episode."
	partsAdminHistory     = "This episode or one of these files already has viewing history, progress or imported history on this server. Joining is only for items no profile has watched, so no history is ever moved; nothing was changed."
	partsAdminPlaying     = "This episode or one of these files is being played now. Try again after playback ends."
	partsAdminOwners      = "A chosen file or its library has another media operation in progress (on this server or another process). Try again after it finishes."
	partsAdminJobs        = "A download or reviewed upgrade for this series is still pending. Try again after it finishes."
	partsAdminProvenance  = "A chosen file or this episode changed since the review. Review again."
	partsAdminMismatch    = "This review does not match. Review again."
	partsAdminUnavailable = "This review is unavailable. Review again."
	partsAdminTimeline    = "These files have no usable joined timeline (each file needs a picture in its first eight seconds and the episode at most two days)."
)

var partsAdminTables = []store.Table{
	{Name: "episode_part_sets", Columns: []string{"id", "title_id", "episode_id", "count", "timeline", "mapping", "at"}},
	{Name: "episode_part_members", Columns: []string{"set_id", "ordinal", "file_id", "file_rowid", "library_id", "path", "device", "inode", "size", "mtime", "library_digest"}},
	{Name: "episode_part_reviews", Columns: []string{"id", "profile_id", "account_id", "title_id", "episode_id", "data", "digest", "created_at", "expires_at", "cancelled_at", "confirmed_at", "set_id"}},
	{Name: "download_jobs", Columns: []string{"title_id", "state"}},
	{Name: "playback_metrics", Columns: []string{"file_id"}},
}

type partsAdmin struct{ combined *combinedRoutes }

func partsAdminPathParts(path string) []string {
	rest := strings.TrimPrefix(path, partsAdminPath)
	return slices.DeleteFunc(strings.Split(rest, "/"), func(value string) bool { return value == "" })
}

func partsAdminParts(r *api.Request) []string {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	return partsAdminPathParts(path)
}

func partsAdminRate(r *api.Request) error {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	group, limit := "write", 30
	if r.HTTP.Method == http.MethodGet {
		group, limit = "read", 120
	} else if strings.HasSuffix(path, "/inspect") || strings.HasSuffix(path, "/reviews") {
		group, limit = "probe", 20
	}
	return r.RateLimit("episode-parts:"+group+":"+r.Device, limit)
}

func requirePartsAdmin(s *api.Scope) error {
	if s.Profile.AccountID == api.DemoHousehold || s.Profile.AgeLimit != nil {
		return api.Fail(403, partsAdminDenied)
	}
	return scanAdministrator(s)
}

func partsAdminTarget(s *api.Scope, titleID, episodeID string) (media.Row, combinedEpisodeSnapshot, error) {
	title, err := visibleCombinedTitle(s, titleID)
	if err != nil {
		return nil, combinedEpisodeSnapshot{}, err
	}
	if title == nil || !jsEqual(title["kind"], "series") || title["sample"].Truthy() {
		return nil, combinedEpisodeSnapshot{}, api.Fail(404, partsAdminEpisode)
	}
	episode, err := combinedEpisode(s, titleID, episodeID)
	if err != nil {
		return nil, combinedEpisodeSnapshot{}, err
	}
	if episode == nil {
		return nil, combinedEpisodeSnapshot{}, api.Fail(404, partsAdminEpisode)
	}
	return title, *episode, nil
}

type partsAdminMember struct {
	file       media.Row
	library    media.Library
	stat       syscall.Stat_t
	provenance conversionProvenanceRows
	digest     string
}

func (p partsAdminMember) fileID() string { return scanText(p.file, "id") }
func (p partsAdminMember) path() string   { return scanText(p.file, "path") }
func (p partsAdminMember) scope() api.ClaimResource {
	return api.FileScope(p.fileID(), p.library.ID, uint64(p.stat.Dev), p.stat.Ino)
}

func (p partsAdmin) member(s *api.Scope, titleID, episodeID, fileID string) (partsAdminMember, error) {
	var result partsAdminMember
	file, err := firstRow(s, "SELECT rowid AS file_rowid,* FROM files WHERE id=?", fileID)
	if err != nil {
		return result, err
	}
	if file == nil || scanInt(file, "present") != 1 || !jsEqual(file["source"], "library") ||
		!jsEqual(file["title_id"], titleID) || !jsEqual(file["episode_id"], episodeID) || !file["library_id"].Truthy() {
		return result, api.Fail(409, partsAdminRecord)
	}
	correction, err := firstRow(s, "SELECT 1 FROM file_binding_corrections WHERE file_id=? LIMIT 1", fileID)
	if err != nil {
		return result, err
	}
	if correction != nil {
		return result, api.Fail(409, partsAdminRecord)
	}
	resolver := media.NewPointResolver(p.combined.media, s)
	path := scanText(file, "path")
	libraryID := scanText(file, "library_id")
	var library media.Library
	for _, candidate := range resolver.Libraries().Libraries {
		if candidate.ID == libraryID && combinedOnline(candidate) && (scanRoot{Library: candidate}).contains(path) {
			library = candidate
			break
		}
	}
	if library.ID == "" {
		return result, api.Fail(409, partsAdminLibrary)
	}
	var stat syscall.Stat_t
	if syscall.Lstat(path, &stat) != nil {
		return result, api.Fail(409, partsAdminChanged)
	}
	real, err := resolver.MediaPath(path)
	if err != nil {
		return result, api.Fail(409, partsAdminChanged)
	}
	if stat.Mode&syscall.S_IFMT != syscall.S_IFREG || real != path || stat.Nlink != 1 {
		return result, api.Fail(409, partsAdminLinked)
	}
	if !resolver.Readable(path) {
		return result, api.Fail(409, partsAdminChanged)
	}
	allowed, err := resolver.WholeFileAllowed(fileID, path)
	if err != nil {
		return result, err
	}
	if !allowed {
		return result, api.Fail(409, partsAdminRegistered)
	}
	identity := scanIdentityOf(stat)
	if err := checkConversionEvidence(s, fileID, path, library.ID, identity); err != nil {
		var failure *api.Error
		if errors.As(err, &failure) {
			switch failure.Message {
			case conversionScanned:
				err = api.Fail(409, partsAdminScanned)
			case conversionAlias:
				err = api.Fail(409, partsAdminAlias)
			}
		}
		return result, err
	}
	alias, err := firstRow(s, "SELECT 1 FROM files WHERE id<>? AND path=? LIMIT 1", fileID, path)
	if err != nil {
		return result, err
	}
	if alias != nil {
		return result, api.Fail(409, partsAdminAlias)
	}
	provenance, err := readConversionProvenance(s, fileID, path)
	if err != nil {
		return result, err
	}
	digest, err := partsProvenanceDigest(provenance)
	if err != nil {
		return result, err
	}
	return partsAdminMember{file, library, stat, provenance, digest}, nil
}

func partsProvenanceDigest(provenance conversionProvenanceRows) (string, error) {
	if _, exists := provenance.Label.Get(); !exists {
		provenance.Label = jsjson.Some((*jsjson.Object)(nil))
	}
	raw, err := jsjson.Marshal([]any{"episode-parts-provenance-v1", provenance})
	return digestText(string(raw)), err
}

func (p partsAdmin) eligible(s *api.Scope, titleID, episodeID string, members []partsAdminMember, claim *api.Claim) error {
	ids, paths := make([]string, 0, len(members)), make([]string, 0, len(members))
	for _, member := range members {
		ids, paths = append(ids, member.fileID()), append(paths, member.path())
	}
	history, err := combinedHasHistory(s, []string{episodeID}, "")
	if err != nil {
		return err
	}
	if history {
		return api.Fail(409, partsAdminHistory)
	}
	fileIDs, _ := jsjson.Marshal(ids)
	for _, table := range []struct {
		name, where string
		params      []any
	}{
		{"playback_metrics", "file_id IN (SELECT value FROM json_each(?))", []any{string(fileIDs)}},
		{"media_version_progress", "file_id IN (SELECT value FROM json_each(?))", []any{string(fileIDs)}},
		{"episode_segment_viewings", "item_id=?", []any{episodeID}},
		{"episode_part_progress", "item_id=?", []any{episodeID}},
		{"episode_part_viewings", "item_id=?", []any{episodeID}},
	} {
		ready, err := tableExists(s, table.name)
		if err != nil {
			return err
		}
		if !ready {
			continue
		}
		row, err := firstRow(s, "SELECT 1 FROM "+table.name+" WHERE "+table.where+" LIMIT 1", table.params...)
		if err != nil {
			return err
		}
		if row != nil {
			return api.Fail(409, partsAdminHistory)
		}
	}
	if p.combined.vod.involves(s.Now(), involvementQuery{FileIDs: ids, Paths: paths, EpisodeIDs: []string{episodeID}}) {
		return api.Fail(409, partsAdminPlaying)
	}
	for _, member := range members {
		resource := member.scope()
		targets := []string{resource.ID}
		for _, sidecar := range member.provenance.Subtitles {
			targets = append(targets, "subtitle:"+api.JSString(vod.Optional(sidecar, "id")))
		}
		keys, _ := jsjson.Marshal(targets)
		owners, err := scanRows(s, `SELECT DISTINCT c.id FROM media_claims c JOIN media_claim_resources r ON r.claim_id=c.id
			WHERE (r.scope='file' AND r.target_id IN (SELECT value FROM json_each(?)))
			OR (r.device=? AND r.inode=?) OR (r.scope='library' AND r.target_id=?)`,
			string(keys), resource.Device, resource.Inode, resource.LibraryID)
		if err != nil {
			return err
		}
		for _, owner := range owners {
			if claim == nil || !claim.Owns(scanText(owner, "id")) {
				return api.Fail(409, partsAdminOwners)
			}
		}
	}
	return partsAdminPendingJobs(s, titleID, episodeID)
}

func partsAdminPendingJobs(s *api.Scope, titleID, episodeID string) error {
	jobs, err := firstRow(s,
		"SELECT 1 FROM download_jobs WHERE title_id=? AND state IN ('submitting','downloading','validating','unknown') LIMIT 1", titleID)
	if err != nil {
		return err
	}
	if jobs != nil {
		return api.Fail(409, partsAdminJobs)
	}
	for _, table := range []struct{ name, condition string }{
		{"acquisition_upgrade_policies", " AND state IN ('active','paused')"},
		{"media_default_promotions", ""},
	} {
		exists, err := tableExists(s, table.name)
		if err != nil {
			return err
		}
		if !exists {
			continue
		}
		job, err := firstRow(s, "SELECT 1 FROM "+table.name+" WHERE title_id=? AND item_id=?"+table.condition+" LIMIT 1", titleID, episodeID)
		if err != nil {
			return err
		}
		if job != nil {
			return api.Fail(409, partsAdminJobs)
		}
	}
	return nil
}

func partsAdminContainer(mime string) string {
	switch mime {
	case "video/mp4":
		return "MP4"
	case "video/x-matroska":
		return "Matroska"
	case "video/webm":
		return "WebM"
	case "video/quicktime":
		return "QuickTime"
	default:
		return "Video file"
	}
}

func partsAdminLabel(s *api.Scope, fileID any) (any, error) {
	exists, err := tableExists(s, "media_version_labels")
	if err != nil || !exists {
		return nil, err
	}
	row, err := firstRow(s, "SELECT label FROM media_version_labels WHERE file_id=?", fileID)
	return row["label"].JS(), err
}

type partsAdminCandidate struct {
	FileID         any     `json:"fileId"`
	CatalogueOrder int     `json:"catalogueOrder"`
	Label          any     `json:"label"`
	Duration       float64 `json:"duration"`
	Resolution     any     `json:"resolution"`
	Container      string  `json:"container"`
	Refusal        *string `json:"refusal"`
}

type partsAdminList struct {
	TitleID     string                  `json:"titleId"`
	TitleName   any                     `json:"titleName"`
	EpisodeID   string                  `json:"episodeId"`
	EpisodeName string                  `json:"episodeName"`
	Season      int                     `json:"season"`
	Number      int                     `json:"number"`
	Candidates  []partsAdminCandidate   `json:"candidates"`
	Refusal     *string                 `json:"refusal"`
	Registered  *partsAdminRegistration `json:"registered"`
}

func partsAdminRefusal(err error) (*string, error) {
	var failure *api.Error
	if errors.As(err, &failure) {
		return &failure.Message, nil
	}
	return nil, err
}

func (p partsAdmin) candidates(r *api.Request) (api.Response, error) {
	if err := partsAdminRate(r); err != nil {
		return api.Response{}, err
	}
	title, _ := r.SearchParam("title")
	episode, _ := r.SearchParam("episode")
	if title == "" || episode == "" || jsstring.Length(title) > 100 || jsstring.Length(episode) > 100 {
		return api.Response{}, api.Fail(400, partsAdminEpisode)
	}
	var body partsAdminList
	err := r.Read(func(s *api.Scope) error {
		if err := requirePartsAdmin(s); err != nil {
			return err
		}
		t, e, err := partsAdminTarget(s, title, episode)
		if err != nil {
			return err
		}
		files, err := scanRows(s, "SELECT * FROM files WHERE title_id=? AND episode_id=? ORDER BY rowid", title, episode)
		if err != nil {
			return err
		}
		body = partsAdminList{TitleID: title, TitleName: t["name"].JS(), EpisodeID: episode, EpisodeName: e.Name, Season: e.Season,
			Number: e.Number, Candidates: make([]partsAdminCandidate, 0, len(files))}
		members := make([]partsAdminMember, 0, len(files))
		for i, file := range files {
			member, err := p.member(s, title, episode, scanText(file, "id"))
			refusal, err := partsAdminRefusal(err)
			if err != nil {
				return err
			}
			if refusal == nil {
				members = append(members, member)
			}
			label, err := partsAdminLabel(s, file["id"].JS())
			if err != nil {
				return err
			}
			duration := api.Number(file["duration"].JS())
			if !vod.Truthy(duration) {
				duration = 0
			}
			body.Candidates = append(body.Candidates, partsAdminCandidate{
				file["id"].JS(), i + 1, label, duration, file["resolution"].JS(),
				partsAdminContainer(scanText(file, "mime")), refusal,
			})
		}
		body.Refusal, err = partsAdminRefusal(p.eligible(s, title, episode, members, nil))
		if err != nil {
			return err
		}
		set, err := firstRow(s, "SELECT * FROM episode_part_sets WHERE episode_id=? ORDER BY at DESC,rowid DESC LIMIT 1", episode)
		if err != nil || set == nil {
			return err
		}
		registration, err := p.registration(s, set)
		body.Registered = &registration
		return err
	})
	return api.JSON(body), err
}

type partsAdminRegistration struct {
	PartsID   any                       `json:"partsId"`
	At        any                       `json:"at"`
	Count     int                       `json:"count"`
	Duration  float64                   `json:"duration"`
	Available bool                      `json:"available"`
	Members   []partsRegistrationMember `json:"members"`
}

type partsRegistrationMember struct {
	Ordinal any `json:"ordinal"`
	FileID  any `json:"fileId"`
	Label   any `json:"label"`
}

func (p partsAdmin) registration(s *api.Scope, set media.Row) (partsAdminRegistration, error) {
	facts, _, _, err := readParts(set)
	if err != nil {
		return partsAdminRegistration{}, api.ErrUnproven
	}
	rows, err := scanRows(s, "SELECT * FROM episode_part_members WHERE set_id=? ORDER BY ordinal", set["id"].JS())
	if err != nil {
		return partsAdminRegistration{}, err
	}
	result := partsAdminRegistration{set["id"].JS(), set["at"].JS(), len(rows), facts.Duration,
		len(rows) == scanInt(set, "count") && len(rows) >= 2 && len(rows) <= 8, []partsRegistrationMember{}}
	resolver := media.NewPointResolver(p.combined.media, s)
	for i, row := range rows {
		label, err := partsAdminLabel(s, row["file_id"].JS())
		if err != nil {
			return result, err
		}
		result.Members = append(result.Members, partsRegistrationMember{row["ordinal"].JS(), row["file_id"].JS(), label})
		if !result.Available {
			continue
		}
		path := scanText(row, "path")
		info, err := statPath(path)
		if err != nil || scanInt(row, "ordinal") != i+1 {
			result.Available = false
			continue
		}
		result.Available, err = resolver.ReviewedPartAllowed(set, row, info)
		if err != nil {
			return result, err
		}
	}
	return result, nil
}
