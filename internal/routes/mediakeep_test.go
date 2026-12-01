package routes

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/store/storetest"
)

func mediaKeepFixture(t *testing.T) *fixture {
	return mediaKeepFixtureWith(t, newFixture(t))
}

func mediaKeepFixtureWith(t *testing.T, f *fixture) *fixture {
	t.Helper()
	schema, err := os.ReadFile("../store/migrations/004-first-use.sql")
	if err != nil {
		t.Fatal(err)
	}
	section := string(schema)
	begin := strings.Index(section, "CREATE TABLE IF NOT EXISTS media_keep_current (")
	end := strings.Index(section, "CREATE TABLE IF NOT EXISTS recording_lifecycle_policy (")
	storetest.Exec(t, f.raw, section[begin:end])
	storetest.Exec(t, f.raw, "INSERT OR IGNORE INTO library_retention_policy (id,state,revision) VALUES ('library','off',0)")
	storetest.Exec(t, f.raw, "INSERT OR IGNORE INTO library_retention_worker (id) VALUES ('library')")
	storetest.Exec(t, f.raw, "INSERT INTO media_lifecycle_policy (id,state,revision) VALUES ('library','off',0)")
	storetest.Exec(t, f.raw, "INSERT INTO media_purge_policy (id,state,revision,dwell_ms) VALUES ('library','off',0,604800000)")
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating) VALUES ('film','Keep fixture','movie',12),('other','Other film','movie',12),('hidden','Adult film','movie',18)")
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, All(f.env), api.Selection{Groups: []string{LibraryCleanupGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	f.server = server
	return f
}

func (f *fixture) keepCall(method, suffix, token, body string) (int, string) {
	return f.send(method, "/api/"+mediaKeepPath+suffix, token, body)
}

func TestMediaKeepChangesAndReleaseReceiptsAreRevisioned(t *testing.T) {
	f := mediaKeepFixture(t)
	status, body := f.keepCall("GET", "?kind=title&id=film", ownerToken, "")
	expect(t, status, body, 200, `{"target":{"kind":"title","id":"film","name":"Keep fixture","titleId":"film","episodeId":null,"episodeName":null,"season":null,"number":null,"versionLabel":null,"combined":false},"kept":false,"effectiveKept":false,"protectedByAnotherScope":false,"revision":0,"changedAt":null,"changedByYou":false}`)
	status, body = f.keepCall("GET", "?id=film&kind=title&id=film", ownerToken, "")
	expect(t, status, body, 400, cleanupError("Choose one native media protection scope."))
	status, body = f.keepCall("GET", "?id=hidden&kind=title", ownerToken, "")
	expect(t, status, body, 404, cleanupError("Media protection target unavailable."))
	status, body = f.keepCall("POST", "/keep", memberToken, "invalid")
	expect(t, status, body, 403, cleanupError(api.MessageOwnerOnly))
	status, body = f.keepCall("POST", "/keep", ownerToken, "invalid")
	expect(t, status, body, 400, invalid)
	status, body = f.keepCall("POST", "/keep", ownerToken, "{}")
	expect(t, status, body, 400, cleanupError(mediaKeepFields))
	keep := `{"requestId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","note":"\uFEFF Keep it ","scope":{"id":"film","kind":"title"},"expectedRevision":0}`
	status, body = f.keepCall("POST", "/keep", ownerToken, keep)
	created := cleanupObject(t, status, body, 201)
	status, body = f.keepCall("POST", "/keep", ownerToken, keep)
	replayed := cleanupObject(t, status, body, 200)
	if replayed["changeId"] != created["changeId"] || replayed["replayed"] != true {
		t.Fatal(body)
	}
	status, body = f.keepCall("POST", "/keep", ownerToken, `{"scope":{"kind":"title","id":"film"},"expectedRevision":0,"requestId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","note":"different"}`)
	expect(t, status, body, 409, cleanupError("This protection request changed. Reload its current state."))
	status, body = f.keepCall("POST", "/release-previews", ownerToken, `{"scope":{"kind":"title","id":"film"},"expectedRevision":1}`)
	review := cleanupObject(t, status, body, 201)
	path := "/release-previews/" + review["id"].(string) + "/confirm"
	input := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, review["digest"])
	status, body = f.keepCall("POST", path, ownerToken, input)
	released := cleanupObject(t, status, body, 200)
	if released["status"].(map[string]any)["kept"] != false || released["appliedRevision"] != float64(2) {
		t.Fatal(body)
	}
	status, body = f.keepCall("POST", "/keep", ownerToken, `{"scope":{"kind":"title","id":"film"},"expectedRevision":2,"requestId":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}`)
	cleanupObject(t, status, body, 201)
	status, body = f.keepCall("POST", path, ownerToken, input)
	last := cleanupObject(t, status, body, 200)
	if last["changeId"] != released["changeId"] || last["replayed"] != true || last["superseded"] != true || last["status"].(map[string]any)["kept"] != true {
		t.Fatal(body)
	}
	var note string
	if err := f.raw.QueryRow("SELECT note FROM media_keep_changes WHERE id=?", created["changeId"]).Scan(&note); err != nil || note != "Keep it" {
		t.Fatal(note, err)
	}
	if count(t, f, "SELECT COUNT(*) FROM media_keep_changes") != 3 {
		t.Fatal("expected only the three explicit changes")
	}
}

