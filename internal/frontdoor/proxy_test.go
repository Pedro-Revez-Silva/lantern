package frontdoor

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func mediaFile() []byte {
	return bytes.Repeat([]byte("0123456789abcdef"), 1<<16)
}

func mediaUpstream(content []byte) http.Handler {
	modified := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"media-v1"`)
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Cache-Control", "private, no-store")
		http.ServeContent(w, r, "title.mp4", modified, bytes.NewReader(content))
	})
}

func TestRangeAndHeadPassThroughUnchanged(t *testing.T) {
	content := mediaFile()
	front, back := frontFor(t, mediaUpstream(content))
	for _, check := range []struct {
		method string
		header map[string]string
	}{
		{http.MethodGet, nil},
		{http.MethodGet, map[string]string{"Range": "bytes=1000-1999"}},
		{http.MethodGet, map[string]string{"Range": "bytes=-5"}},
		{http.MethodGet, map[string]string{"Range": fmt.Sprintf("bytes=%d-", len(content)+10)}},
		{http.MethodGet, map[string]string{"If-None-Match": `"media-v1"`}},
		{http.MethodHead, nil},
		{http.MethodHead, map[string]string{"Range": "bytes=0-99"}},
	} {
		direct := mustRequest(t, check.method, back.URL+"/api/stream/title", nil)
		proxied := mustRequest(t, check.method, front.URL+"/api/stream/title", nil)
		for name, value := range check.header {
			direct.Header.Set(name, value)
			proxied.Header.Set(name, value)
		}
		want, wantBody := send(t, direct)
		got, gotBody := send(t, proxied)
		label := check.method + " " + fmt.Sprint(check.header)
		if got.StatusCode != want.StatusCode {
			t.Fatalf("%s: status %d, want %d", label, got.StatusCode, want.StatusCode)
		}
		for _, name := range []string{"Content-Range", "Accept-Ranges", "Content-Length", "ETag", "Content-Type", "Cache-Control", "Last-Modified"} {
			if got.Header.Get(name) != want.Header.Get(name) {
				t.Fatalf("%s: %s %q, want %q", label, name, got.Header.Get(name), want.Header.Get(name))
			}
		}
		if !bytes.Equal(gotBody, wantBody) {
			t.Fatalf("%s: body of %d bytes, want %d bytes", label, len(gotBody), len(wantBody))
		}
	}
}

func TestHostPathAndQueryReachTheUpstreamVerbatim(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream)
	request := mustRequest(t, http.MethodGet, front.URL+"/Items/a%2Fb/Images/Primary?tag=x;y&api_key=k%20v", nil)
	request.Host = "Lantern.Example.org:8443"
	response, err := (&http.Transport{DisableCompression: true}).RoundTrip(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	seen := upstream.last(t)
	if seen.host != "Lantern.Example.org:8443" {
		t.Fatalf("upstream host %q", seen.host)
	}
	if seen.uri != "/Items/a%2Fb/Images/Primary?tag=x;y&api_key=k%20v" {
		t.Fatalf("upstream request URI %q", seen.uri)
	}
	if values := seen.header.Values("Accept-Encoding"); len(values) > 0 {
		t.Fatalf("the proxy asked the upstream for an encoding the client did not accept: %q", values)
	}
}

func TestResponsesAreFlushedAsTheyArrive(t *testing.T) {
	release := make(chan struct{})
	front, _ := frontFor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp2t")
		w.Header().Set("Content-Length", "10")
		_, _ = w.Write([]byte("first"))
		w.(http.Flusher).Flush()
		<-release
		_, _ = w.Write([]byte("-last"))
	}))
	defer close(release)
	response, err := http.Get(front.URL + "/api/playback/s/segment-1.ts")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.ContentLength != 10 {
		t.Fatalf("content length %d, want 10", response.ContentLength)
	}
	first := make([]byte, 5)
	done := make(chan error, 1)
	go func() {
		_, err := io.ReadFull(response.Body, first)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil || string(first) != "first" {
			t.Fatalf("first chunk %q, %v", first, err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the first chunk was held back until the upstream finished")
	}
}

func TestRequestBodiesStreamToTheUpstream(t *testing.T) {
	received := make(chan string, 1)
	front, _ := frontFor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		chunk := make([]byte, 5)
		_, _ = io.ReadFull(r.Body, chunk)
		received <- string(chunk)
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusNoContent)
	}))
	reader, writer := io.Pipe()
	request := mustRequest(t, http.MethodPost, front.URL+"/api/progress", reader)
	result := make(chan error, 1)
	go func() {
		response, err := http.DefaultClient.Do(request)
		if err == nil {
			response.Body.Close()
		}
		result <- err
	}()
	_, _ = writer.Write([]byte("hello"))
	select {
	case got := <-received:
		if got != "hello" {
			t.Fatalf("upstream read %q", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the upstream saw nothing before the client finished the body")
	}
	writer.Close()
	if err := <-result; err != nil {
		t.Fatal(err)
	}
}

func TestClientDisconnectCancelsTheUpstreamRequest(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	front, _ := frontFor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("moov"))
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
		close(cancelled)
	}))
	ctx, cancel := context.WithCancel(context.Background())
	request := mustRequest(t, http.MethodGet, front.URL+"/api/playback/s/remux.mp4", nil).WithContext(ctx)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	<-started
	cancel()
	response.Body.Close()
	select {
	case <-cancelled:
	case <-time.After(3 * time.Second):
		t.Fatal("the upstream request was not cancelled after the client went away")
	}
}

func TestHopByHopHeadersAreStrippedBothWays(t *testing.T) {
	upstream := &recordingUpstream{respond: func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Connection", "X-Upstream-Hop")
		w.Header().Set("X-Upstream-Hop", "secret")
		w.Header().Set("Keep-Alive", "timeout=5")
		w.Header().Set("Proxy-Authenticate", "Basic")
		w.Header().Set("X-End-To-End", "kept")
		w.WriteHeader(http.StatusOK)
	}}
	front, _ := frontFor(t, upstream)
	request := mustRequest(t, http.MethodGet, front.URL+"/api/bootstrap", nil)
	request.Header.Set("Connection", "X-Client-Hop")
	request.Header.Set("X-Client-Hop", "secret")
	request.Header.Set("Keep-Alive", "timeout=99")
	request.Header.Set("Proxy-Authorization", "Basic c2VjcmV0")
	request.Header.Set("Te", "gzip")
	request.Header.Set("X-Lantern-Request", "1")
	response, _ := send(t, request)
	seen := upstream.last(t)
	for _, name := range []string{"X-Client-Hop", "Keep-Alive", "Proxy-Authorization", "Te", "Upgrade"} {
		if values := seen.header.Values(name); len(values) > 0 {
			t.Fatalf("upstream received hop-by-hop %s: %q", name, values)
		}
	}
	if seen.header.Get("X-Lantern-Request") != "1" {
		t.Fatal("an end-to-end request header was dropped")
	}
	for _, name := range []string{"X-Upstream-Hop", "Keep-Alive", "Proxy-Authenticate"} {
		if values := response.Header.Values(name); len(values) > 0 {
			t.Fatalf("client received hop-by-hop %s: %q", name, values)
		}
	}
	if response.Header.Get("X-End-To-End") != "kept" {
		t.Fatal("an end-to-end response header was dropped")
	}
}

func TestUpgradeRequestsAreDeclinedAndServedAsPlainRequests(t *testing.T) {
	upstream := &recordingUpstream{respond: func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"Unknown endpoint."}`))
	}}
	front, _ := frontFor(t, upstream)
	request := mustRequest(t, http.MethodGet, front.URL+"/socket?api_key=x", nil)
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", "websocket")
	request.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
	request.Header.Set("Sec-WebSocket-Version", "13")
	response, body := send(t, request)
	if response.StatusCode != http.StatusNotFound || string(body) != `{"error":"Unknown endpoint."}` {
		t.Fatalf("got %d %s", response.StatusCode, body)
	}
	seen := upstream.last(t)
	if seen.header.Get("Upgrade") != "" || seen.header.Get("Connection") != "" {
		t.Fatalf("upstream saw an upgrade: Upgrade=%q Connection=%q", seen.header.Get("Upgrade"), seen.header.Get("Connection"))
	}
}

