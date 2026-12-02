package routes

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/jsjson"
	"lantern/internal/librarycleanup"
	"lantern/internal/store/storetest"
)

type retainedLibraryFixture struct {
	quarantineTestFixture
	staged    string
	operation string
}

func newRetainedLibraryFixture(t *testing.T) retainedLibraryFixture {
	t.Helper()
	f := newQuarantineTestFixture(t)
	for i := 0; i < 10; i++ {
		status, body := f.request("GET", "status", ownerToken, "")
		view := cleanupObject(t, status, body, 200)
		if view["policy"].(map[string]any)["localCutover"] == "complete" {
			break
		}
		if i == 9 {
			t.Fatal(body)
		}
	}
	preview, _ := cleanupReview(t, f.request, "quarantine-previews", `{"fileIds":["source"]}`)
	var raw string
	if err := f.f.raw.QueryRow("SELECT snapshot FROM media_quarantine_previews WHERE id=?", preview).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var snapshot quarantineSnapshot
	if err := json.Unmarshal([]byte(raw), &snapshot); err != nil {
		t.Fatal(err)
	}
	c := &NewServices(f.f.env).libraryCleanup
	config, err := c.quarantineConfig("films")
	if err != nil {
		t.Fatal(err)
	}
	key := librarycleanup.ItemKey{OperationID: strings.Repeat("b", 32), ItemID: strings.Repeat("c", 32)}
	snapshot.ItemID = key.ItemID
	proof, err := jsjson.Marshal(snapshot.wire())
	if err != nil {
		t.Fatal(err)
	}
	journal, err := librarycleanup.OpenJournal(librarycleanup.JournalOptions{
		Root: config.Root, SourceRoot: config.SourceRoot, Instance: strings.Repeat("a", 32), Library: "films",
		ProtectedRoots: config.ProtectedRoots, Witness: librarycleanup.EmptyHead(),
	}, func() error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	defer journal.Close()
	item := librarycleanup.OperationItem{ItemKey: key, Epoch: 1}
	a := int64(now) - 2*libraryPurgeDay
	guard := func() error { return nil }
	head, _, err := journal.WriteIntent(librarycleanup.Intent{OperationItem: item, Action: "quarantine", Entries: snapshot.Entries}, librarycleanup.EmptyHead(), a, guard)
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.PrepareItem(key, guard); err != nil {
		t.Fatal(err)
	}
	staged := filepath.Join(f.root, librarycleanup.StagedRelative(key, "main"))
	if err := os.Rename(f.source, staged); err != nil {
		t.Fatal(err)
	}
	head, _, err = journal.WriteOutcome(librarycleanup.Outcome{OperationItem: item, State: "staged"}, head, a, guard)
	if err != nil {
		t.Fatal(err)
	}
	if err := journal.Close(); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.f.raw, "UPDATE files SET present=0 WHERE id='source'")
	storetest.Exec(t, f.f.raw, "UPDATE settings SET value='1' WHERE key='media_lifecycle_epoch'")
	storetest.Exec(t, f.f.raw, `INSERT INTO media_quarantine_operations (id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,created_at,updated_at,result)
		VALUES (?,?,'owner','home','films','quarantine',1,?,'quarantined','Retained',?,?,'{}')`, key.OperationID, preview, string(proof), a, a)
	storetest.Exec(t, f.f.raw, "UPDATE media_quarantine_previews SET confirmed_at=?,operation_id=? WHERE id=?", a, key.OperationID, preview)
	storetest.Exec(t, f.f.raw, "INSERT INTO media_quarantine_audit VALUES ('fixture-audit',?,'owner','projected','{}',?)", key.OperationID, a)
	storetest.Exec(t, f.f.raw, "INSERT INTO media_file_availability VALUES ('source','quarantined',?,?)", key.OperationID, a)
	storetest.Exec(t, f.f.raw, "INSERT OR REPLACE INTO media_quarantine_journals VALUES ('films',?,?,?,?,?)", config.Identity, head.Sequence, head.Hash, a, "0")
	id, confirm := cleanupReview(t, f.request, "purge-policy-previews", `{"action":"enable","expectedRevision":0,"dwellDays":1}`)
	status, body := f.request("POST", "purge-policy-previews/"+id+"/confirm", ownerToken, confirm)
	cleanupObject(t, status, body, 200)
	return retainedLibraryFixture{f, staged, key.OperationID}
}

