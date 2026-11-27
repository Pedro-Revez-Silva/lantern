package routes

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
	"lantern/internal/vod"
)

func TestVODPartsStartRechecksEveryPendingMemberInTheClaimTransaction(t *testing.T) {
	root := t.TempDir()
	library := filepath.Join(root, "shows")
	if err := os.Mkdir(library, 0700); err != nil {
		t.Fatal(err)
	}
	options := media.Options{Libraries: `[{"id":"shows","name":"Shows","path":` + strconv.Quote(library) + `,"kind":"series"}]`,
		PlaybackCacheRoot: filepath.Join(root, "node"), NativeCacheRoot: filepath.Join(root, "native"), LiveCacheRoot: filepath.Join(root, "live")}
	f := newFixtureWith(t, nodeenv.Options{Media: options})
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,age_rating) VALUES ('show','Show','series',12)")
	storetest.Exec(t, f.raw, "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('episode','show',1,1,'Episode')")
	set := strings.Repeat("a", 32)
	digest := strings.Repeat("b", 64)
	clock := vod.Clock{End: 3 * vod.ClockRate}
	size := vod.Size{Width: 320, Height: 180}
	var members []vod.PartMemberFact
	for index, fileID := range []string{"first", "second"} {
		members = append(members, vod.PartMemberFact{Ordinal: index + 1, FileID: fileID, Clock: clock, FPSNum: 12, FPSDen: 1,
			Video: vod.PartVideoFact{Codec: "h264", Width: 320, Height: 180}, Display: size, FormatName: "mov,mp4,m4a,3gp,3g2,mj2",
			Audio: []vod.PartAudioFact{}, Text: []vod.PartTrackFact{}, Bitmap: []vod.PartBitmapFact{}, Sidecars: []vod.PartSidecarFact{}})
	}
	timeline, err := json.Marshal(vod.PartsTimeline{Version: 1, Clock: vod.PartsClockVersion, Duration: 6,
		DurationTicks: 6 * vod.ClockRate, Members: members, Output: vod.PartOutput{Size: size, Reference: 1}, MaxFPS: 12})
	if err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, `INSERT INTO episode_part_sets VALUES (?, 'show','episode',2,?,?,'{"audio":[],"captions":[]}',
		'{}',1,'owner','home','review','review-digest',1)`, set, string(timeline), digest)
	config, err := json.Marshal([]any{"episode-parts-library-v1", "shows", "series", false, library, library, []string{}})
	if err != nil {
		t.Fatal(err)
	}
	for _, member := range members {
		path := filepath.Join(library, member.FileID+".mp4")
		if err := os.WriteFile(path, []byte("part"), 0600); err != nil {
			t.Fatal(err)
		}
		info, err := statPath(path)
		if err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,episode_id,path,mime,library_id) VALUES (?,'show','episode',?,'video/mp4','shows')", member.FileID, path)
		storetest.Exec(t, f.raw, `INSERT INTO episode_part_members VALUES (?, ?, ?, (SELECT rowid FROM files WHERE id=?), 'shows', ?, ?, ?, ?, ?, ?, 'provenance', '{}')`,
			set, member.Ordinal, member.FileID, member.FileID, api.Digest(string(config)), path, strconv.FormatUint(uint64(info.Dev), 10),
			strconv.FormatUint(info.Ino, 10), strconv.FormatInt(info.Size, 10), strconv.FormatInt(info.Mtim.Nano(), 10))
	}
	v := vodRoutes{media: options, ownership: newVodOwnership(), manager: newVodManager(), vodRuntime: &vodRuntime{media: options}}
	v.media.NativeCacheRoot = filepath.Join(root, "local-test")
	routes := v.sessionRoutes()
	routes[0].Start = v.open
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: []string{"vod"}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	held, change := make(chan struct{}), make(chan struct{})
	writer := make(chan error, 1)
	go func() {
		writer <- f.store.Write(t.Context(), func(tx *store.Tx) error {
			close(held)
			<-change
			_, err := tx.Exec(t.Context(), "UPDATE files SET present=0 WHERE id='second'")
			return err
		})
	}()
	select {
	case <-held:
	case err := <-writer:
		t.Fatal(err)
	case <-t.Context().Done():
		t.Fatal(t.Context().Err())
	}
	release := true
	defer func() {
		if release {
			close(change)
		}
	}()
	response := make(chan *httptest.ResponseRecorder, 1)
	body := `{"episodeId":"episode","fileId":"first","partsId":"` + set + `","partsContract":1}`
	go func() {
		response <- recorderVOD(routeForTest(router), "POST", "/api/media-versions/show/playback", ownerToken, body)
	}()
	m := v.manager
	observeVODState(t, func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, targets := range m.pending {
			if len(targets) == 2 && targets[0].fileID == "first" && targets[1].fileID == "second" {
				return true
			}
		}
		return false
	})
	close(change)
	release = false
	if err := <-writer; err != nil {
		t.Fatal(err)
	}
	if result := <-response; result.Code != 409 {
		t.Fatalf("the changed second member returned %d %s", result.Code, result.Body.String())
	}
	m.mu.Lock()
	remaining := len(m.pending) + len(m.sessions)
	m.mu.Unlock()
	if remaining != 0 || count(t, f, "SELECT COUNT(*) FROM media_claims") != 0 {
		t.Fatal("a refused multipart start left an active start, session or claim")
	}
}