func TestUpstreamDownGivesJSONBadGateway(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	listener.Close()
	cfg := testConfig(t, "http://"+address)
	front := httptest.NewServer(New(Options{Config: cfg, Logger: quietLogger()}))
	defer front.Close()
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		response, body := send(t, mustRequest(t, method, front.URL+"/api/bootstrap", strings.NewReader("")))
		expectErrorBody(t, response, body, http.StatusBadGateway, "Lantern is not available right now. Try again in a moment.")
	}
}

func TestSlowUpstreamHeadersGiveJSONGatewayTimeout(t *testing.T) {
	release := make(chan struct{})
	back := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
	}))
	defer back.Close()
	defer close(release)
	timeouts := DefaultUpstreamTimeouts()
	timeouts.ResponseHeader = 100 * time.Millisecond
	front := httptest.NewServer(New(Options{Config: testConfig(t, back.URL), Logger: quietLogger(), Timeouts: timeouts}))
	defer front.Close()
	response, body := send(t, mustRequest(t, http.MethodGet, front.URL+"/api/library/scan", nil))
	expectErrorBody(t, response, body, http.StatusGatewayTimeout, "Lantern took too long to answer. Try again in a moment.")
}

type closingUpstream struct {
	listener    net.Listener
	connections atomic.Int32
}

