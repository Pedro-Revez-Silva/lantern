package api

import (
	"net/http"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func scopeRoute() Route {
	return Route{Group: "scope", Method: http.MethodGet, Path: "scope", Handle: func(r *Request) (Response, error) {
		var listed, rows []string
		err := r.Read(func(s *Scope) error {
			clause, params, err := s.TitleScopeSQL("t")
			if err != nil {
				return err
			}
			result, err := s.Query("SELECT t.id, t.age_rating FROM titles t WHERE "+clause+" ORDER BY t.id", params...)
			if err != nil {
				return err
			}
			defer result.Close()
			for result.Next() {
				var id string
				var rating any
				if err := result.Scan(&id, &rating); err != nil {
					return err
				}
				listed = append(listed, id)
			}
			for _, id := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "missing"} {
				if _, err := s.TitleRow(id); err == nil {
					rows = append(rows, id)
				} else if err.Error() != "404 "+MessageTitleUnavailable {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return Response{}, err
		}
		return JSON([]string{strings.Join(listed, ","), strings.Join(rows, ",")}), nil
	}}
}

func seedLibraries(f *fixture) {
	for _, title := range []struct {
		id     string
		rating any
		files  []any
	}{
		{"a", 0, []any{"lib1"}},
		{"b", 0, []any{"lib2"}},
		{"c", 0, []any{"lib1", "lib2"}},
		{"d", 0, nil},
		{"e", 0, []any{nil}},
		{"f", 0, []any{"lib1"}},
		{"g", 18, []any{"lib1"}},
		{"h", nil, []any{"lib1"}},
		{"i", 10, []any{"lib1"}},
	} {
		f.exec("INSERT INTO titles (id, name, age_rating) VALUES (?, ?, ?)", title.id, "Title "+title.id, title.rating)
		for n, library := range title.files {
			f.exec("INSERT INTO files (id, title_id, path, mime, library_id) VALUES (?, ?, ?, 'video/mp4', ?)", "file-"+title.id+string(rune('0'+n)), title.id, "/media/"+title.id+string(rune('0'+n)), library)
		}
	}
}

func TestLibraryScopeFollowsNode(t *testing.T) {
	f := newFixture(t, scopeRoute())
	seedLibraries(f)
	ownerCookie, childCookie := signedIn(cookieToken), signedIn(memberToken)
	f.do(call{path: "/api/scope", cookie: ownerCookie}).expect(t, 200, `["a,b,c,d,e,f,g,h,i","a,b,c,d,e,f,g,h,i"]`)
	f.do(call{path: "/api/scope", cookie: childCookie}).expect(t, 200, `["a,b,c,d,e,f,g,h,i","a,b,c,d,e,f,i"]`)
	storetest.CreateFirstUseTables(t, f.raw)
	f.exec("INSERT INTO title_consolidations VALUES ('merge', 'a', '[]', 'digest', '{}', '{}', ?, 1)", owner)
	f.exec("INSERT INTO title_redirects VALUES ('f', 'a', 'merge', 1)")
	f.do(call{path: "/api/scope", cookie: ownerCookie}).expect(t, 200, `["a,b,c,d,e,g,h,i","a,b,c,d,e,g,h,i"]`)
	f.exec(`INSERT INTO library_access_scopes VALUES ('account', ?, '["lib1","lib2","lib1"]', 'native', NULL, 1, NULL, 1)`, household)
	f.do(call{path: "/api/scope", cookie: ownerCookie}).expect(t, 200, `["a,b,c,d,g,h,i","a,b,c,d,g,h,i"]`)
	f.exec(`INSERT INTO library_access_scopes VALUES ('profile', ?, '["lib3","lib1"]', 'native', NULL, 1, NULL, 1)`, member)
	f.do(call{path: "/api/scope", cookie: childCookie}).expect(t, 200, `["a,c,d,g,h,i","a,c,d,i"]`)
	f.do(call{path: "/api/scope", cookie: ownerCookie}).expect(t, 200, `["a,b,c,d,g,h,i","a,b,c,d,g,h,i"]`)
	f.exec(`UPDATE library_access_scopes SET libraries='{"not":"a list"}' WHERE subject='profile'`)
	f.do(call{path: "/api/scope", cookie: childCookie}).expect(t, 200, `["d","d"]`)
	f.exec(`UPDATE library_access_scopes SET libraries=NULL WHERE subject='profile'`)
	f.do(call{path: "/api/scope", cookie: childCookie}).expect(t, 200, `["a,b,c,d,g,h,i","a,b,c,d,i"]`)
}
