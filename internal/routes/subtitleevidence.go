package routes

import (
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
	"lantern/internal/store"
	"lantern/internal/subtitleevidence"
)

const subtitleEvidenceGroup = "subtitle-evidence"
const subtitleEvidenceUnknown = "Unknown subtitle evidence endpoint."
const subtitleWrongItem = "This version is not available for this title or episode."

type subtitleEvidenceRoutes struct {
	env   nodeenv.SubtitleEvidence
	media media.Options
}

type subtitleItem struct {
	TitleID   string  `json:"titleId"`
	EpisodeID *string `json:"episodeId"`
	FileID    string  `json:"fileId"`
}

type subtitleEvidenceList struct {
	Enabled bool `json:"enabled"`
	subtitleItem
	Captions []subtitleevidence.Evidence `json:"captions"`
}

type authorizedSubtitles struct {
	path     string
	captions []subtitleevidence.Caption
}

func subtitleEvidenceDefinitions(env nodeenv.Options) []api.Route {
	routes := subtitleEvidenceRoutes{env.SubtitleEvidence, env.Media}
	return []api.Route{{
		Group: subtitleEvidenceGroup, Method: "*", Path: subtitleEvidenceGroup + "/*",
		Where:    func(path string) bool { return strings.HasPrefix(path, subtitleEvidenceGroup+"/") },
		NotReady: "standalone subtitle evidence awaits independent review",
		Tables: []store.Table{
			{Name: "titles", Columns: []string{"id", "kind", "age_rating"}},
			{Name: "episodes", Columns: []string{"id", "title_id"}},
			{Name: "files", Columns: []string{"id", "title_id", "episode_id", "path", "present"}},
			{Name: "subtitles", Columns: []string{"id", "file_id", "language", "path"}},
		}, Handle: routes.evidence,
	}}
}

func subtitleEvidenceInput(r *api.Request) (subtitleItem, error) {
	var item subtitleItem
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	pieces := strings.Split(path, "/")
	if r.HTTP.Method != http.MethodGet || len(pieces) != 2 {
		return item, api.Fail(404, subtitleEvidenceUnknown)
	}
	id, err := url.PathUnescape(pieces[1])
	if err != nil || !utf8.ValidString(id) || jsstring.Length(id) < 1 || jsstring.Length(id) > 100 {
		return item, api.Fail(404, subtitleEvidenceUnknown)
	}
	item.TitleID = id
	for _, spec := range []struct{ name, message string }{{"file", "Choose a version."}, {"episode", "Choose an episode."}} {
		values := r.SearchValues(spec.name)
		if spec.name == "episode" && len(values) == 0 {
			continue
		}
		if len(values) == 0 || jsstring.Length(values[0]) < 1 || jsstring.Length(values[0]) > 100 {
			return item, api.Fail(400, spec.message)
		}
		if spec.name == "file" {
			item.FileID = values[0]
		} else {
			item.EpisodeID = &values[0]
		}
	}
	return item, nil
}

func authorizeSubtitles(s *api.Scope, options media.Options, item subtitleItem) (authorizedSubtitles, error) {
	var list authorizedSubtitles
	title, err := visibleCombinedTitle(s, item.TitleID)
	if err != nil {
		return list, err
	}
	if title == nil {
		return list, api.Fail(404, api.MessageTitleUnavailable)
	}
	if jsEqual(title["kind"], "series") != (item.EpisodeID != nil) {
		return list, api.Fail(404, subtitleWrongItem)
	}
	var episodeID any
	if item.EpisodeID != nil {
		episodeID = *item.EpisodeID
		row, err := firstRow(s, "SELECT id FROM episodes WHERE id=? AND title_id=?", episodeID, item.TitleID)
		if err != nil {
			return list, err
		}
		if row == nil {
			return list, api.Fail(404, subtitleWrongItem)
		}
	}
	file, err := firstRow(s, "SELECT path FROM files WHERE id=? AND present=1 AND title_id=? AND episode_id IS ?", item.FileID, item.TitleID, episodeID)
	if err != nil {
		return list, err
	}
	if file == nil {
		return list, api.Fail(404, subtitleWrongItem)
	}
	resolver := media.NewPointResolver(options, s)
	list.path, err = resolver.MediaPath(scanText(file, "path"))
	if err != nil {
		return list, refusal(err)
	}
	captions, err := scanRows(s, "SELECT id,language,path FROM subtitles WHERE file_id=? ORDER BY rowid LIMIT 32", item.FileID)
	if err != nil {
		return list, err
	}
	for _, row := range captions {
		path, err := resolver.MediaPath(scanText(row, "path"))
		if err == nil {
			list.captions = append(list.captions, subtitleevidence.Caption{ID: scanText(row, "id"), Language: scanText(row, "language"), Path: path})
		}
	}
	return list, nil
}

