package routes

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/frontdoor"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
	"lantern/internal/vod"
)

func TestVODSessionIDsCarryTheIssuerCheckWithoutChangingTheClientFormat(t *testing.T) {
	grammar := regexp.MustCompile(`^[0-9a-f]{32}$`)
	seen := map[string]bool{}
	for range 100 {
		id := newSessionID()
		if !grammar.MatchString(id) || seen[id] || !nativeVODSessionID(id) {
			t.Fatal("missing, duplicate or incompatible playback capability")
		}
		seen[id] = true
		data, err := hex.DecodeString(id)
		sum := sha256.Sum256(append([]byte("lanternd playback session v1"), data[:12]...))
		if err != nil || !bytes.Equal(sum[:4], data[12:]) {
			t.Fatal("wrong issuer check")
		}
		data[15] ^= 1
		if nativeVODSessionID(hex.EncodeToString(data)) || nativeVODSessionID(strings.ToUpper(id)) {
			t.Fatal("accepted a different issuer or representation")
		}
	}
}

type vodSessionCase struct {
	method, resource, body string
}

var vodSessionCases = []vodSessionCase{
	{method: "POST", resource: "stop"},
	{method: "POST", resource: "ownership", body: `{}`},
	{method: "POST", resource: "heartbeat", body: `{}`},
	{method: "POST", resource: "capabilities", body: `{"contract":"lantern-vod-capabilities-1","source":"not-checked","reason":"native-hls","levels":[{"id":"240","decode":"unknown","smooth":null}]}`},
	{method: "POST", resource: "metrics", body: `{"firstFrameMs":1200,"stalls":0,"bandwidth":45678,"buffer":15,"quality":360,"droppedFrames":0,"position":1.5}`},
	{method: "GET", resource: "master.m3u8"},
	{method: "HEAD", resource: "master.m3u8"},
	{method: "GET", resource: "level/240.m3u8"},
	{method: "HEAD", resource: "level/240.m3u8"},
	{method: "GET", resource: "segment/240/0.ts"},
	{method: "HEAD", resource: "segment/240/0.ts"},
	{method: "GET", resource: "subtitle/1.vtt"},
	{method: "HEAD", resource: "subtitle/1.vtt"},
	{method: "GET", resource: "sidecar/text.vtt"},
	{method: "HEAD", resource: "sidecar/text.vtt"},
	{method: "GET", resource: "original"},
	{method: "HEAD", resource: "original"},
	{method: "GET", resource: "remux.mp4"},
	{method: "HEAD", resource: "remux.mp4"},
}

func recorderVOD(handler http.Handler, method, path, token, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://lantern.test"+path, strings.NewReader(body))
	r.Header.Set("Cookie", "lantern_device="+token)
	r.Header.Set("X-Lantern-Request", "1")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, r)
	return recorder
}

func assertRetiredVOD(t *testing.T, response *httptest.ResponseRecorder, test vodSessionCase) {
	t.Helper()
	body := `{"error":"` + messageVodGone + `"}`
	if test.method == "HEAD" {
		body = ""
	}
	if response.Code != 404 || response.Body.String() != body ||
		response.Header().Get("Content-Type") != "application/json" ||
		response.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("%s %s: %d %s", test.method, test.resource, response.Code, response.Body.String())
	}
}