func startClosingUpstream(t *testing.T) *closingUpstream {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	upstream := &closingUpstream{listener: listener}
	go upstream.accept()
	t.Cleanup(func() { listener.Close() })
	return upstream
}

func (u *closingUpstream) accept() {
	for {
		connection, err := u.listener.Accept()
		if err != nil {
			return
		}
		go u.serve(connection, u.connections.Add(1))
	}
}

func (u *closingUpstream) serve(connection net.Conn, number int32) {
	defer connection.Close()
	reader := bufio.NewReader(connection)
	for served := 0; ; served++ {
		request, err := http.ReadRequest(reader)
		if err != nil {
			return
		}
		_, _ = io.Copy(io.Discard, request.Body)
		if number == 1 && served == 1 {
			return
		}
		body := fmt.Sprintf("connection %d", number)
		fmt.Fprintf(connection, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\nKeep-Alive: timeout=5\r\n\r\n%s", len(body), body)
	}
}

func TestReusedConnectionClosedByUpstreamIsRetriedOnlyWhenSafe(t *testing.T) {
	cases := []struct {
		name       string
		method     string
		body       string
		header     map[string]string
		wantStatus int
		wantBody   string
	}{
		{"idempotent without body is retried", http.MethodGet, "", nil, http.StatusOK, "connection 2"},
		{"write with a body already sent is not retried", http.MethodPost, `{"username":"owner"}`, nil, http.StatusBadGateway, ""},
		{"bodyless write claiming an idempotency key is not retried", http.MethodPost, "", map[string]string{"Idempotency-Key": "k1"}, http.StatusBadGateway, ""},
		{"bodyless write claiming an X-Idempotency-Key is not retried", http.MethodPost, "", map[string]string{"X-Idempotency-Key": "k1"}, http.StatusBadGateway, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			upstream := startClosingUpstream(t)
			front := httptest.NewServer(New(Options{Config: testConfig(t, "http://"+upstream.listener.Addr().String()), Logger: quietLogger()}))
			defer front.Close()
			first, body := send(t, mustRequest(t, http.MethodGet, front.URL+"/api/health", nil))
			if first.StatusCode != http.StatusOK || string(body) != "connection 1" {
				t.Fatalf("first request: %d %q", first.StatusCode, body)
			}
			request := mustRequest(t, c.method, front.URL+"/api/auth/login", strings.NewReader(c.body))
			for name, value := range c.header {
				request.Header.Set(name, value)
			}
			response, body := send(t, request)
			if response.StatusCode != c.wantStatus {
				t.Fatalf("status %d, want %d (%s)", response.StatusCode, c.wantStatus, body)
			}
			if c.wantBody != "" && string(body) != c.wantBody {
				t.Fatalf("body %q, want %q", body, c.wantBody)
			}
			if c.wantBody == "" && upstream.connections.Load() != 1 {
				t.Fatalf("the upstream saw %d connections; a write must not be resent", upstream.connections.Load())
			}
		})
	}
}

