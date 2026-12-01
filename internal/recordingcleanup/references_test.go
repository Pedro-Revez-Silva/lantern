package recordingcleanup

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

type referenceTestQueries struct {
	*sql.DB
}

func (q referenceTestQueries) Query(statement string, args ...any) (*sql.Rows, error) {
	return q.DB.QueryContext(context.Background(), statement, args...)
}

func referenceFixture(t *testing.T) (referenceTestQueries, string, string, string) {
	t.Helper()
	db := storetest.Raw(t, storetest.NewDatabase(t))
	storetest.CreateFirstUseTables(t, db)
	shared, unique, key := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)
	for _, statement := range []string{
		"CREATE TABLE dvr_recording_media(recording_id TEXT PRIMARY KEY,state TEXT)",
		"INSERT INTO accounts (id, name, username, password, is_admin, created_at) VALUES ('home','Home','test','unused',1,'2026-01-01 10:00:00')",
		"INSERT INTO profiles (id, account_id, name, avatar, is_manager) VALUES ('owner','home','Owner','amber',1)",
		"INSERT INTO tv_channels (id,guide_id,name,number,age_rating) VALUES ('channel','guide','Channel',1,10)",
		"INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at) VALUES ('a','owner','channel','First',1,2,10,'one','complete','master',1,2),('b','owner','channel','Second',1,2,10,'two','complete','master',1,2)",
		"INSERT INTO dvr_tracks (id,recording_id,track_index,kind,attributes) VALUES ('ta','a',0,'video','{}'),('tb','b',0,'video','{}')",
		"INSERT INTO dvr_recording_media VALUES ('b','hidden')",
	} {
		storetest.Exec(t, db, statement)
	}
	storetest.Exec(t, db, "INSERT INTO dvr_fragments(id,track_id,run_id,source_key,asset,init_asset,key_asset,duration,created_at) VALUES ('first','ta','arun','one',?,?,?,6,2),('second','tb','brun','two',?,NULL,NULL,6,2)",
		unique, shared, key, shared)
	return referenceTestQueries{db}, shared, unique, key
}

func TestRecordingRemovalReferencesProtectHiddenMediaAndRejectUnknownEvidence(t *testing.T) {
	q, shared, unique, key := referenceFixture(t)
	result, err := PurgeCandidates(q, []string{"a"})
	if err != nil || strings.Join(result.Shared, ",") != shared || strings.Join(result.Exclusive, ",") != unique+","+key {
		t.Fatalf("hidden recording must keep all asset roles: %+v %v", result, err)
	}
	storetest.Exec(t, q.DB, "UPDATE dvr_recording_media SET state='purged' WHERE recording_id='b'")
	result, err = PurgeCandidates(q, []string{"a"})
	if err != nil || len(result.Shared) != 0 || len(result.Exclusive) != 3 {
		t.Fatalf("an explicitly purged recording stops retaining the shared asset: %+v %v", result, err)
	}
	storetest.Exec(t, q.DB, "UPDATE dvr_fragments SET asset='malformed' WHERE id='second'")
	if _, err := PurgeCandidates(q, []string{"a"}); err != nil {
		t.Fatalf("invalid reference of explicitly purged recording affected another purge: %v", err)
	}
	if orphan := OrphanMetadata(q, unique, OrphanAssetClock{}, 0, nil); orphan.Reason != "reference-unknown" {
		t.Fatalf("invalid graph justified treating asset as orphan: %+v", orphan)
	}
	storetest.Exec(t, q.DB, "UPDATE dvr_recording_media SET state='hidden' WHERE recording_id='b'")
	if _, err := PurgeCandidates(q, []string{"a"}); !errors.Is(err, ErrReference) {
		t.Fatalf("malformed active reference accepted: %v", err)
	}
	storetest.Exec(t, q.DB, "DROP INDEX dvr_fragment_invalid_reference")
	if _, err := PurgeCandidates(q, []string{"a"}); !errors.Is(err, ErrIndexes) {
		t.Fatalf("missing indexes accepted: %v", err)
	}
}
