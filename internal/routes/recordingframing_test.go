package routes

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

type framing struct {
	status  int
	length  string
	chunked bool
	size    int
}

func (f *fixture) framingOf(method, path string) framing {
	f.t.Helper()
	request, err := http.NewRequest(method, f.server.URL+path, nil)
	if err != nil {
		f.t.Fatal(err)
	}
	request.Header.Set("Cookie", "lantern_device="+ownerToken)
	response, err := http.DefaultTransport.RoundTrip(request)
	if err != nil {
		f.t.Fatal(err)
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(response.Body)
	if err != nil {
		f.t.Fatalf("%s %s: %v", method, path, err)
	}
	return framing{status: response.StatusCode, length: response.Header.Get("Content-Length"), chunked: len(response.TransferEncoding) > 0, size: len(payload)}
}

func TestRecordingResourcesAreFramedLikeNodesAdapter(t *testing.T) {
	f := recordingFixture(t)
	assets := filepath.Join(f.env.Media.RecordingsRoot, "assets")
	sizes := []int{0, 1, 65535, 65536, 65537, 200000}
	hashes := map[int]string{}
	for i, size := range sizes {
		body := make([]byte, size)
		for k := range body {
			body[k] = byte(k)
		}
		if size > 0 {
			body[0] = 0x47
		}
		sum := sha256.Sum256(body)
		hashes[size] = hex.EncodeToString(sum[:])
		if err := os.WriteFile(filepath.Join(assets, hashes[size]+".bin"), body, 0o600); err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, f.raw, "INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,created_at) VALUES (?,?,?,?,?,6,?)", fmt.Sprintf("size-%d", size), "t1", "run", fmt.Sprintf("s%d", i), hashes[size], 10+i)
	}
	status, body := f.send("POST", "/api/recordings/"+writeRecording+"/viewer", ownerToken, "{}")
	var opened struct{ ID string }
	if status != 201 || json.Unmarshal([]byte(body), &opened) != nil || opened.ID == "" {
		t.Fatalf("open a viewer: %d %s", status, body)
	}
	base := "/api/recordings/" + writeRecording + "/"
	for _, viewer := range []string{"", "?viewer=" + opened.ID} {
		for _, size := range sizes {
			path := base + "asset/" + hashes[size] + viewer
			got := f.framingOf("GET", path)
			want := framing{status: 200, size: size}
			if size <= recordingChunk {
				want.length = strconv.Itoa(size)
			} else {
				want.chunked = true
			}
			if got != want {
				t.Errorf("GET %d-byte asset%s: %+v, want %+v", size, viewer, got, want)
			}
			if head := f.framingOf("HEAD", path); head != (framing{status: 200}) {
				t.Errorf("HEAD %d-byte asset%s: %+v, want neither a length nor chunking", size, viewer, head)
			}
		}
		for _, resource := range []string{"master.m3u8", "track/t1"} {
			got := f.framingOf("GET", base+resource+viewer)
			if got.status != 200 || got.chunked || got.length != strconv.Itoa(got.size) {
				t.Errorf("GET %s%s: %+v, want a length equal to its body", resource, viewer, got)
			}
		}
	}
	long := strings.Repeat("#EXT-X-DISCONTINUITY\n", recordingChunk/len("#EXT-X-DISCONTINUITY\n")+1)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET master=? WHERE id=?", "#EXTM3U\n"+long+"track/t1", writeRecording)
	if got := f.framingOf("GET", base+"master.m3u8?viewer="+opened.ID); got.status != 200 || !got.chunked || got.length != "" || got.size <= recordingChunk {
		t.Errorf("a master playlist longer than one chunk: %+v, want chunked", got)
	}
}