type claimByPath map[string]http.Handler

func (c claimByPath) Claim(r *http.Request) (http.Handler, bool) {
	handler, ok := c[r.Method+" "+r.URL.EscapedPath()]
	return handler, ok
}

func TestNativeRoutesAreServedAheadOfTheProxy(t *testing.T) {
	upstream := &recordingUpstream{}
	back := httptest.NewServer(upstream)
	defer back.Close()
	native := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"served": "natively", "origin": ExternalOrigin(r).String()})
	})
	claims := claimByPath{"GET /api/ported": native, "POST /api/ported": native}
	cfg := testConfig(t, back.URL)
	publicHTTPS(&cfg)
	front := httptest.NewServer(New(Options{Config: cfg, Logger: quietLogger(), Native: claims}))
	defer front.Close()
	response, body := send(t, mustRequest(t, http.MethodGet, front.URL+"/api/ported", nil))
	if response.StatusCode != http.StatusOK || string(body) != `{"origin":"http://`+strings.TrimPrefix(front.URL, "http://")+`","served":"natively"}` {
		t.Fatalf("%d %s", response.StatusCode, body)
	}
	public := mustRequest(t, http.MethodPost, front.URL+"/api/ported", nil)
	public.Host = "lantern.example.org"
	public.Header.Set("X-Forwarded-Proto", "https")
	response, body = send(t, public)
	if response.StatusCode != http.StatusOK || string(body) != `{"origin":"https://lantern.example.org","served":"natively"}` {
		t.Fatalf("behind the TLS proxy: %d %s", response.StatusCode, body)
	}
	if upstream.count() != 0 {
		t.Fatal("a native route reached the upstream")
	}
	for _, unclaimed := range []struct{ method, path string }{
		{http.MethodGet, "/api/ported/item"},
		{http.MethodHead, "/api/ported"},
		{http.MethodGet, "/api/portedness"},
	} {
		before := upstream.count()
		send(t, mustRequest(t, unclaimed.method, front.URL+unclaimed.path, nil))
		if upstream.count() != before+1 {
			t.Fatalf("%s %s was not proxied", unclaimed.method, unclaimed.path)
		}
	}
}

func TestAppleNamespaceWithoutNativeNeverReachesTheUpstream(t *testing.T) {
	upstream := &recordingUpstream{respond: func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}}
	front, _ := frontFor(t, upstream)
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodOptions} {
		for _, path := range []string{
			"/api/apple-app",
			"/api/apple-app/release",
			"/api/apple-app/manifest/S3CR3TSENTINEL0123456789abcdefghijklmnopq.plist",
			"/api/x/../apple-app/altstore/S3CR3TSENTINEL0123456789abcdefghijklmnopq.json",
		} {
			response, body := send(t, mustRequest(t, method, front.URL+path, nil))
			if response.StatusCode != http.StatusNotFound || response.Header.Get("Cache-Control") != "no-store" ||
				response.Header.Get("Referrer-Policy") != "no-referrer" || response.Header.Get("Location") != "" {
				t.Fatalf("%s %s: %d %v", method, path, response.StatusCode, response.Header)
			}
			if method == http.MethodHead && len(body) != 0 {
				t.Fatalf("HEAD %s returned a body", path)
			}
			if strings.Contains(string(body), "S3CR3TSENTINEL") {
				t.Fatalf("%s %s leaked a marker: %s", method, path, body)
			}
		}
	}
	if upstream.count() != 0 {
		t.Fatalf("the upstream received %d Apple requests", upstream.count())
	}
}