func TestLibraryPurgeRejectsStaleReviewsAndKeepsUnrelatedMedia(t *testing.T) {
	for _, test := range []struct {
		name     string
		alter    func(*testing.T, retainedLibraryFixture) string
		status   int
		contains string
	}{
		{"expired", func(t *testing.T, f retainedLibraryFixture) string {
			storetest.Exec(t, f.f.raw, "UPDATE media_quarantine_previews SET expires_at=1 WHERE action='purge'")
			return f.staged
		}, 409, "This review expired."},
		{"linked outside review", func(t *testing.T, f retainedLibraryFixture) string {
			link := filepath.Join(filepath.Dir(f.root), "new-link")
			if err := os.Link(f.staged, link); err != nil {
				t.Fatal(err)
			}
			return link
		}, 409, "reviewed files or protection changed"},
		{"changed inode", func(t *testing.T, f retainedLibraryFixture) string {
			moved := f.staged + ".saved"
			if err := os.Rename(f.staged, moved); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(f.staged, []byte("foreign occupant"), 0600); err != nil {
				t.Fatal(err)
			}
			return moved
		}, 409, "reviewed files or protection changed"},
		{"symlink to outside", func(t *testing.T, f retainedLibraryFixture) string {
			moved := f.staged + ".saved"
			if err := os.Rename(f.staged, moved); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(f.spill, f.staged); err != nil {
				t.Fatal(err)
			}
			return moved
		}, 409, "reviewed files or protection changed"},
		{"changed root", func(t *testing.T, f retainedLibraryFixture) string {
			if err := os.Rename(f.root, f.root+".previous"); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(f.root, 0700); err != nil {
				t.Fatal(err)
			}
			return filepath.Join(f.root+".previous", strings.TrimPrefix(f.staged, f.root+"/"))
		}, 409, quarantineReconcileFirst},
		{"keep added", func(t *testing.T, f retainedLibraryFixture) string {
			status, body := f.f.keepCall("POST", "/keep", ownerToken, `{"scope":{"kind":"title","id":"film"},"expectedRevision":0,"requestId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}`)
			cleanupObject(t, status, body, 201)
			return f.staged
		}, 409, "Permanent protection prevents removing"},
		{"playback started", func(t *testing.T, f retainedLibraryFixture) string {
			storetest.Exec(t, f.f.raw, "INSERT INTO media_claims VALUES ('playback-test','viewer','playback',?,?)", now+30000, now)
			storetest.Exec(t, f.f.raw, "INSERT INTO media_claim_resources VALUES ('playback-test',0,'file','source','films',NULL,NULL)")
			return f.staged
		}, 409, "conflicting operation"},
		{"authority revoked", func(t *testing.T, f retainedLibraryFixture) string {
			storetest.Exec(t, f.f.raw, "UPDATE accounts SET is_admin=0 WHERE id='home'")
			return f.staged
		}, 403, libraryLifecycleRefusal},
		{"dwell increased", func(t *testing.T, f retainedLibraryFixture) string {
			storetest.Exec(t, f.f.raw, "UPDATE media_purge_policy SET dwell_ms=?", 3*libraryPurgeDay)
			return f.staged
		}, 409, "recovery window for these files has not ended"},
		{"fractional dwell", func(t *testing.T, f retainedLibraryFixture) string {
			storetest.Exec(t, f.f.raw, "UPDATE media_purge_policy SET dwell_ms=?", float64(libraryPurgeDay)+0.5)
			return f.staged
		}, 503, "Permanent removal settings are invalid"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newRetainedLibraryFixture(t)
			id, confirm := cleanupReview(t, f.request, "purge-previews", fmt.Sprintf(`{"operationId":%q}`, f.operation))
			retained := test.alter(t, f)
			status, body := f.request("POST", "purge-previews/"+id+"/confirm", ownerToken, confirm)
			if status != test.status || !strings.Contains(body, test.contains) {
				t.Fatalf("%d: %s", status, body)
			}
			for file, want := range map[string]string{retained: "reviewed film", f.spill: "unrelated film"} {
				if data, err := os.ReadFile(file); err != nil || string(data) != want {
					t.Fatalf("%s changed: %q, %v", file, data, err)
				}
			}
			var added int
			if err := f.f.raw.QueryRow("SELECT COUNT(*) FROM media_purge_tombstones").Scan(&added); err != nil || added != 0 {
				t.Fatal(added, err)
			}
		})
	}
}

func TestLibraryPurgePreservesFractionalRetainedSince(t *testing.T) {
	f := newRetainedLibraryFixture(t)
	input := fmt.Sprintf(`{"operationId":%q}`, f.operation)
	retained := float64(now) - libraryPurgeDay - 0.5
	storetest.Exec(t, f.f.raw, "INSERT INTO media_quarantine_audit VALUES ('fractional-old',?,'owner','projected','{}',?)", f.operation, retained)
	status, body := f.request("POST", "purge-previews", ownerToken, input)
	review := cleanupObject(t, status, body, 201)
	if review["retainedSince"] != retained || review["eligibleAt"] != float64(now)-0.5 {
		t.Fatal(review)
	}
	storetest.Exec(t, f.f.raw, "INSERT INTO media_quarantine_audit VALUES ('fractional-new',?,'owner','projected','{}',?)", f.operation, retained+1)
	status, body = f.request("POST", "purge-previews", ownerToken, input)
	expect(t, status, body, 409, cleanupError("The recovery window for these files has not ended. Nothing was removed."))
	if data, err := os.ReadFile(f.staged); err != nil || string(data) != "reviewed film" {
		t.Fatalf("the private file changed: %q, %v", data, err)
	}
}
