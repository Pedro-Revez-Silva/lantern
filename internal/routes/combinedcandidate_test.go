package routes

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"

	"lantern/internal/vod"
)

func TestCombinedInspectionPersistsExactTimelineAndLeavesNoClaim(t *testing.T) {
	f, root, _ := newScanFixture(t, "", false)
	realMovie(t, filepath.Join(root, "source.mp4"))
	scanWriteFixture(t, root, "source.review.en.srt")
	scanWriteFixture(t, root, "broken.mp4")
	base := "/api/manage/combined-episodes/"
	status, body := f.send(http.MethodGet, base+"libraries", ownerToken, "")
	var libraries struct{ Libraries []combinedLibraryDTO }
	if status != 200 || json.Unmarshal([]byte(body), &libraries) != nil || len(libraries.Libraries) != 1 {
		t.Fatalf("failed to browse libraries: %d %s", status, body)
	}
	status, body = f.send(http.MethodGet, base+"directories/"+libraries.Libraries[0].Root, ownerToken, "")
	var directory struct{ Entries []combinedDirectoryVideo }
	if status != 200 || json.Unmarshal([]byte(body), &directory) != nil || len(directory.Entries) != 2 {
		t.Fatalf("failed to browse directory: %d %s", status, body)
	}
	broken, source := *directory.Entries[0].Token, *directory.Entries[1].Token
	status, body = f.send(http.MethodGet, base+"candidates/"+broken, ownerToken, "")
	expect(t, status, body, 409, `{"error":"FFprobe could not read this file."}`)
	var data string
	if err := f.raw.QueryRow("SELECT data FROM combined_episode_staging WHERE id=?", broken).Scan(&data); err != nil || data != "{}" {
		t.Fatalf("invalid media changed staging: %s (%v)", data, err)
	}
	status, body = f.send(http.MethodGet, base+"candidates/"+source, ownerToken, "")
	var facts combinedCandidateFacts
	if status != 200 || json.Unmarshal([]byte(body), &facts) != nil {
		t.Fatalf("failed to probe candidate: %d %s", status, body)
	}
	if facts.CandidateID != source || facts.Frames != 144 || facts.FrameRate != "24 fps" || facts.Duration != 6 ||
		facts.SidecarCaptions != 1 || len(facts.Audio) != 1 || facts.Audio[0].Label != "aac · 1 channels · 48000 Hz" {
		t.Fatalf("unexpected result: %+v", facts)
	}
	if err := f.raw.QueryRow("SELECT data FROM combined_episode_staging WHERE id=?", source).Scan(&data); err != nil {
		t.Fatal(err)
	}
	var stored struct{ Timeline json.RawMessage }
	if err := json.Unmarshal([]byte(data), &stored); err != nil {
		t.Fatal(err)
	}
	timeline, err := vod.ReadReviewedTimeline(stored.Timeline)
	if err != nil || timeline.Video.Frames != 144 || timeline.Audio[0].StartPts != -1024 {
		t.Fatalf("invalid timeline: %+v (%v)", timeline, err)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM media_claims", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM media_claim_resources", 0)
}

func TestCombinedPacketReaderBoundsAndPreservesLines(t *testing.T) {
	chunks := make(chan []byte, 3)
	chunks <- []byte("-12")
	chunks <- []byte("3,4\n12,")
	chunks <- []byte("35\nlast")
	close(chunks)
	var lines []string
	err := combinedReadLines(chunks, 2, func(line []byte) error {
		lines = append(lines, string(line))
		return nil
	}, func() { t.Error("unexpected cancellation") })
	if err != nil || len(lines) != 3 || lines[0] != "-123,4" || lines[1] != "12,35" || lines[2] != "last" {
		t.Fatalf("got %q, %v", lines, err)
	}
}
