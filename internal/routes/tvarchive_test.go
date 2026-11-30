package routes

import (
	"bytes"
	"compress/gzip"
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
)

type archiveFixtureSegment struct {
	Input   []byte
	Epoch   int
	Aligned string
}

func loadArchiveCorpus(t *testing.T, filename string, into any) {
	t.Helper()
	file, err := os.Open("../livetv/testdata/" + filename)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	if err := json.NewDecoder(reader).Decode(into); err != nil {
		t.Fatal(err)
	}
}

func loadArchiveFixture(t *testing.T, filename string, index int) ([]byte, []archiveFixtureSegment) {
	t.Helper()
	var corpus []struct {
		Init     []byte
		Segments []archiveFixtureSegment
	}
	loadArchiveCorpus(t, filename, &corpus)
	return corpus[index].Init, corpus[index].Segments
}

func loadProviderAudioFixture(t *testing.T, index int) ([]archiveFixtureSegment, [][][]byte, [][]string) {
	t.Helper()
	var corpus []struct {
		Video   [][]byte
		Audio   [][][]byte
		Digests [][]string
	}
	loadArchiveCorpus(t, "node-provider-audio.json.gz", &corpus)
	fixture := corpus[index]
	segments := make([]archiveFixtureSegment, len(fixture.Video))
	for i, video := range fixture.Video {
		segments[i] = archiveFixtureSegment{Input: video}
	}
	return segments, fixture.Audio, fixture.Digests
}

func TestProviderArchiveServesNodeIdenticalRetainedMedia(t *testing.T) {
	for _, fixture := range []struct {
		name, file         string
		index, end, levels int
		delay              float64
		encrypted          bool
	}{
		{"fragmented MP4", "node-provider-fmp4.json.gz", 0, 7, 1, 0.04, false},
		{"aligned ladder", "node-provider-fmp4.json.gz", 3, 7, 2, 0.04, false},
		{"encrypted fMP4", "node-provider-fmp4.json.gz", 0, 7, 1, 0.04, true},
		{"plain MPEG-TS", "node-provider-ts.json.gz", 0, 8, 1, 0, false},
		{"reordered MPEG-TS", "node-provider-ts.json.gz", 1, 7, 1, 0.08, false},
		{"external audio", "node-provider-audio.json.gz", 0, 7, 3, 0, false},
		{"external audio and reordered pictures", "node-provider-audio.json.gz", 1, 6, 3, 0.08, false},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			runArchiveFixture(t, fixture.file, fixture.index, fixture.end, fixture.levels, fixture.delay, fixture.encrypted)
		})
	}
}

