package routes

import (
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const libraryAccessGroup = "library-access"
const libraryAccessPath = "manage/library-access"

var libraryAccessTables = []store.Table{
	{Name: "library_access_scopes", Columns: []string{"subject", "subject_id", "libraries", "origin", "source_ref", "revision", "updated_by", "updated_at"}},
	{Name: "library_access_events", Columns: []string{"id", "subject", "subject_id", "action", "before", "after", "origin", "source_ref", "actor_id", "at"}},
}

var libraryAccessFields = []api.Field{
	{Name: "subject", Check: api.OneOf("account", "profile")},
	{Name: "subjectId", Check: api.Text(api.Length(1, 64))},
	{Name: "libraries", Check: api.Nullable(checkedArray(64, api.Text(api.Length(1, 64))))},
	{Name: "revision", Check: api.Integer(0, 1<<53-1)},
}

type libraryAccess struct {
	media media.Options
}

func libraryAccessRoutes(env nodeenv.Options) []api.Route {
	h := libraryAccess{media: env.Media}
	template := api.Route{Group: libraryAccessGroup, Path: libraryAccessPath,
		NotReady: "library access policy awaits review", Withheld: catalogueWithheld(env), Handle: h.handle}
	methods := []string{http.MethodGet, http.MethodPost, http.MethodHead, http.MethodPatch, http.MethodDelete}
	routes := make([]api.Route, 0, len(methods))
	for _, method := range methods {
		route := template
		route.Method = method
		routes = append(routes, route)
	}
	routes[0].Tables = libraryAccessTables
	return routes
}

type accessLibrary struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

type libraryAccessView struct {
	Libraries []accessLibrary      `json:"libraries"`
	Scopes    []libraryAccessScope `json:"scopes"`
}

type libraryAccessScope struct {
	Subject     any `json:"subject"`
	SubjectID   any `json:"subjectId"`
	SubjectName any `json:"subjectName"`
	AccountName any `json:"accountName"`
	Libraries   any `json:"libraries"`
	Origin      any `json:"origin"`
	Revision    any `json:"revision"`
	UpdatedAt   any `json:"updatedAt"`
}

func readAccessLibraries(value any) (any, error) {
	if value == nil {
		return nil, nil
	}
	parsed, err := api.ParseColumn(value)
	if err != nil {
		return nil, err
	}
	items, _ := parsed.([]any)
	out := []string{}
	for _, item := range items {
		if text, ok := item.(string); ok {
			out = append(out, text)
		}
	}
	return out, nil
}

func (h libraryAccess) handle(r *api.Request) (api.Response, error) {
	read := r.HTTP.Method == http.MethodGet
	kind, limit := "write", 30
	if read {
		kind, limit = "read", 120
	}
	if err := r.RateLimit(libraryAccessGroup+":"+kind+":"+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	if !read && r.HTTP.Method != http.MethodPost {
		return api.Response{}, api.Fail(405, "Use GET or POST.")
	}
	if !read {
		if err := r.Read(consolidationAdmin); err != nil {
			return api.Response{}, err
		}
		data, err := shaped(r, true, libraryAccessFields)
		if err != nil {
			return api.Response{}, err
		}
		configured := h.media.Resolve().Libraries
		if err := r.Write(func(w *api.Writing) error {
			if err := consolidationAdmin(&w.Scope); err != nil {
				return err
			}
			return saveLibraryAccess(w, data, configured)
		}); err != nil {
			return api.Response{}, err
		}
	}
	var out libraryAccessView
	err := r.Read(func(s *api.Scope) error {
		if err := consolidationAdmin(s); err != nil {
			return err
		}
		var err error
		out, err = h.view(s)
		return err
	})
	return api.Response{Status: http.StatusOK, Body: out, CacheControl: "private, no-store"}, err
}

func (h libraryAccess) view(s *api.Scope) (libraryAccessView, error) {
	out := libraryAccessView{Libraries: []accessLibrary{}, Scopes: []libraryAccessScope{}}
	for _, library := range h.media.Resolve().Libraries {
		out.Libraries = append(out.Libraries, accessLibrary{library.ID, library.Name, library.Kind})
	}
	rows, err := scanAll(s, `SELECT s.*,COALESCE(CASE s.subject WHEN 'account' THEN a.name ELSE p.name END,'') subject_name,
		COALESCE(a.name,pa.name,'') account_name FROM library_access_scopes s
		LEFT JOIN accounts a ON s.subject='account' AND a.id=s.subject_id
		LEFT JOIN profiles p ON s.subject='profile' AND p.id=s.subject_id
		LEFT JOIN accounts pa ON pa.id=p.account_id ORDER BY account_name,subject_name`)
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		libraries, err := readAccessLibraries(row["libraries"].JS())
		if err != nil {
			return out, err
		}
		out.Scopes = append(out.Scopes, libraryAccessScope{
			row["subject"].JS(), row["subject_id"].JS(), row["subject_name"].JS(), row["account_name"].JS(),
			libraries, row["origin"].JS(), api.Number(row["revision"].JS()), api.Number(row["updated_at"].JS()),
		})
	}
	return out, nil
}

func saveLibraryAccess(w *api.Writing, data fields, configured []media.Library) error {
	subject, id := data.text("subject"), data.text("subjectId")
	before, err := firstRow(w, "SELECT libraries,origin,source_ref,revision FROM library_access_scopes WHERE subject=? AND subject_id=?", subject, id)
	if err != nil {
		return err
	}
	revision := api.Number(before["revision"].JS())
	if revision != data.value("revision") {
		return api.Fail(409, "This library access changed since you opened it. Review it again.")
	}
	query := "SELECT id,is_admin FROM accounts WHERE id=? AND id<>'demo-household'"
	if subject == "profile" {
		query = "SELECT a.id,a.is_admin FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND a.id<>'demo-household'"
	}
	household, err := firstRow(w, query, id)
	if err != nil {
		return err
	}
	if household == nil {
		return api.Fail(404, "This household or profile is not available.")
	}
	var after any
	if selected, ok := data.value("libraries").([]any); ok {
		if household["is_admin"].JS() == float64(1) {
			return api.Fail(409, "Lantern administrators always see every library. Remove administrator rights first.")
		}
		keys := make([]string, 0, len(selected))
		for _, picked := range selected {
			id := picked.(string)
			if !slices.ContainsFunc(configured, func(library media.Library) bool { return library.ID == id }) {
				return api.Fail(400, "Choose libraries that exist in Lantern.")
			}
			keys = append(keys, id)
		}
		slices.Sort(keys)
		after, err = encodeAccessLibraries(slices.Compact(keys))
		if err != nil {
			return err
		}
	}
	if after == nil && (before == nil || before["libraries"].IsNull() && before["origin"].JS() == "native" && before["source_ref"].IsNull()) {
		return nil
	}
	priorLibraries, err := readAccessLibraries(before["libraries"].JS())
	if err != nil {
		return err
	}
	prior, err := encodeAccessLibraries(priorLibraries)
	if err != nil {
		return err
	}
	at := w.Now()
	if _, err := w.Exec(`INSERT INTO library_access_scopes (subject,subject_id,libraries,origin,source_ref,revision,updated_by,updated_at)
		VALUES (?,?,?,'native',NULL,?,?,?) ON CONFLICT(subject,subject_id) DO UPDATE SET libraries=excluded.libraries,origin=excluded.origin,
		source_ref=excluded.source_ref,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
		subject, id, after, revision+1, w.Profile.ID, at); err != nil {
		return err
	}
	action := "set"
	if after == nil {
		action = "cleared"
	}
	_, err = w.Exec(`INSERT INTO library_access_events (id,subject,subject_id,action,before,after,origin,source_ref,actor_id,at)
		VALUES (?,?,?,?,?,?,'native',NULL,?,?)`, newID(), subject, id, action, prior, after, w.Profile.ID, at)
	return err
}

func encodeAccessLibraries(libraries any) (any, error) {
	if libraries == nil {
		return nil, nil
	}
	encoded, err := jsjson.Marshal(libraries)
	return string(encoded), err
}
