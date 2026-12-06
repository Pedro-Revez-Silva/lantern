package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestHeldCutRefusesDamagedVideoReference(t *testing.T) {
	for _, tool := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s is unavailable: %v", tool, err)
		}
	}
	root := t.TempDir()
	library := filepath.Join(root, "films")
	if err := os.Mkdir(library, 0700); err != nil {
		t.Fatal(err)
	}
	healthy, damaged := filepath.Join(library, "healthy.mkv"), filepath.Join(library, "damaged.mkv")
	command := exec.CommandContext(t.Context(), "ffmpeg", "-v", "error", "-nostdin",
		"-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=4", "-f", "lavfi", "-i", "sine=r=48000:d=12",
		"-c:v", "libx264", "-threads:v", "1", "-preset", "ultrafast", "-bf", "0", "-g", "48", "-c:a", "aac", healthy)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("generate fixture: %v\n%s", err, output)
	}
	probe := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-select_streams", "v:0",
		"-show_entries", "packet=pos,size", "-of", "json", healthy)
	output, err := probe.Output()
	if err != nil {
		t.Fatal(err)
	}
	var mediaPackets struct {
		Packets []struct {
			Pos  int `json:"pos,string"`
			Size int `json:"size,string"`
		}
	}
	if err := json.Unmarshal(output, &mediaPackets); err != nil || len(mediaPackets.Packets) != 96 {
		t.Fatalf("fixture packets: %d, %v", len(mediaPackets.Packets), err)
	}
	packet := mediaPackets.Packets[94]
	data, err := os.ReadFile(healthy)
	if err != nil {
		t.Fatal(err)
	}
	offset := packet.Pos + packet.Size/2
	if packet.Size <= 32 || offset < 0 || offset+16 > len(data) {
		t.Fatalf("fixture reference packet outside expected bounds: %+v", packet)
	}
	for i := offset; i < offset+16; i++ {
		data[i] = 255
	}
	if err := os.WriteFile(damaged, data, 0600); err != nil {
		t.Fatal(err)
	}
	cache := filepath.Join(root, "vod")
	f := newFixtureWith(t, nodeenv.Options{Media: media.Options{
		Libraries:         fmt.Sprintf(`[{"id":"films","name":"Films","path":%q,"kind":"movies"}]`, library),
		PlaybackCacheRoot: filepath.Join(root, "node-vod"),
		LiveCacheRoot:     filepath.Join(root, "live"),
		NativeCacheRoot:   cache,
	}})
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',12)")
	for _, sample := range []struct {
		id, path string
		status   int
	}{
		{"healthy", healthy, 200}, {"damaged", damaged, 503},
	} {
		storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,path,mime,library_id) VALUES (?,'film',?,'video/x-matroska','films')", sample.id, sample.path)
		status, body := f.send(http.MethodPost, "/api/media-versions/film/playback", ownerToken,
			fmt.Sprintf(`{"episodeId":null,"fileId":%q,"mode":"auto","audioTrack":1}`, sample.id))
		var session struct {
			ID     string
			Levels []struct{ ID string }
		}
		if status != 200 || json.Unmarshal([]byte(body), &session) != nil || !nativeVODSessionID(session.ID) || len(session.Levels) == 0 {
			t.Fatalf("%s open: %d %s", sample.id, status, body)
		}
		status, body = f.send(http.MethodPost, "/api/playback/"+session.ID+"/ownership", ownerToken, "{}")
		if status != 200 {
			t.Fatalf("%s ownership: %d %s", sample.id, status, body)
		}
		path := fmt.Sprintf("/api/playback/%s/segment/%s/1.ts?profile=owner", session.ID, session.Levels[0].ID)
		for range 2 {
			status, _ = f.send(http.MethodGet, path, ownerToken, "")
			if status != sample.status {
				t.Fatalf("%s held cut: HTTP %d, want %d", sample.id, status, sample.status)
			}
		}
		f.send(http.MethodPost, "/api/playback/"+session.ID+"/stop", ownerToken, "{}")
	}
	cached, err := filepath.Glob(filepath.Join(cache, "*.ts"))
	if err != nil || len(cached) != 1 {
		t.Fatalf("cached cuts: %v, %v; want only the healthy cut", cached, err)
	}

}
