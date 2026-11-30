package frontdoor

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"lantern/internal/config"
)

func rawExchange(t *testing.T, address, request string) (*http.Response, []byte) {
	t.Helper()
	connection, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := io.WriteString(connection, request); err != nil {
		t.Fatal(err)
	}
	response, err := http.ReadResponse(bufio.NewReader(connection), nil)
	if err != nil {
		t.Fatalf("no response: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	return response, body
}

func TestLiteralBackslashIsRejectedBeforeRouting(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream)
	for _, path := range []string{`/api\bootstrap`, `/api/unused\../bootstrap`} {
		response, _ := rawExchange(t, hostOf(front), "GET "+path+" HTTP/1.1\r\nHost: lantern.test\r\nConnection: close\r\n\r\n")
		if response.StatusCode != http.StatusBadRequest || upstream.count() != 0 {
			t.Fatalf("%s: status %d, upstream requests %d", path, response.StatusCode, upstream.count())
		}
	}
	for _, path := range []string{`/api%5Cbootstrap`, `/api/bootstrap?q=\`} {
		response, _ := rawExchange(t, hostOf(front), "GET "+path+" HTTP/1.1\r\nHost: lantern.test\r\nConnection: close\r\n\r\n")
		if response.StatusCode != http.StatusOK || upstream.last(t).uri != path {
			t.Fatalf("%s: status %d, request target changed", path, response.StatusCode)
		}
	}
}

func TestInvalidPathEscapesAreRejectedBeforeRouting(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream)
	for _, path := range []string{"/api/%", "/api/%2", "/api/%zz"} {
		response, body := rawExchange(t, hostOf(front), "GET "+path+" HTTP/1.1\r\nHost: lantern.test\r\n\r\n")
		if response.StatusCode != http.StatusBadRequest || !response.Close || string(body) != "400 Bad Request" {
			t.Errorf("%s: status %d, close %t, body %q", path, response.StatusCode, response.Close, body)
		}
	}
	if upstream.count() != 0 {
		t.Fatalf("upstream requests %d", upstream.count())
	}
}

func TestAsteriskOptionsIsRejectedByTheFrontDoor(t *testing.T) {
	upstream := &recordingUpstream{}
	back := httptest.NewServer(upstream)
	t.Cleanup(back.Close)
	logger := quietLogger()
	handler := New(Options{Config: testConfig(t, back.URL), Logger: logger})
	front := httptest.NewUnstartedServer(handler)
	front.Config = NewServer(handler, logger)
	front.Start()
	t.Cleanup(front.Close)
	response, _ := rawExchange(t, hostOf(front), "OPTIONS * HTTP/1.1\r\nHost: lantern.test\r\nConnection: close\r\n\r\n")
	if response.StatusCode != http.StatusBadRequest || upstream.count() != 0 {
		t.Fatalf("status %d, upstream requests %d", response.StatusCode, upstream.count())
	}
}

func hostOf(server *httptest.Server) string {
	return strings.TrimPrefix(server.URL, "http://")
}

func TestEarlyUpstreamAnswerRacingTheBodyLimitIsSafe(t *testing.T) {
	received := make(chan int64, 1)
	front, _ := frontFor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"error":"This request must originate from Lantern."}`)
		w.(http.Flusher).Flush()
		n, _ := io.Copy(io.Discard, r.Body)
		received <- n
	}))
	for range 40 {
		request := mustRequest(t, http.MethodPost, front.URL+"/api/auth/login", &endlessBody{remaining: 8 * testLimit})
		request.ContentLength = -1
		response, err := http.DefaultTransport.RoundTrip(request)
		if err == nil {
			_, _ = io.Copy(io.Discard, response.Body)
			response.Body.Close()
			if response.StatusCode != http.StatusForbidden && response.StatusCode != http.StatusRequestEntityTooLarge {
				t.Fatalf("status %d", response.StatusCode)
			}
		}
		select {
		case n := <-received:
			if n > testLimit {
				t.Fatalf("the upstream received %d bytes; the limit is %d", n, testLimit)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the upstream request never ended")
		}
	}
}

