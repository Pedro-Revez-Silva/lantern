package routes

import (
	"bytes"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const VersionLabelsGroup = "version-labels"
const missingLabelFile = "This version is not available for this title."

type versionLabels struct {
	media media.Options
}

func versionLabelPath(path string) bool {
	parts := strings.SplitN(path, "/", 5)
	if len(parts) != 4 || parts[0] != "media-versions" {
		return false
	}
	action, err := url.PathUnescape(parts[2])
	return err == nil && action == "labels"
}

func versionLabelsRoutes(env nodeenv.Options, withheld string) []api.Route {
	if withheld == "" {
		withheld = catalogueWithheld(env)
	}
	h := versionLabels{media: env.Media}
	return []api.Route{
		{Group: VersionLabelsGroup, Method: http.MethodGet, Path: "media-versions/:title/:action/*", Where: versionEndpoint("manage"),
			Tables: labelTables, NotReady: "version labels await review", Withheld: withheld, Handle: h.readAdmin},
		{Group: VersionLabelsGroup, Method: http.MethodPost, Path: "media-versions/:title/:action/:file", Where: versionLabelPath,
			ProxyCount: manageFamily.countWhen(func(r *api.Request) bool {
				path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
				return labelsCounted(path)
			}),
			Handle: h.change},
	}
}

var labelTables = []store.Table{
	{Name: "media_version_labels", Columns: []string{"file_id", "label", "edition", "note", "revision", "actor_id", "updated_at"}},
	{Name: "media_version_events", Columns: []string{"id", "file_id", "title_id", "episode_id", "actor_id", "action", "before", "after", "at"}},
	{Name: "library_sources", Columns: []string{"id", "name"}},
	{Name: "subtitles", Columns: []string{"id", "file_id", "path"}},
}

func labelText(maximum int) api.Check {
	return api.Text(api.Length(0, maximum), func(text string) (string, bool) {
		return text, !strings.ContainsFunc(text, func(r rune) bool { return r < 32 || r == 127 })
	})
}

func labelEdition(value any) (any, bool) {
	edition, ok := value.(string)
	return edition, ok && versionEditions[edition] != ""
}

var labelFields = []api.Field{
	{Name: "label", Check: api.Nullable(labelText(60))},
	{Name: "edition", Check: api.Nullable(labelEdition)},
	{Name: "note", Check: api.Nullable(labelText(200)), Optional: true},
	{Name: "expectedRevision", Check: api.Integer(0, 1e9)},
}

type versionLabel struct {
	Label   any `json:"label"`
	Edition any `json:"edition"`
	Note    any `json:"note"`
}

func optionalEdition(value any) any {
	if checked, ok := labelEdition(value); ok {
		return checked
	}
	return nil
}

func storedVersionLabel(label media.Row) versionLabel {
	return versionLabel{label["label"].JS(), optionalEdition(label["edition"].JS()), label["note"].JS()}
}

func (h versionLabels) change(r *api.Request) (api.Response, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	if labelsCounted(path) {
		if err := manageFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
	}
	title, err := versionTitle(r.Param("title"))
	if err != nil {
		return api.Response{}, err
	}
	file, err := url.PathUnescape(r.Param("file"))
	if err != nil {
		return api.Response{}, api.Fail(404, "Unknown version endpoint.")
	}
	input, err := shaped(r, true, labelFields)
	if err != nil {
		return api.Response{}, err
	}
	next := versionLabel{nullText(jsstring.Trim(optionalText(input, "label"))), input.value("edition"), nullText(jsstring.Trim(optionalText(input, "note")))}
	err = r.Write(func(w *api.Writing) error { return h.save(w, title, file, input.value("expectedRevision"), next) })
	if err != nil {
		return api.Response{}, err
	}
	return h.adminResponse(r, title)
}

func (h versionLabels) readAdmin(r *api.Request) (api.Response, error) {
	title, err := versionTitle(r.Param("title"))
	if err != nil {
		return api.Response{}, err
	}
	return h.adminResponse(r, title)
}

func (h versionLabels) adminResponse(r *api.Request, title string) (api.Response, error) {
	var out versionAdmin
	err := r.Read(func(s *api.Scope) error {
		var err error
		out, err = h.admin(s, title)
		return err
	})
	return api.JSON(out), err
}

func (h versionLabels) save(w *api.Writing, title, file string, expected any, next versionLabel) error {
	if _, err := w.RequireAdministrator(); err != nil {
		return err
	}
	if _, err := w.TitleRow(title); err != nil {
		return err
	}
	row, err := firstRow(w, "SELECT path,episode_id FROM files WHERE id=? AND title_id=? AND present=1", file, title)
	if err != nil {
		return err
	}
	path, _ := row["path"].Text()
	if row == nil || !media.NewResolver(h.media, w).Readable(path) {
		return api.Fail(404, missingLabelFile)
	}
	clear := next.Label == nil && next.Edition == nil
	if clear && next.Note != nil {
		return api.Fail(400, "Add a name or edition before adding a note.")
	}
	old, err := firstRow(w, "SELECT label,edition,note,revision FROM media_version_labels WHERE file_id=?", file)
	if err != nil {
		return err
	}
	var revision any = float64(0)
	if old != nil {
		revision = old["revision"].JS()
	}
	if revision != expected {
		return api.Fail(409, "This version label changed. Reload and review it again.")
	}
	before, err := jsjson.Marshal(storedVersionLabel(old))
	if err != nil {
		return err
	}
	after, err := jsjson.Marshal(next)
	if err != nil || bytes.Equal(before, after) {
		return err
	}
	at := w.Now()
	if _, err := w.Exec(`INSERT INTO media_version_labels (file_id,label,edition,note,revision,actor_id,updated_at)
		VALUES (?,?,?,?,?,?,?) ON CONFLICT(file_id) DO UPDATE SET label=excluded.label,edition=excluded.edition,
		note=excluded.note,revision=excluded.revision,actor_id=excluded.actor_id,updated_at=excluded.updated_at`,
		file, next.Label, next.Edition, next.Note, api.Number(revision)+1, w.Profile.ID, at); err != nil {
		return err
	}
	action := "label"
	if clear {
		action = "clear"
	}
	_, err = w.Exec(`INSERT INTO media_version_events (id,file_id,title_id,episode_id,actor_id,action,before,after,at)
		VALUES (?,?,?,?,?,?,?,?,?)`, newID(), file, title, row["episode_id"].JS(), w.Profile.ID, action, string(before), string(after), at)
	return err
}

type versionAdmin struct {
	TitleID   string             `json:"titleId"`
	TitleName any                `json:"titleName"`
	Kind      any                `json:"kind"`
	Items     []versionAdminItem `json:"items"`
}

type versionAdminItem struct {
	EpisodeID any                `json:"episodeId"`
	Season    any                `json:"season"`
	Number    any                `json:"number"`
	Name      any                `json:"name"`
	Files     []versionAdminFile `json:"files"`
}

type versionAdminFile struct {
	FileID    any  `json:"fileId"`
	Ordinal   any  `json:"ordinal"`
	Available bool `json:"available"`
	IsDefault bool `json:"isDefault"`
	versionLabel
	Revision    any                 `json:"revision"`
	LabelledBy  any                 `json:"labelledBy"`
	LabelledAt  any                 `json:"labelledAt"`
	Duration    float64             `json:"duration"`
	Resolution  any                 `json:"resolution"`
	Container   string              `json:"container"`
	SizeBytes   any                 `json:"sizeBytes"`
	Origin      string              `json:"origin"`
	LibraryName any                 `json:"libraryName"`
	Subtitles   int                 `json:"subtitles"`
	Parts       *versionAdminParts  `json:"parts"`
	History     []versionAdminEvent `json:"history"`
}

type versionAdminParts struct {
	PartsID any     `json:"partsId"`
	Ordinal float64 `json:"ordinal"`
	Count   float64 `json:"count"`
}

type versionAdminEvent struct {
	Action    any `json:"action"`
	Before    any `json:"before"`
	After     any `json:"after"`
	ActorName any `json:"actorName"`
	At        any `json:"at"`
}

func (h versionLabels) admin(s *api.Scope, title string) (versionAdmin, error) {
	if _, err := s.RequireAdministrator(); err != nil {
		return versionAdmin{}, err
	}
	if _, err := s.TitleRow(title); err != nil {
		return versionAdmin{}, err
	}
	row, err := firstRow(s, "SELECT name,kind FROM titles WHERE id=?", title)
	if err != nil {
		return versionAdmin{}, err
	}
	out := versionAdmin{TitleID: title, TitleName: row["name"].JS(), Kind: row["kind"].JS(), Items: []versionAdminItem{}}
	files, err := scanAll(s, `SELECT f.*,n.name library_name,l.label,l.edition,l.note,l.revision,l.updated_at label_at,p.name actor_name
		FROM files f LEFT JOIN media_version_labels l ON l.file_id=f.id LEFT JOIN profiles p ON p.id=l.actor_id
		LEFT JOIN library_sources n ON n.id=f.library_id WHERE f.title_id=? ORDER BY f.rowid`, title)
	if err != nil {
		return out, err
	}
	promotions, err := versionAdminPromotions(s, title)
	if err != nil {
		return out, err
	}
	parts, err := versionAdminMembership(s, title)
	if err != nil {
		return out, err
	}
	if out.Kind == "series" {
		episodes, err := scanAll(s, "SELECT id,season,number,name FROM episodes WHERE title_id=? ORDER BY season,number", title)
		if err != nil {
			return out, err
		}
		for _, episode := range episodes {
			id := episode["id"].JS()
			if slices.ContainsFunc(files, func(file media.Row) bool { return file["episode_id"].JS() == id }) {
				out.Items = append(out.Items, versionAdminItem{EpisodeID: id, Season: episode["season"].JS(), Number: episode["number"].JS(), Name: episode["name"].JS()})
			}
		}
	} else {
		out.Items = append(out.Items, versionAdminItem{Name: out.TitleName})
	}
	resolver := media.NewResolver(h.media, s)
	for i, item := range out.Items {
		out.Items[i].Files, err = versionAdminFiles(s, resolver, item.EpisodeID, files, promotions, parts)
		if err != nil {
			return out, err
		}
	}
	return out, nil
}