func TestVODSessionRoutingKeepsForgottenIDsAndProxiesOnlyNodeIDs(t *testing.T) {
	f := newVodFixture(t)
	var calls atomic.Int32
	nodeID := strings.Repeat("0", 32)
	if nativeVODSessionID(nodeID) {
		t.Fatal("the Node id fixture passes the Go check")
	}
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/playback/"+nodeID+"/original" {
			t.Error("forwarded a Go playback capability")
		}
		calls.Add(1)
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(upstream.Close)
	cfg, err := config.Load(func(key string) string {
		if key == "LANTERN_UPSTREAM" {
			return upstream.URL
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, All(f.env), api.Selection{})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	unknown := newSessionID()
	for _, router := range []*api.Router{f.router, router} {
		front := frontdoor.New(frontdoor.Options{Config: cfg, Native: router})
		for _, test := range vodSessionCases {
			response := recorderVOD(front, test.method, "/api/playback/"+unknown+"/"+test.resource, ownerToken, test.body)
			assertRetiredVOD(t, response, test)
		}
		if response := recorderVOD(front, "GET", "/api/playback/"+unknown+"/%FF", ownerToken, ""); response.Code != 400 || response.Body.String() != "Invalid URL" {
			t.Error("the invalid URL answer differed")
		}
		if response := recorderVOD(front, "GET", "/api/playback/"+nodeID+"/original", ownerToken, ""); response.Code != http.StatusTeapot {
			t.Error("the Node id did not reach Node")
		}
	}
	if calls.Load() != 2 {
		t.Fatal("the only upstream requests should carry the Node id")
	}
}

func TestVODCountedNodeRoutesKeepAdmissionRefusalsInGo(t *testing.T) {
	f := newVodFixture(t)
	nodeID := strings.Repeat("0", 32)
	path := "/api/playback/" + nodeID + "/ownership"
	response := recorderVOD(routeForTest(f.router), "POST", path, "", "{}")
	if response.Code != 401 {
		t.Fatalf("the refused Node-owned request returned %d: %s", response.Code, response.Body.String())
	}
}

func TestVODSessionBindingRefusesEveryResourceFromAnotherDeviceOrProfile(t *testing.T) {
	f := newVodFixture(t)
	realMovie(t, f.moviePath)
	status, output := f.send("POST", "/api/playback", ownerToken, `{"fileId":"movie","mode":"direct"}`)
	var session struct{ ID string }
	if status != 200 || json.Unmarshal([]byte(output), &session) != nil || !nativeVODSessionID(session.ID) {
		t.Fatalf("playback start failed with status %d", status)
	}
	handler := routeForTest(f.router)
	for _, actor := range []string{memberToken, ownerToken} {
		if actor == ownerToken {
			storetest.Exec(t, f.raw, "UPDATE devices SET active_profile_id='member' WHERE token=?", api.Digest(ownerToken))
		}
		for _, test := range vodSessionCases {
			response := recorderVOD(handler, test.method, "/api/playback/"+session.ID+"/"+test.resource, actor, test.body)
			assertRetiredVOD(t, response, test)
		}
	}
	storetest.Exec(t, f.raw, "UPDATE devices SET active_profile_id='owner' WHERE token=?", api.Digest(ownerToken))
	if status, _ := f.send("POST", "/api/playback/"+session.ID+"/stop", ownerToken, ""); status != 200 {
		t.Fatal("a refused request ended the owner's playback")
	}
}

func routeForTest(router *api.Router) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		handler.ServeHTTP(w, r)
	})
}

type sessionControl struct {
	*vodFixture
	v       vodRoutes
	handler http.Handler
}

func newSessionControl(t *testing.T) sessionControl {
	t.Helper()
	return newSessionControlWithPlayback(t, nodeenv.Playback{})
}

func newSessionControlWithPlayback(t *testing.T, playback nodeenv.Playback) sessionControl {
	t.Helper()
	f := newVodFixture(t)
	realMovie(t, f.moviePath)
	media := f.env.Media
	media.NativeCacheRoot = filepath.Join(t.TempDir(), "native")
	v := vodRoutes{media: media, ownership: newVodOwnership(), manager: newVodManager(),
		vodRuntime: &vodRuntime{media: media, playback: playback}}
	routes := v.sessionRoutes()
	routes[0].Start = v.open
	routes[0].Tables = append(routes[0].Tables, vodTables...)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: []string{"vod"}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	return sessionControl{vodFixture: f, v: v, handler: routeForTest(router)}
}

func (f sessionControl) session(mode string) *vodSession {
	f.t.Helper()
	response := recorderVOD(f.handler, "POST", "/api/playback", ownerToken, `{"fileId":"movie","mode":"`+mode+`"}`)
	if response.Code != 200 {
		f.t.Fatalf("start %s: %d %s", mode, response.Code, response.Body.String())
	}
	var started struct{ ID string }
	if err := json.Unmarshal(response.Body.Bytes(), &started); err != nil {
		f.t.Fatal(err)
	}
	f.v.manager.mu.Lock()
	defer f.v.manager.mu.Unlock()
	return f.v.manager.sessions[sha256.Sum256([]byte(started.ID))]
}

