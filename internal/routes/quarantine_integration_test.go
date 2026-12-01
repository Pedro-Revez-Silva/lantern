package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

type quarantineTestFixture struct {
	f                          *fixture
	root, media, source, spill string
}

func newQuarantineTestFixture(t *testing.T) quarantineTestFixture {
	t.Helper()
	dir := t.TempDir()
	root, original := filepath.Join(dir, "quarantine"), filepath.Join(dir, "library")
	for _, path := range []string{root, original} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
	}
	env := nodeenv.Options{Media: media.Options{
		Libraries:         fmt.Sprintf(`[{"id":"films","name":"Films","path":%q,"quarantine":%q}]`, original, root),
		PlaybackCacheRoot: filepath.Join(dir, "vod"), LiveCacheRoot: filepath.Join(dir, "iptv"),
	}}
	f := mediaKeepFixtureWith(t, newFixtureWith(t, env))
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	storetest.Exec(t, f.raw, "INSERT OR REPLACE INTO settings VALUES ('media_lifecycle_instance','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),('media_lifecycle_epoch','0'),('media_lifecycle_restored','0')")
	storetest.Exec(t, f.raw, "UPDATE media_lifecycle_policy SET state='active',revision=1,profile_id='owner',account_id='home' WHERE id='library'")
	path, spill := filepath.Join(original, "film.mkv"), filepath.Join(dir, "unrelated.mkv")
	for filename, content := range map[string]string{path: "reviewed film", spill: "unrelated film"} {
		if err := os.WriteFile(filename, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	storetest.Exec(t, f.raw, "INSERT INTO files(id,title_id,path,mime,library_id) VALUES ('source','film',?,'video/x-matroska','films')", path)
	proof, ok := arrCatalogueIdentity(path)
	if !ok {
		t.Fatal("cannot read the fixture identity")
	}
	storetest.Exec(t, f.raw, "INSERT INTO catalogued_file_identities VALUES ('source',?,?,?,?,?)", path, proof.Device, proof.Inode, proof.Size, proof.Mtime)
	return quarantineTestFixture{f, root, original, path, spill}
}

func (f quarantineTestFixture) request(method, suffix, token, body string) (int, string) {
	return f.f.send(method, "/api/"+libraryLifecyclePath+"/"+suffix, token, body)
}

func TestQuarantineRejectsChangedReviewsAndKeepsUnrelatedMedia(t *testing.T) {
	tests := []struct {
		name     string
		mutate   func(*testing.T, quarantineTestFixture)
		status   int
		contains string
	}{
		{"expired", func(t *testing.T, f quarantineTestFixture) {
			storetest.Exec(t, f.f.raw, "UPDATE media_quarantine_previews SET expires_at=1")
		}, 409, "This review expired. Review again."},
		{"permission revoked", func(t *testing.T, f quarantineTestFixture) {
			storetest.Exec(t, f.f.raw, "UPDATE accounts SET is_admin=0 WHERE id='home'")
		}, 403, libraryLifecycleRefusal},
		{"marked keep", func(t *testing.T, f quarantineTestFixture) {
			status, body := f.f.keepCall("POST", "/keep", ownerToken,
				`{"scope":{"kind":"title","id":"film"},"expectedRevision":0,"requestId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`)
			cleanupObject(t, status, body, 201)
		}, 409, "Permanent protection prevents moving one of these files."},
		{"unreviewed hard link", func(t *testing.T, f quarantineTestFixture) {
			if err := os.Link(f.source, filepath.Join(filepath.Dir(f.root), "unreviewed-link")); err != nil {
				t.Fatal(err)
			}
		}, 409, "An unreviewed physical link protects one of these files."},
		{"a replaced inode", func(t *testing.T, f quarantineTestFixture) {
			if err := os.Rename(f.source, f.source+".saved"); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(f.source, []byte("different inode"), 0600); err != nil {
				t.Fatal(err)
			}
		}, 409, "The reviewed files or protection changed. Review the current state again."},
		{"symlink to unrelated media", func(t *testing.T, f quarantineTestFixture) {
			if err := os.Remove(f.source); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(f.spill, f.source); err != nil {
				t.Fatal(err)
			}
		}, 409, "The reviewed files or protection changed. Review the current state again."},
		{"replaced quarantine root", func(t *testing.T, f quarantineTestFixture) {
			if err := os.Rename(f.root, f.root+".saved"); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(f.root, 0700); err != nil {
				t.Fatal(err)
			}
		}, 409, quarantineReconcileFirst},
		{"live playback claim", func(t *testing.T, f quarantineTestFixture) {
			storetest.Exec(t, f.f.raw, "INSERT INTO media_claims VALUES ('playback-test','viewer','playback',?,?)", now+30000, now)
			storetest.Exec(t, f.f.raw, "INSERT INTO media_claim_resources VALUES ('playback-test',0,'file','source','films',NULL,NULL)")
		}, 409, quarantineConflict},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			f := newQuarantineTestFixture(t)
			status, body := f.request("GET", "status", ownerToken, "")
			cleanupObject(t, status, body, 200)
			waitUntilReady := func() {
				t.Helper()
				for i := 0; i < 10; i++ {
					status, body := f.request("GET", "status", ownerToken, "")
					state := cleanupObject(t, status, body, 200)["policy"].(map[string]any)
					if state["localCutover"] == "complete" {
						return
					}
				}
				t.Fatal("library lifecycle did not reach strict admission")
			}
			waitUntilReady()
			id, confirm := cleanupReview(t, f.request, "quarantine-previews", `{"fileIds":["source"]}`)
			test.mutate(t, f)
			status, body = f.request("POST", "quarantine-previews/"+id+"/confirm", ownerToken, confirm)
			expect(t, status, body, test.status, cleanupError(test.contains))
			if data, err := os.ReadFile(f.spill); err != nil || string(data) != "unrelated film" {
				t.Fatal("outside media changed", string(data), err)
			}
			if count(t, f.f, "SELECT count(*) FROM media_quarantine_operations") != 0 ||
				count(t, f.f, "SELECT count(*) FROM media_file_availability") != 0 {
				t.Fatal("refusal reserved an effect or changed availability")
			}
			if _, err := os.Stat(filepath.Join(f.root, "items")); err == nil {
				items, err := os.ReadDir(filepath.Join(f.root, "items"))
				if err != nil || len(items) != 0 {
					t.Fatal("refusal created a private item", items, err)
				}
			}
		})
	}
}