func TestA413ReachesAClientThatSendsItsWholeBodyBeforeReading(t *testing.T) {
	front, _ := frontFor(t, &recordingUpstream{})
	for _, framing := range []string{"declared", "chunked"} {
		connection, err := net.Dial("tcp", hostOf(front))
		if err != nil {
			t.Fatal(err)
		}
		_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
		body := bytes.Repeat([]byte("a"), 3*testLimit)
		var request bytes.Buffer
		if framing == "declared" {
			fmt.Fprintf(&request, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
		} else {
			fmt.Fprintf(&request, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n0\r\n\r\n", len(body), body)
		}
		if _, err := connection.Write(request.Bytes()); err != nil {
			t.Fatalf("%s: the upload was refused mid-write: %v", framing, err)
		}
		response, err := http.ReadResponse(bufio.NewReader(connection), nil)
		if err != nil {
			t.Fatalf("%s: no well-formed 413: %v", framing, err)
		}
		reply, _ := io.ReadAll(response.Body)
		expectErrorBody(t, response, reply, http.StatusRequestEntityTooLarge, "Request too large.")
		connection.Close()
	}
}

func TestBodyLimitsFollowTheRouteNodeWillChoose(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream, func(c *config.Config) { c.MaxBodyBytes = 1 << 20 })
	upload := int64(3 << 20)
	for _, check := range []struct {
		method, path string
		status       int
	}{
		{"POST", "/api/history-import/previews", 100},
		{"POST", "/api/history-import/./previews", 100},
		{"POST", "/api/history-import/x/../previews/", 100},
		{"POST", "/api/history-import/%2e/previews", 100},
		{"POST", `/api\history-import\previews`, 400},
		{"POST", "/api/history-import/previews/../../auth/login", 413},
		{"POST", "/api/history-import/previews/abc/commit", 413},
		{"PUT", "/api/history-import/previews", 413},
		{"POST", "/api/history-import/previews%2F", 413},
	} {
		response, _ := rawExchange(t, hostOf(front), fmt.Sprintf("%s %s HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: %d\r\nExpect: 100-continue\r\n\r\n", check.method, check.path, upload))
		if response.StatusCode != check.status {
			t.Fatalf("%s %s: status %d, want %d", check.method, check.path, response.StatusCode, check.status)
		}
	}
}

func TestExpectContinueIsHonouredAndNotForwarded(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream)
	connection, err := net.Dial("tcp", hostOf(front))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
	reader := bufio.NewReader(connection)
	fmt.Fprint(connection, "POST /api/progress HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\n")
	interim, err := reader.ReadString('\n')
	if err != nil || !strings.HasPrefix(interim, "HTTP/1.1 100") {
		t.Fatalf("interim %q, %v", interim, err)
	}
	_, _ = reader.ReadString('\n')
	fmt.Fprint(connection, "hello")
	response, err := http.ReadResponse(reader, nil)
	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("final %v, %v", response, err)
	}
	seen := upstream.last(t)
	if string(seen.body) != "hello" || seen.header.Get("Expect") != "" {
		t.Fatalf("upstream body %q, Expect %q", seen.body, seen.header.Get("Expect"))
	}
	refused, _ := rawExchange(t, hostOf(front), fmt.Sprintf("POST /api/progress HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: %d\r\nExpect: 100-continue\r\n\r\n", 2*testLimit))
	if refused.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized Expect upload: %d", refused.StatusCode)
	}
}

func TestConflictingFramingNeverReachesTheUpstream(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream)
	for _, request := range []string{
		"POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhello!",
		"POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n",
		"POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n\r\n0\r\n\r\n",
		"POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nHost: evil.example\r\nContent-Length: 0\r\n\r\n",
	} {
		response, _ := rawExchange(t, hostOf(front), request)
		if response.StatusCode < 400 {
			t.Fatalf("%q: status %d", request, response.StatusCode)
		}
	}
	both, _ := rawExchange(t, hostOf(front), "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 100\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n")
	if both.StatusCode == http.StatusOK {
		seen := upstream.last(t)
		if string(seen.body) != "hello" || seen.header.Get("Content-Length") != "" {
			t.Fatalf("chunked framing with a stray Content-Length reached the upstream as %q with Content-Length %q", seen.body, seen.header.Get("Content-Length"))
		}
	}
	if upstream.count() > 1 {
		t.Fatalf("%d malformed requests reached the upstream", upstream.count())
	}
}