func (e subtitleEvidenceRoutes) configuration() (subtitleevidence.Config, bool) {
	path, ok := subtitleevidence.CleanPath(jsstring.Trim(e.env.Catalogue))
	if !ok || path == "/" {
		return subtitleevidence.Config{}, false
	}
	mappings, ok := subtitleevidence.ParseMappings(e.env.PathMap)
	if !ok {
		return subtitleevidence.Config{}, false
	}
	mappings, ok = mappings.Resolve()
	return subtitleevidence.Config{Catalogue: path, Mappings: mappings}, ok
}

func (e subtitleEvidenceRoutes) evidence(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("subtitle-evidence:"+r.Device, 30); err != nil {
		return api.Response{}, err
	}
	item, err := subtitleEvidenceInput(r)
	if err != nil {
		return api.Response{}, err
	}
	enabled := jsstring.Trim(e.env.Catalogue) != ""
	result := subtitleEvidenceList{enabled, item, []subtitleevidence.Evidence{}}
	config, configured := e.configuration()
	var first authorizedSubtitles
	files := map[string]*os.File{}
	defer func() {
		for _, file := range files {
			file.Close()
		}
	}()
	err = r.Read(func(s *api.Scope) error {
		var err error
		first, err = authorizeSubtitles(s, e.media, item)
		if err != nil || !configured {
			return err
		}
		for _, caption := range first.captions {
			file, err := media.OpenForServing(e.media, s, media.LibraryFile(caption.Path))
			if err == nil {
				files[caption.ID] = file
			}
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	if !enabled || len(first.captions) == 0 {
		return api.JSON(result), nil
	}
	if !configured {
		for _, caption := range first.captions {
			result.Captions = append(result.Captions, subtitleevidence.Unavailable(caption.ID, "catalogue_unavailable"))
		}
		return api.JSON(result), nil
	}
	result.Captions, err = e.evidenceFor(r, item, config, first, files)
	return api.JSON(result), err
}

func (e subtitleEvidenceRoutes) evidenceFor(r *api.Request, item subtitleItem, config subtitleevidence.Config, first authorizedSubtitles, files map[string]*os.File) ([]subtitleevidence.Evidence, error) {
	identity, exists := subtitleevidence.FileIdentity(first.path)
	reads := make(map[string]subtitleevidence.CaptionRead, len(first.captions))
	var languages []string
	for _, caption := range first.captions {
		reads[caption.ID] = subtitleevidence.ReadCaption(files[caption.ID], caption.Path)
		if !slices.Contains(languages, caption.Language) {
			languages = append(languages, caption.Language)
		}
	}
	ownerPath := config.Mappings.ToOwner(first.path)
	var owner map[string]subtitleevidence.OwnerCaption
	var ownerError error
	if exists && ownerPath != "" {
		owner, ownerError = subtitleevidence.ReadCatalogue(r.Context(), config.Catalogue, ownerPath, languages)
	}
	captions := []subtitleevidence.Evidence{}
	err := r.Read(func(s *api.Scope) error {
		latest, err := authorizeSubtitles(s, e.media, item)
		if err != nil {
			return err
		}
		now, present := subtitleevidence.FileIdentity(latest.path)
		changed := !exists || !present || latest.path != first.path || now != identity
		for _, caption := range latest.captions {
			index := slices.IndexFunc(first.captions, func(previous subtitleevidence.Caption) bool { return previous.ID == caption.ID })
			read := reads[caption.ID]
			captions = append(captions, subtitleEvidenceResult(config, caption, changed || index < 0 || first.captions[index] != caption,
				ownerPath, ownerError, owner[caption.Language], identity, read))
		}
		return nil
	})
	return captions, err
}

func subtitleEvidenceResult(config subtitleevidence.Config, caption subtitleevidence.Caption, changed bool, ownerPath string, ownerError error,
	owner subtitleevidence.OwnerCaption, identity subtitleevidence.Identity, read subtitleevidence.CaptionRead) subtitleevidence.Evidence {
	if !changed && read.Reason == "" {
		now, present := subtitleevidence.FileIdentity(caption.Path)
		changed = !present || now != read.Identity
	}
	switch {
	case changed:
		return subtitleevidence.Unavailable(caption.ID, "changed")
	case ownerPath == "":
		return subtitleevidence.Unavailable(caption.ID, "no_record")
	case ownerError != nil:
		return subtitleevidence.Unavailable(caption.ID, "catalogue_unavailable")
	default:
		return subtitleevidence.Evaluate(config.Mappings, caption, identity, read, owner)
	}
}