func TestNativeRoutesAreNotClaimedForAnInvalidHost(t *testing.T) {
	upstream := &recordingUpstream{}
	back := httptest.NewServer(upstream)
	defer back.Close()
	native := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("a request with an invalid Host was served natively")
	})
	front := httptest.NewServer(New(Options{Config: testConfig(t, back.URL), Logger: quietLogger(), Native: claimByPath{"GET /api/ported": native}}))
	defer front.Close()
	request := mustRequest(t, http.MethodGet, front.URL+"/api/ported", nil)
	request.Host = "lantern.example.org:99999"
	send(t, request)
	if upstream.count() != 1 {
		t.Fatal("the request did not reach Node")
	}
}

func TestReservedNotFoundDeclaresALengthOnlyWhenItSendsTheBody(t *testing.T) {
	const payload = `{"error":"Not found."}`
	for method, want := range map[string][2]string{
		http.MethodGet:  {"22", payload},
		http.MethodPost: {"22", payload},
		http.MethodHead: {"", ""},
	} {
		recorder := httptest.NewRecorder()
		reservedNotFound(recorder, httptest.NewRequest(method, "http://lantern.test/api/apple-app/release", nil))
		if recorder.Code != http.StatusNotFound || recorder.Header().Get("Content-Length") != want[0] || recorder.Body.String() != want[1] {
			t.Errorf("%s: %d %v %q", method, recorder.Code, recorder.Header(), recorder.Body)
		}
	}
}

type appleUpstreamTimeout struct{}

func (appleUpstreamTimeout) Error() string   { return "dial S3CR3TSENTINEL timed out" }
func (appleUpstreamTimeout) Timeout() bool   { return true }
func (appleUpstreamTimeout) Temporary() bool { return true }

func TestAppleUpstreamFailuresAreLoggedWithoutTheErrorText(t *testing.T) {
	for name, test := range map[string]struct {
		err    error
		status int
		other  string
	}{
		"timeout":     {appleUpstreamTimeout{}, http.StatusGatewayTimeout, "upstream timed out"},
		"unavailable": {errors.New("dial S3CR3TSENTINEL refused"), http.StatusBadGateway, "upstream unavailable"},
	} {
		t.Run(name, func(t *testing.T) {
			var logs bytes.Buffer
			fail := upstreamFailure(slog.New(slog.NewTextHandler(&logs, nil)))
			recorder := httptest.NewRecorder()
			fail(recorder, httptest.NewRequest(http.MethodGet, "http://lantern.test/api/apple-app/manifest/token.plist", nil), test.err)
			if recorder.Code != test.status || !strings.Contains(logs.String(), "Lantern Apple app upstream request failed") ||
				strings.Contains(logs.String(), "S3CR3TSENTINEL") || strings.Contains(logs.String(), test.other) {
				t.Fatalf("Apple path: %d %s", recorder.Code, logs.String())
			}
			logs.Reset()
			recorder = httptest.NewRecorder()
			fail(recorder, httptest.NewRequest(http.MethodGet, "http://lantern.test/api/library/status", nil), test.err)
			if recorder.Code != test.status || !strings.Contains(logs.String(), test.other) ||
				strings.Contains(logs.String(), "Lantern Apple app upstream request failed") {
				t.Fatalf("other path: %d %s", recorder.Code, logs.String())
			}
		})
	}
}
