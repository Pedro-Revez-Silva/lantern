package recordingcleanup

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func TestRecordingOrphanBrowseClassifiesWithoutReadingCandidateContent(t *testing.T) {
	q, referenced, _, _ := referenceFixture(t)
	a, root := archiveFixture(t)
	unreferenced := strings.Repeat("d", 64)
	differentContent := []byte("deliberately does not match the candidate name")
	for _, hash := range []string{referenced, unreferenced} {
		if err := os.WriteFile(filepath.Join(root, "assets", hash+".bin"), differentContent, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	directory, err := a.BrowseAssets()
	if err != nil {
		t.Fatal(err)
	}
	defer directory.Close()
	at := time.Now().Add(48 * time.Hour).UnixMilli()
	clock, observation, err := directory.Observe(unreferenced)
	if err != nil || observation.State != "" {
		t.Fatal(observation, err)
	}
	decision, err := OrphanCandidateFence(q, unreferenced, clock, at)
	if err != nil || decision.State != "" || clock.Bytes() != int64(len(differentContent)) {
		t.Fatal(decision, err)
	}
	clock, observation, err = directory.Observe(referenced)
	if err != nil || observation.State != "" {
		t.Fatal(observation, err)
	}
	decision, err = OrphanCandidateFence(q, referenced, clock, at)
	if err != nil || decision.State != "referenced" {
		t.Fatal(decision, err)
	}
	storetest.Exec(t, q.DB, "DROP INDEX dvr_fragment_asset")
	decision, err = OrphanCandidateFence(q, referenced, clock, at)
	if err != nil || decision.Reason != "indexes-unavailable" {
		t.Fatal(decision, err)
	}
}