func (f sessionControl) mutate(s *vodSession, action string) *httptest.ResponseRecorder {
	return recorderVOD(f.handler, "POST", "/api/playback/"+s.id+"/"+action, ownerToken, "{}")
}

func TestVODHeartbeatAndExpiryUnderOneSessionLock(t *testing.T) {
	f := newSessionControl(t)
	s := f.session("direct")
	if result := f.mutate(s, "ownership"); result.Code != 200 {
		t.Fatal("ownership refused", result.Code, result.Body.String())
	}
	m := f.v.manager
	s.mu.Lock()
	s.dto.expiresAt = float64(now + 1)
	s.mu.Unlock()
	if response := f.mutate(s, "heartbeat"); response.Code != 200 {
		t.Fatal("the heartbeat lost an unexpired lease")
	}
	m.mu.Lock()
	if retired := f.v.expireLocked(now + 2); len(retired) != 0 {
		t.Error("the sweep used an expiry from before the heartbeat")
	}
	m.mu.Unlock()
	s.mu.Lock()
	s.dto.expiresAt = float64(now - 1)
	s.mu.Unlock()
	result := f.mutate(s, "heartbeat")
	assertRetiredVOD(t, result, vodSessionCase{method: "POST", resource: "heartbeat"})
	m.mu.Lock()
	if len(m.sessions) != 0 || len(m.draining) != 1 {
		t.Error("expiry failed to retire the old owner")
	}
	releases := f.v.expireLocked(now)
	m.mu.Unlock()
	run(releases)
	select {
	case <-s.owner.settled:
	default:
		t.Fatal("retired owner kept its claim")
	}
	if response := f.mutate(s, "heartbeat"); response.Code != 404 {
		t.Fatal("heartbeat resurrected an expired session")
	}
}

type blockedPlaybackWriter struct {
	*httptest.ResponseRecorder
	first, resume chan struct{}
	once          sync.Once
}

func (w *blockedPlaybackWriter) Write(data []byte) (int, error) {
	w.once.Do(func() {
		close(w.first)
		<-w.resume
	})
	return w.ResponseRecorder.Write(data)
}

func TestVODStartDuringStopRetainsTheRemuxOwnerUntilTheBodyCloses(t *testing.T) {
	f := newSessionControl(t)
	session := f.session("remux")
	if response := f.mutate(session, "ownership"); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	w := &blockedPlaybackWriter{ResponseRecorder: httptest.NewRecorder(), first: make(chan struct{}), resume: make(chan struct{})}
	req := httptest.NewRequest("GET", "/api/playback/"+session.id+"/remux.mp4", nil).WithContext(t.Context())
	req.Header.Set("Cookie", "lantern_device="+ownerToken)
	done := make(chan any, 1)
	go func() {
		defer func() { done <- recover() }()
		f.handler.ServeHTTP(w, req)
	}()
	var release sync.Once
	defer release.Do(func() { close(w.resume) })
	select {
	case <-w.first:
	case err := <-done:
		t.Fatalf("remux never opened: %v", err)
	case <-t.Context().Done():
		t.Fatal(t.Context().Err())
	}
	if response := f.mutate(session, "stop"); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	select {
	case <-session.owner.settled:
		t.Fatal("stopping released the owner while the body was open")
	default:
	}
	replacement := f.session("direct")
	if replacement == nil || replacement == session {
		t.Fatal("a draining playback blocked a fresh start")
	}
	release.Do(func() { close(w.resume) })
	if stopped := <-done; stopped != nil && stopped != http.ErrAbortHandler {
		t.Fatalf("remux stopped with %v", stopped)
	}
	<-session.owner.settled
	if loads, _ := f.v.runner.Load(); loads != 0 {
		t.Fatalf("the remux held %d slots after stopping", loads)
	}
	if response := f.mutate(replacement, "stop"); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
}