func TestRequestTrailersReachTheUpstreamWithTheirValues(t *testing.T) {
	trailers := make(chan http.Header, 1)
	front, _ := frontFor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		trailers <- r.Trailer.Clone()
	}))
	rawExchange(t, hostOf(front), "POST /api/upload HTTP/1.1\r\nHost: lantern.test\r\nTE: trailers\r\nTrailer: X-Checksum\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\nX-Checksum: abc123\r\n\r\n")
	if got := (<-trailers).Get("X-Checksum"); got != "abc123" {
		t.Fatalf("trailer value %q", got)
	}
}

func TestUpstreamTruncationMidBodyIsNotPresentedAsComplete(t *testing.T) {
	back := startRawUpstream(t, "HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 100\r\n\r\nonly-twenty-bytes!!!")
	front := httptest.NewServer(New(Options{Config: testConfig(t, "http://"+back), Logger: quietLogger()}))
	defer front.Close()
	response, err := http.Get(front.URL + "/api/stream/file")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err == nil {
		t.Fatalf("a truncated upstream body arrived as complete (%d bytes)", len(body))
	}
}

func startRawUpstream(t *testing.T, reply string) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				defer connection.Close()
				request, err := http.ReadRequest(bufio.NewReader(connection))
				if err != nil {
					return
				}
				_, _ = io.Copy(io.Discard, request.Body)
				_, _ = io.WriteString(connection, reply)
			}()
		}
	}()
	return listener.Addr().String()
}

func TestAbsoluteFormTargetsUseTheirAuthorityConsistently(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream, publicHTTPS)
	response, _ := rawExchange(t, hostOf(front), "POST http://lantern.example.org/api/profiles/clear HTTP/1.1\r\nHost: other.example\r\nX-Forwarded-Proto: https\r\nX-Lantern-Request: 1\r\nOrigin: https://lantern.example.org\r\nContent-Length: 2\r\n\r\n{}")
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status %d", response.StatusCode)
	}
	seen := upstream.last(t)
	if seen.host != "lantern.example.org" || seen.uri != "/api/profiles/clear" || seen.header.Get("Origin") != "" {
		t.Fatalf("upstream saw Host %q, target %q, Origin %q", seen.host, seen.uri, seen.header.Get("Origin"))
	}
	hostile, _ := rawExchange(t, hostOf(front), "POST http://lantern.example.org/api/profiles/clear HTTP/1.1\r\nHost: other.example\r\nX-Forwarded-Proto: https\r\nX-Lantern-Request: 1\r\nOrigin: http://lantern.example.org\r\nContent-Length: 2\r\n\r\n{}")
	if hostile.StatusCode != http.StatusForbidden {
		t.Fatalf("the internal origin through an absolute-form target: %d", hostile.StatusCode)
	}
}

func TestHTTP10WithoutHostIsNeverTreatedAsPublic(t *testing.T) {
	upstream := &recordingUpstream{}
	front, back := frontFor(t, upstream, publicHTTPS)
	response, _ := rawExchange(t, hostOf(front), "POST /api/profiles/clear HTTP/1.0\r\nX-Forwarded-Proto: https\r\nOrigin: https://lantern.example.org\r\nX-Lantern-Request: 1\r\nContent-Length: 2\r\n\r\n{}")
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status %d", response.StatusCode)
	}
	seen := upstream.last(t)
	if seen.host != hostOf(back) || seen.header.Get("Origin") != "https://lantern.example.org" {
		t.Fatalf("upstream saw Host %q and Origin %q", seen.host, seen.header.Get("Origin"))
	}
}
