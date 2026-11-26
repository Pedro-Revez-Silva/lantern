package api

import (
	"database/sql"
	"errors"
	"slices"
	"strings"

	"lantern/internal/jsjson"
	"lantern/internal/store"
)

const MessageTitleUnavailable = "This title is not available for this profile."

type libraryScope struct {
	resolved     bool
	restricted   bool
	allowed      []string
	consolidated bool
}

func (s *Scope) scopeTables() (redirects, scopes bool, err error) {
	rows, err := s.Query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('title_redirects','library_access_scopes')")
	if err != nil {
		return false, false, err
	}
	defer rows.Close()
	for rows.Next() {
		var name store.Value
		if err := rows.Scan(&name); err != nil {
			return false, false, err
		}
		switch name.JS() {
		case "title_redirects":
			redirects = true
		case "library_access_scopes":
			scopes = true
		}
	}
	return redirects, scopes, rows.Err()
}

func (s *Scope) libraryScope() (*libraryScope, error) {
	if s.scope.resolved {
		return &s.scope, nil
	}
	consolidated, scopes, err := s.scopeTables()
	if err != nil {
		return nil, err
	}
	restricted, allowed, err := s.allowedLibraries(scopes)
	if err != nil {
		return nil, err
	}
	s.scope = libraryScope{resolved: true, restricted: restricted, allowed: allowed, consolidated: consolidated}
	return &s.scope, nil
}

func (s *Scope) allowedLibraries(present bool) (bool, []string, error) {
	if !present {
		return false, nil, nil
	}
	var owner store.Value
	err := s.QueryRow("SELECT account_id FROM profiles WHERE id=?", s.Profile.ID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return true, []string{}, nil
	}
	if err != nil {
		return false, nil, err
	}
	rows, err := s.Query(`SELECT libraries FROM library_access_scopes
     WHERE libraries IS NOT NULL
       AND ((subject='profile' AND subject_id=?) OR (subject='account' AND subject_id=?))`, s.Profile.ID, owner.JS())
	if err != nil {
		return false, nil, err
	}
	defer rows.Close()
	var lists [][]string
	for rows.Next() {
		var libraries store.Value
		if err := rows.Scan(&libraries); err != nil {
			return false, nil, err
		}
		list, err := parseLibraries(libraries.JS())
		if err != nil {
			return false, nil, err
		}
		lists = append(lists, list)
	}
	if err := rows.Err(); err != nil || len(lists) == 0 {
		return false, nil, err
	}
	var allowed []string
	for _, library := range lists[0] {
		everywhere := true
		for _, other := range lists[1:] {
			everywhere = everywhere && slices.Contains(other, library)
		}
		if everywhere && !slices.Contains(allowed, library) {
			allowed = append(allowed, library)
		}
	}
	return true, append([]string{}, allowed...), nil
}

func parseLibraries(value any) ([]string, error) {
	parsed, err := ParseColumn(value)
	if err != nil {
		return nil, err
	}
	items, ok := parsed.([]any)
	if !ok {
		return []string{}, nil
	}
	libraries := []string{}
	for _, item := range items {
		if library, ok := item.(string); ok {
			libraries = append(libraries, library)
		}
	}
	return libraries, nil
}

func (s *Scope) TitleScopeSQL(alias string) (string, []any, error) {
	scope, err := s.libraryScope()
	if err != nil {
		return "", nil, err
	}
	clause := "1"
	if scope.consolidated {
		clause = "NOT EXISTS (SELECT 1 FROM title_redirects consolidated WHERE consolidated.old_id=" + alias + ".id)"
	}
	if !scope.restricted {
		return clause, nil, nil
	}
	encoded, err := jsjson.Marshal(scope.allowed)
	if err != nil {
		return "", nil, err
	}
	clause += strings.NewReplacer("ALIAS", alias).Replace(` AND NOT (EXISTS (SELECT 1 FROM files scope_file WHERE scope_file.title_id=ALIAS.id) AND NOT EXISTS (
          SELECT 1 FROM files scope_file WHERE scope_file.title_id=ALIAS.id
          AND scope_file.library_id IN (SELECT value FROM json_each(?))))`)
	return clause, []any{string(encoded)}, nil
}

func (s *Scope) AgeAllows(ageRating store.Value) bool {
	if s.Profile.AgeLimit == nil {
		return true
	}
	return !ageRating.IsNull() && Number(ageRating.JS()) <= Number(s.Profile.AgeLimit)
}

func (s *Scope) LibraryAllows(titleID any) (bool, error) {
	clause, params, err := s.TitleScopeSQL("t")
	if err != nil {
		return false, err
	}
	var found any
	err = s.QueryRow("SELECT 1 FROM (SELECT ? AS id) t WHERE "+clause, append([]any{titleID}, params...)...).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (s *Scope) Visible(titleID any, ageRating store.Value) (bool, error) {
	if !s.AgeAllows(ageRating) {
		return false, nil
	}
	return s.LibraryAllows(titleID)
}

type Title struct {
	ID        string
	Name      store.Value
	AgeRating store.Value
}

func (s *Scope) TitleRow(titleID string) (Title, error) {
	var title Title
	var id store.Value
	err := s.QueryRow("SELECT id,name,age_rating FROM titles WHERE id=?", titleID).Scan(&id, &title.Name, &title.AgeRating)
	if errors.Is(err, sql.ErrNoRows) {
		return Title{}, Fail(404, MessageTitleUnavailable)
	}
	if err != nil {
		return Title{}, err
	}
	title.ID, _ = id.Text()
	visible, err := s.Visible(id.JS(), title.AgeRating)
	if err != nil {
		return Title{}, err
	}
	if !visible {
		return Title{}, Fail(404, MessageTitleUnavailable)
	}
	return title, nil
}

func (s *Scope) LibraryAccess() (bool, []string, error) {
	scope, err := s.libraryScope()
	if err != nil {
		return false, nil, err
	}
	return scope.restricted, append([]string{}, scope.allowed...), nil
}

func (s *Scope) HiddenTitles(ids []any) (map[string]bool, error) {
	hidden := map[string]bool{}
	scope, err := s.libraryScope()
	if err != nil || !scope.restricted || len(ids) == 0 {
		return hidden, err
	}
	allowed, err := jsjson.Marshal(scope.allowed)
	if err != nil {
		return nil, err
	}
	wanted, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := s.Query(`SELECT DISTINCT f.title_id FROM files f WHERE f.title_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (
           SELECT 1 FROM files g WHERE g.title_id=f.title_id AND g.library_id IN (SELECT value FROM json_each(?)))`, string(wanted), string(allowed))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id store.Value
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		hidden[JSString(id.JS())] = true
	}
	return hidden, rows.Err()
}

func (s *Scope) VisibleRow(titleID, rowID any, ageRating store.Value) (bool, error) {
	visible, err := s.Visible(titleID, ageRating)
	if err != nil || !visible || rowID == nil {
		return visible, err
	}
	hidden, err := s.HiddenTitles([]any{rowID})
	return !hidden[JSString(rowID)], err
}