func TestVODStoppedRemuxFreesItsProcessingSlotWhileItsBodyIsBlocked(t *testing.T) {
	f := newSessionControl(t)
	session := f.session("remux")
	if response := f.mutate(session, "ownership"); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	w := &blockedPlaybackWriter{ResponseRecorder: httptest.NewRecorder(), first: make(chan struct{}), resume: make(chan struct{})}
	req := httptest.NewRequest("GET", "/api/playback/"+session.id+"/remux.mp4", nil).WithContext(t.Context())
	req.Header.Set("Cookie", "lantern_device="+ownerToken)
	done := make(chan any, 1)
	go func() {
		defer func() { done <- recover() }()
		f.handler.ServeHTTP(w, req)
	}()
	var release sync.Once
	defer release.Do(func() { close(w.resume) })
	select {
	case <-w.first:
	case err := <-done:
		t.Fatalf("remux never opened: %v", err)
	case <-t.Context().Done():
		t.Fatal(t.Context().Err())
	}
	if active, _ := f.v.runner.Load(); active != 1 {
		t.Fatalf("the open remux holds %d slots", active)
	}
	if response := f.mutate(session, "stop"); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	observeVODState(t, func() bool {
		active, _ := f.v.runner.Load()
		return active == 0
	})
	select {
	case <-session.owner.settled:
		t.Fatal("the owner settled while the body was still open")
	default:
	}
	release.Do(func() { close(w.resume) })
	if stopped := <-done; stopped != nil && stopped != http.ErrAbortHandler {
		t.Fatalf("remux stopped with %v", stopped)
	}
	<-session.owner.settled
}

func observeVODState(t *testing.T, inState func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !inState() {
		if !time.Now().Before(deadline) {
			t.Fatal("playback never reached the expected state")
		}
		runtime.Gosched()
	}
}

func TestVODPendingStartIsVisibleBeforeTheWriteAndRechecksTheBinding(t *testing.T) {
	f := newSessionControl(t)
	held, change := make(chan struct{}), make(chan struct{})
	writer := make(chan error, 1)
	go func() {
		writer <- f.store.Write(t.Context(), func(tx *store.Tx) error {
			close(held)
			<-change
			_, err := tx.Exec(t.Context(), "UPDATE files SET path=? WHERE id='movie'", f.moviePath+".changed")
			return err
		})
	}()
	var release sync.Once
	defer release.Do(func() { close(change) })
	select {
	case <-held:
	case err := <-writer:
		t.Fatalf("could not hold the writer: %v", err)
	}
	response := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		response <- recorderVOD(f.handler, "POST", "/api/playback", ownerToken, `{"fileId":"movie","mode":"direct"}`)
	}()
	m := f.v.manager
	observeVODState(t, func() bool {
		m.mu.Lock()
		defer m.mu.Unlock()
		for _, targets := range m.pending {
			for _, target := range targets {
				if target.fileID == "movie" && target.titleID == "film" {
					return true
				}
			}
		}
		return false
	})
	release.Do(func() { close(change) })
	if err := <-writer; err != nil {
		t.Fatal(err)
	}
	if result := <-response; result.Code != 409 {
		t.Fatalf("a stale start returned %d", result.Code)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.pending) != 0 || len(m.sessions) != 0 || count(t, f.fixture, "SELECT COUNT(*) FROM media_claims") != 0 {
		t.Fatal("a refused start left pending work, a session or a claim")
	}
}

func TestVODCutoverCancelsAQueuedSegmentBeforeItCanRender(t *testing.T) {
	f := newSessionControl(t)
	s := f.session("auto")
	for range f.v.runner.Limit() {
		slot, err := f.v.runner.Acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer slot.Release()
	}
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- recorderVOD(f.handler, "GET", "/api/playback/"+s.id+"/segment/90/0.ts", ownerToken, "")
	}()
	observeVODState(t, func() bool {
		_, queued := f.v.runner.Load()
		return queued == 1
	})
	f.enableLibraryPolicy("draining")
	if err := f.kernel.BackgroundRead(context.Background(), func(b *api.Background) error {
		return f.v.ownership.observe(b)
	}); err != nil {
		t.Fatal(err)
	}
	if result := <-result; result.Code == 200 {
		t.Fatal("untracked playback completed a queued render during cutover")
	}
	<-s.owner.settled
	f.v.ownership.tasks.Wait()
	if stats := f.v.cache.stats(); stats.Renders != 0 || stats.Work != 0 {
		t.Fatalf("cutover left a render: %+v", stats)
	}
}