func TestMediaKeepReleaseRefusesNewFileIdentityAndProtectionFollowsOldAliases(t *testing.T) {
	f := mediaKeepFixture(t)
	root := t.TempDir()
	path, alias, sentinel := filepath.Join(root, "film.mkv"), filepath.Join(root, "alias.mkv"), filepath.Join(root, "outside.mkv")
	for name, content := range map[string]string{path: "movie", sentinel: "untouched"} {
		if err := os.WriteFile(name, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Link(path, alias); err != nil {
		t.Fatal(err)
	}
	for id, name := range map[string]string{"source": path, "alias": alias, "outside": sentinel} {
		title := "film"
		if id != "source" {
			title = "other"
		}
		storetest.Exec(t, f.raw, "INSERT INTO files(id,title_id,path,mime) VALUES (?,?,?,'video/x-matroska')", id, title, name)
		proof, ok := arrCatalogueIdentity(name)
		if !ok {
			t.Fatal(name)
		}
		storetest.Exec(t, f.raw, "INSERT INTO catalogued_file_identities VALUES (?,?,?,?,?,?)", id, name, proof.Device, proof.Inode, proof.Size, proof.Mtime)
	}
	status, body := f.keepCall("POST", "/keep", ownerToken, `{"scope":{"kind":"file","id":"source"},"expectedRevision":0,"requestId":"cccccccccccccccccccccccccccccccc"}`)
	cleanupObject(t, status, body, 201)
	status, body = f.keepCall("GET", "?kind=file&id=alias", ownerToken, "")
	if state := cleanupObject(t, status, body, 200); state["protectedByAnotherScope"] != true || state["kept"] != false {
		t.Fatal(body)
	}
	status, body = f.keepCall("POST", "/release-previews", ownerToken, `{"scope":{"kind":"file","id":"source"},"expectedRevision":1}`)
	review := cleanupObject(t, status, body, 201)
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("different inode"), 0600); err != nil {
		t.Fatal(err)
	}
	status, body = f.keepCall("POST", "/release-previews/"+review["id"].(string)+"/confirm", ownerToken,
		fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, review["digest"]))
	expect(t, status, body, 409, cleanupError("The target, protection or review changed. Review removal again."))
	proof, ok := arrCatalogueIdentity(sentinel)
	if !ok {
		t.Fatal("missing sentinel")
	}
	protection, err := fileProtection(storeQueries{f.store}, "outside", &proof, nil)
	if err != nil || protection != fileKeepUnknown {
		t.Fatal(protection, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	protection, err = fileProtection(storeQueries{f.store}, "outside", &proof, func(_ media.Row) (*arrFileProof, bool) { return nil, true })
	if err != nil || protection != fileUnprotected {
		t.Fatal(protection, err)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "untouched" {
		t.Fatal(string(data), err)
	}
}

func TestMediaKeepRechecksAdministratorAfterWaitingForWrite(t *testing.T) {
	f := mediaKeepFixture(t)
	result := changedBeforeTheWrite(t, f, []string{"UPDATE accounts SET is_admin=0 WHERE id='home'"},
		"POST", "/api/"+mediaKeepPath+"/keep",
		`{"scope":{"kind":"title","id":"film"},"expectedRevision":0,"requestId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`)
	expect(t, result.status, result.body, 403, cleanupError(api.MessageOwnerOnly))
	if count(t, f, "SELECT COUNT(*) FROM media_keep_changes") != 0 ||
		count(t, f, "SELECT COUNT(*) FROM media_keep_current") != 0 {
		t.Fatal("revoked administrator changed protection")
	}
}