func runArchiveFixture(t *testing.T, filename string, fixtureIndex, end, levels int, delay float64, encrypted bool) {
	t.Helper()
	availability := mediaproc.New(mediaproc.Config{})
	missing := availability.Available(mediaproc.FFprobe)
	availability.Close()
	if missing != nil {
		t.Skip("ffprobe is needed to validate the fixture")
	}
	var init []byte
	var segments []archiveFixtureSegment
	var tracks [][][]byte
	var digests [][]string
	audioGroup := filename == "node-provider-audio.json.gz"
	if audioGroup {
		segments, tracks, digests = loadProviderAudioFixture(t, fixtureIndex)
	} else {
		init, segments = loadArchiveFixture(t, filename, fixtureIndex)
	}
	channel := liveChannel("one", "One")
	var providerURL string
	var advertised, firstRead atomic.Int64
	keyBytes := []byte("fixture-key-0001")
	encrypt := func(data []byte, iv uint64) []byte {
		block, err := aes.NewCipher(keyBytes)
		if err != nil {
			panic(err)
		}
		padding := aes.BlockSize - len(data)%aes.BlockSize
		out := append(bytes.Clone(data), bytes.Repeat([]byte{byte(padding)}, padding)...)
		var nonce [aes.BlockSize]byte
		binary.BigEndian.PutUint64(nonce[8:], iv)
		cipher.NewCBCEncrypter(block, nonce[:]).CryptBlocks(out, out)
		return out
	}
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id='one',One\n%s/root.m3u8\n", providerURL)
		case "/root.m3u8":
			w.Header().Set("Content-Type", playlistType)
			if audioGroup {
				io.WriteString(w, "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"English\",LANGUAGE=\"en\",DEFAULT=YES,URI=\"1/media.m3u8\"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"Portuguese\",LANGUAGE=\"pt\",URI=\"2/media.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=160x120,FRAME-RATE=25,AUDIO=\"audio\"\n0/media.m3u8\n")
				return
			}
			io.WriteString(w, "#EXTM3U\n#EXT-X-VERSION:7\n")
			for rung := range levels {
				fmt.Fprintf(w, "#EXT-X-STREAM-INF:BANDWIDTH=%d,RESOLUTION=320x240,FRAME-RATE=25.000\n%d/media.m3u8\n", 900000+rung*100000, rung)
			}
		case "/0/media.m3u8", "/1/media.m3u8", "/2/media.m3u8":
			w.Header().Set("Content-Type", playlistType)
			io.WriteString(w, "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n")
			if len(init) > 0 {
				if encrypted {
					io.WriteString(w, "#EXT-X-KEY:METHOD=AES-128,URI=\"/key\",IV=0x7b\n")
				}
				io.WriteString(w, "#EXT-X-MAP:URI=\"init.mp4\"\n")
			}
			if encrypted {
				io.WriteString(w, "#EXT-X-KEY:METHOD=AES-128,URI=\"/key\"\n")
			}
			for seq := range advertised.Load() + 1 {
				if seq > 0 && segments[seq].Epoch != segments[seq-1].Epoch {
					io.WriteString(w, "#EXT-X-DISCONTINUITY\n")
				}
				fmt.Fprintf(w, "#EXTINF:1.000000,\nseg/%d.m4s\n", seq)
			}
		case "/key":
			w.Header().Set("Cache-Control", "no-store")
			w.Write(keyBytes)
		case "/0/init.mp4", "/1/init.mp4":
			w.Header().Set("Content-Type", "video/mp4")
			if encrypted {
				w.Write(encrypt(init, 123))
			} else {
				w.Write(init)
			}
		default:
			rung, resource, _ := strings.Cut(r.URL.Path, "/seg/")
			seq, err := strconv.Atoi(strings.TrimSuffix(resource, ".m4s"))
			if err != nil || seq < 0 || seq >= len(segments) || int64(seq) > advertised.Load() {
				http.NotFound(w, r)
				return
			}
			contentType := "video/mp2t"
			if len(init) > 0 {
				contentType = "video/mp4"
			}
			w.Header().Set("Content-Type", contentType)
			data := segments[seq].Input
			if audioGroup && rung != "/0" {
				index, _ := strconv.Atoi(strings.TrimPrefix(rung, "/"))
				data = tracks[index-1][seq]
			}
			if encrypted {
				w.Write(encrypt(data, uint64(seq)))
			} else {
				w.Write(data)
			}
			firstRead.Add(1)
		}
	}))
	t.Cleanup(provider.Close)
	providerURL = provider.URL
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: providerURL + "/channels", PlaylistDefined: true, Tuners: "1", TunerOwner: "lanternd", TimeshiftMinutes: "1", CacheMB: "768",
	}}
	f := newFixtureWith(t, env)
	key := newRecordingEnv(env).playlistKey
	if _, err := f.raw.Exec("INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,?,?,1,6,?)", channel, "one", "One", key); err != nil {
		t.Fatal(err)
	}
	catalog, _ := jsjson.Marshal([][2]string{{channel, providerURL + "/root.m3u8"}})
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'",
		"INSERT INTO settings VALUES ('tv_playback_catalog_revision','"+digestText(string(catalog))+"')")
	registry := liveRouter(t, f, true, nil)
	lease := startLive(t, f, channel, ownerToken)
	shiftURL := "/api/tv/timeshift/" + lease.ID + "?clock=1"
	if status, body := f.send(http.MethodGet, lease.StreamURL, ownerToken, ""); status != 200 {
		t.Fatal(status, body)
	}
	wait := func(condition func() bool) {
		t.Helper()
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		timeout := time.NewTimer(30 * time.Second)
		defer timeout.Stop()
		for !condition() {
			select {
			case <-tick.C:
			case <-timeout.C:
				_, body := f.send(http.MethodGet, shiftURL, ownerToken, "")
				t.Fatalf("archive did not advance: %s", body)
			}
		}
	}
	wait(func() bool { return firstRead.Load() >= int64(levels) })
	advertised.Store(int64(min(7, len(segments)-1)))
	wait(func() bool {
		status, body := f.send(http.MethodGet, shiftURL, ownerToken, "")
		var shift liveShiftDTO
		if status != 200 || json.Unmarshal([]byte(body), &shift) != nil {
			t.Fatal(status, body)
		}
		if !shift.Available && (shift.Reason == nil || *shift.Reason != "starting") {
			t.Fatal(body)
		}
		return shift.Available && shift.Window.Live >= float64(end)
	})
	code, body := f.send(http.MethodPost, shiftURL, ownerToken, `{"oldest":true}`)
	var view liveShiftViewDTO
	if code != 200 || json.Unmarshal([]byte(body), &view) != nil || view.Position != 0 || view.End != float64(end) || view.PresentationDelay != delay {
		t.Fatal(code, body)
	}
	if audioGroup {
		code, master := f.send(http.MethodGet, view.StreamURL+"&cap=120", ownerToken, "")
		if code != 200 || !strings.Contains(master, `URI="`+view.StreamURL+`&native=stream1.m3u8&cap=120"`) {
			t.Fatal(code, master)
		}
	}
	for level := range levels {
		code, body = f.send(http.MethodGet, view.StreamURL+fmt.Sprintf("&native=stream%d.m3u8", level), ownerToken, "")
		if code != 200 || !audioGroup && !strings.Contains(body, "#EXT-X-DISCONTINUITY\n") {
			t.Fatal(code, body)
		}
		var index int
		for line := range strings.SplitSeq(body, "\n") {
			if !strings.HasPrefix(line, "/api/") {
				continue
			}
			code, segment := f.send(http.MethodGet, line, ownerToken, "")
			if code != 200 {
				t.Fatalf("retained segment %d: HTTP %d %s", index, code, segment)
			}
			wanted := segments[index].Aligned
			if audioGroup {
				wanted = digests[level][index]
			}
			if digest := fmt.Sprintf("%x", sha256.Sum256([]byte(segment))); digest != wanted {
				t.Fatalf("retained segment %d: SHA-256 %s, want %s", index, digest, wanted)
			}
			index++
		}
		if index != end {
			t.Fatal(index)
		}
	}
	if code, body := f.send(http.MethodDelete, "/api/tv/session/"+lease.ID, ownerToken, ""); code != 200 {
		t.Fatal(code, body)
	}
	wait(func() bool {
		registry.mu.Lock()
		defer registry.mu.Unlock()
		return len(registry.slots) == 0
	})
	names, err := os.ReadDir(f.env.Media.LiveCacheRoot + "-lanternd")
	if err != nil || len(names) != 2 {
		t.Fatal(names, err)
	}
}