func TestVODMetricsUseOnlyTheReviewedEphemeralTable(t *testing.T) {
	f := newSessionControl(t)
	s := f.session("direct")
	writes := map[string]bool{}
	stopWatching := f.store.WatchWrites(func(class store.Durability, table string) {
		if table == "playback_metrics" && class != store.Ephemeral {
			t.Error("playback metrics are durable")
		}
		writes[table] = true
	})
	var body string
	for _, entry := range vodSessionCases {
		if entry.resource == "metrics" {
			body = entry.body
		}
	}
	response := recorderVOD(f.handler, "POST", "/api/playback/"+s.id+"/metrics", ownerToken, body)
	stopWatching()
	if response.Code != 200 || len(writes) != 1 || !writes["playback_metrics"] {
		t.Fatalf("metrics response %d, writes %v", response.Code, writes)
	}
	if response := f.mutate(s, "stop"); response.Code != 200 {
		t.Fatal("could not stop the session")
	}
}

func TestVODCachedSegmentFinishesDuringAnUnrelatedMetricsWrite(t *testing.T) {
	f := newSessionControl(t)
	watching := f.session("auto")
	measured := f.session("direct")
	if response := f.mutate(watching, "ownership"); response.Code != 200 {
		t.Fatalf("ownership returned %d", response.Code)
	}
	path := "/api/playback/" + watching.id + "/segment/90/0.ts"
	warm := recorderVOD(f.handler, "GET", path, ownerToken, "")
	if warm.Code != 200 {
		t.Fatalf("initial segment returned %d: %s", warm.Code, warm.Body.String())
	}
	entered, release := make(chan struct{}), make(chan struct{})
	var gate sync.Once
	stop := f.store.WatchWrites(func(_ store.Durability, table string) {
		if table == "playback_metrics" {
			gate.Do(func() {
				close(entered)
				<-release
			})
		}
	})
	defer stop()
	var metrics vodSessionCase
	for _, entry := range vodSessionCases {
		if entry.resource == "metrics" {
			metrics = entry
			break
		}
	}
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- recorderVOD(f.handler, metrics.method, "/api/playback/"+measured.id+"/metrics", ownerToken, metrics.body)
	}()
	defer func() {
		close(release)
		if response := <-result; response.Code != 200 {
			t.Errorf("metrics returned %d", response.Code)
		}
	}()
	select {
	case <-entered:
	case response := <-result:
		result <- response
		t.Fatalf("metrics returned %d before reaching the timed write", response.Code)
	}
	if !f.v.manager.mu.TryLock() {
		t.Fatal("metrics holds the session registry lock while writing")
	}
	f.v.manager.mu.Unlock()
	cached := recorderVOD(f.handler, "GET", path, ownerToken, "")
	if cached.Code != 200 || !bytes.Equal(warm.Body.Bytes(), cached.Body.Bytes()) {
		t.Fatalf("cached segment returned %d during a write", cached.Code)
	}
	if stats := f.v.cache.stats(); stats.Hits != 1 || stats.Renders != 1 {
		t.Fatalf("cached read rendered again: %+v", stats)
	}
}

func TestVODMasterPlaylistRoundsFrameRateAsJavaScriptDoes(t *testing.T) {
	request := &api.Request{HTTP: httptest.NewRequest("GET", "/api/playback/example/master.m3u8", nil)}
	session := &vodSession{dto: &sessionDTO{frameRate: 2.0625, levels: vod.PlaybackLevels(320, 240, nil)}}
	result, err := masterPlaylist(request, session)
	if err != nil || !bytes.Contains(result.Payload, []byte("FRAME-RATE=2.063,")) {
		t.Fatal("master playlist used a different decimal tie rule")
	}
}

func TestVODStartRefusesNullPreferencesLikeNode(t *testing.T) {
	f := newSessionControl(t)
	storetest.Exec(t, f.raw, "UPDATE profiles SET preferences='null' WHERE id='owner'")
	response := recorderVOD(f.handler, "POST", "/api/playback", ownerToken, `{"fileId":"movie","mode":"direct"}`)
	if response.Code != 500 || count(t, f.fixture, "SELECT COUNT(*) FROM media_claims") != 0 {
		t.Fatal("a null preference document was treated as an eligible start")
	}
}
