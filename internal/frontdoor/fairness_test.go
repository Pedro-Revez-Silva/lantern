package frontdoor

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"lantern/internal/config"
	"lantern/internal/origin"
)

type gate struct {
	once    sync.Once
	open    chan struct{}
	arrived chan string
}

func newGate() *gate {
	return &gate{open: make(chan struct{}), arrived: make(chan string, 64)}
}

func (g *gate) release() {
	g.once.Do(func() { close(g.open) })
}

func (g *gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/health" {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"ok":true}`)
		return
	}
	g.arrived <- r.URL.Path
	if strings.HasPrefix(r.URL.Path, "/slow") {
		<-g.open
	}
	fmt.Fprint(w, "served")
}

func arrive(t *testing.T, upstream *gate) {
	t.Helper()
	select {
	case <-upstream.arrived:
	case <-time.After(5 * time.Second):
		t.Fatal("the request never reached the upstream")
	}
}

func background(target, forwardedFor string) {
	request, _ := http.NewRequest(http.MethodGet, target, nil)
	if forwardedFor != "" {
		request.Header.Set("X-Forwarded-For", forwardedFor)
	}
	if response, err := http.DefaultTransport.RoundTrip(request); err == nil {
		_, _ = io.Copy(io.Discard, response.Body)
		response.Body.Close()
	}
}

func fromClient(t *testing.T, front *httptest.Server, path, forwardedFor string) (*http.Response, string) {
	t.Helper()
	request := mustRequest(t, http.MethodGet, front.URL+path, nil)
	if forwardedFor != "" {
		request.Header.Set("X-Forwarded-For", forwardedFor)
	}
	response, body := send(t, request)
	return response, string(body)
}

func TestOneClientCannotTakeEveryRequestSlot(t *testing.T) {
	upstream := newGate()
	front, _ := frontFor(t, upstream, publicHTTPS, func(c *config.Config) { c.MaxRequestsPerClient = 3 })
	t.Cleanup(upstream.release)
	held := make(chan struct{}, 16)
	hold := func(path, forwardedFor string) {
		go func() {
			request, _ := http.NewRequest(http.MethodGet, front.URL+path, nil)
			request.Header.Set("X-Forwarded-For", forwardedFor)
			if response, err := http.DefaultTransport.RoundTrip(request); err == nil {
				_, _ = io.Copy(io.Discard, response.Body)
				response.Body.Close()
			}
			held <- struct{}{}
		}()
		arrive(t, upstream)
	}
	for range 3 {
		hold("/slow/stream", "198.51.100.7")
	}
	for _, client := range []string{"198.51.100.7", "203.0.113.1, 198.51.100.7", "198.51.100.7, 198.51.100.7"} {
		response, body := fromClient(t, front, "/api/bootstrap", client)
		if response.StatusCode != http.StatusTooManyRequests || response.Header.Get("Retry-After") != "1" || body != `{"error":"Too many requests at once from your address. Try again in a moment."}` {
			t.Fatalf("client %q over its allowance: %d %q %s", client, response.StatusCode, response.Header.Get("Retry-After"), body)
		}
	}
	if response, body := fromClient(t, front, "/api/bootstrap", "198.51.100.7, 198.51.100.8"); response.StatusCode != http.StatusOK || body != "served" {
		t.Fatalf("a second client was not served: %d %s", response.StatusCode, body)
	}
	arrive(t, upstream)
	if response, body := fromClient(t, front, HealthPath, "198.51.100.7"); response.StatusCode != http.StatusOK || !strings.HasPrefix(body, `{"ok":true`) {
		t.Fatalf("health while one client is at its allowance: %d %s", response.StatusCode, body)
	}
	for range 3 {
		hold("/slow/stream", "2001:db8::1")
	}
	if response, _ := fromClient(t, front, "/api/bootstrap", "2001:db8::ffff"); response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("another address in the same IPv6 /64: %d", response.StatusCode)
	}
	if response, _ := fromClient(t, front, "/api/bootstrap", "2001:db8:0:1::1"); response.StatusCode != http.StatusOK {
		t.Fatalf("an address in another IPv6 /64: %d", response.StatusCode)
	}
	arrive(t, upstream)
	upstream.release()
	for range 6 {
		select {
		case <-held:
		case <-time.After(5 * time.Second):
			t.Fatal("a held request never finished")
		}
	}
	if response, _ := fromClient(t, front, "/api/bootstrap", "198.51.100.7"); response.StatusCode != http.StatusOK {
		t.Fatalf("the allowance was not given back: %d", response.StatusCode)
	}
}

func TestAnUntrustedPeerIsKeyedOnItsSocketAddress(t *testing.T) {
	upstream := newGate()
	front, _ := frontFor(t, upstream, func(c *config.Config) { c.MaxRequestsPerClient = 2 })
	t.Cleanup(upstream.release)
	for i := range 2 {
		go background(front.URL+"/slow/stream", fmt.Sprintf("198.51.100.%d", i+1))
		arrive(t, upstream)
	}
	defer upstream.release()
	if response, _ := fromClient(t, front, "/api/bootstrap", "198.51.100.99"); response.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("a forged X-Forwarded-For escaped the allowance: %d", response.StatusCode)
	}
}

func TestTheAllowanceIsCheckedBeforeTheBodyIsRead(t *testing.T) {
	upstream := newGate()
	front, _ := frontFor(t, upstream, func(c *config.Config) { c.MaxRequestsPerClient = 1 })
	t.Cleanup(upstream.release)
	go background(front.URL+"/slow/stream", "")
	arrive(t, upstream)
	defer upstream.release()
	connection, err := net.Dial("tcp", hostOf(front))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(5 * time.Second))
	fmt.Fprint(connection, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 1000\r\n\r\n")
	response, err := http.ReadResponse(bufio.NewReader(connection), nil)
	if err != nil || response.StatusCode != http.StatusTooManyRequests || !response.Close {
		t.Fatalf("%v %v", response, err)
	}
	select {
	case path := <-upstream.arrived:
		t.Fatalf("the refused request reached the upstream: %s", path)
	default:
	}
}

func TestSingleSignOnStartFailsClosedWithoutAVerifiedCallback(t *testing.T) {
	for _, path := range []string{"/api/auth/oidc/start", "/api/./auth/oidc/start/", "/x/../api/auth/oidc/start"} {
		upstream := &recordingUpstream{}
		recorder := throughFrontDoor(t, upstream, publicHTTPS, publicCall("POST", path, map[string][]string{"Origin": {publicOrigin}}))
		if recorder.Code != http.StatusServiceUnavailable || upstream.count() != 0 || recorder.Body.String() != `{"error":"Single sign-on cannot start on this address: lanternd was not given LANTERN_OIDC_REDIRECT_URI."}` {
			t.Fatalf("%s: %d %s with %d upstream requests", path, recorder.Code, recorder.Body, upstream.count())
		}
	}
	tailnet := &recordingUpstream{}
	throughFrontDoor(t, tailnet, publicHTTPS, proxiedCall{path: "/api/auth/oidc/start", peer: untrustedPeer, host: "lantern:4317", header: map[string][]string{"Origin": {"http://lantern:4317"}}})
	if tailnet.count() != 1 {
		t.Fatal("tailnet single sign-on start no longer reaches Node")
	}
	verified := &recordingUpstream{respond: func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != "" {
			w.WriteHeader(http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusBadRequest)
	}}
	recorder := throughFrontDoor(t, verified, func(c *config.Config) {
		publicHTTPS(c)
		c.SingleSignOnOrigin = origin.Origin{Scheme: "https", Host: publicHost}
	}, publicCall("POST", "/api/auth/oidc/start", map[string][]string{"Origin": {publicOrigin}}))
	if recorder.Code != http.StatusBadRequest || verified.count() != 1 || verified.last(t).header.Get("Origin") != "" {
		t.Fatalf("verified single sign-on start: %d with %d upstream requests", recorder.Code, verified.count())
	}
}

func TestNativeSingleSignOnStartReturnsItsOwnDisabledResponse(t *testing.T) {
	const path = "/api/auth/oidc/start"
	cfg := testConfig(t, "http://127.0.0.1:9")
	publicHTTPS(&cfg)
	native := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotFound, "Single sign-on is not enabled on this server.")
	})
	handler := New(Options{Config: cfg, Logger: quietLogger(), Native: claimByPath{"POST " + path: native}})
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader("{}"))
	request.RemoteAddr = trustedPeer
	request.Host = publicHost
	request.Header.Set("Origin", publicOrigin)
	request.Header.Set("X-Forwarded-Proto", "https")
	request.Header.Set("X-Lantern-Request", "1")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound || recorder.Body.String() != `{"error":"Single sign-on is not enabled on this server."}` {
		t.Fatalf("native single sign-on start: %d %s", recorder.Code, recorder.Body)
	}
}

func TestAnOverflowingUploadThatGoesSilentGetsItsClosing413Promptly(t *testing.T) {
	front, _ := frontFor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
	}))
	connection, err := net.Dial("tcp", hostOf(front))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
	chunk := strings.Repeat("a", testLimit+1)
	started := time.Now()
	fmt.Fprintf(connection, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n1000\r\n%s", len(chunk), chunk, strings.Repeat("b", 100))
	response, err := http.ReadResponse(bufio.NewReader(connection), nil)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	expectErrorBody(t, response, body, http.StatusRequestEntityTooLarge, "Request too large.")
	if !response.Close || time.Since(started) > time.Second {
		t.Fatalf("close=%v after %s; the 413 waited for the silent client", response.Close, time.Since(started))
	}
}

func TestAStalledWriteToTheUpstreamIsCutAndReleased(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	closed := make(chan error, 1)
	go func() {
		connection, err := listener.Accept()
		if err != nil {
			return
		}
		if tcp, ok := connection.(*net.TCPConn); ok {
			_ = tcp.SetReadBuffer(4 << 10)
		}
		reader := bufio.NewReaderSize(connection, 1024)
		if _, err := http.ReadRequest(reader); err != nil {
			return
		}
		time.Sleep(2 * time.Second)
		_ = connection.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, err = io.Copy(io.Discard, reader)
		closed <- err
	}()
	cfg := testConfig(t, "http://"+listener.Addr().String())
	cfg.MaxBodyBytes = 1 << 30
	cfg.MaxRequestsPerClient = 1
	front := cappedServer(New(Options{Config: cfg, Logger: quietLogger(), Deadlines: Deadlines{BodyProgress: 10 * time.Second, UpstreamWrite: 300 * time.Millisecond}}))
	defer front.Close()
	dialer := &net.Dialer{Control: func(_, _ string, raw syscall.RawConn) error {
		return raw.Control(func(fd uintptr) { _ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF, 16<<10) })
	}}
	client := &http.Client{Transport: &http.Transport{DialContext: dialer.DialContext}}
	reader, writer := io.Pipe()
	go func() {
		chunk := make([]byte, 64<<10)
		for {
			if _, err := writer.Write(chunk); err != nil {
				return
			}
		}
	}()
	defer writer.Close()
	started := time.Now()
	response, err := client.Post(front.URL+"/api/history-import/previews", "application/json", reader)
	if err != nil {
		t.Fatalf("no answer after %s: %v", time.Since(started), err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusGatewayTimeout || time.Since(started) > 2*time.Second {
		t.Fatalf("%d %s after %s", response.StatusCode, body, time.Since(started))
	}
	select {
	case err := <-closed:
		if !errors.Is(err, syscall.ECONNRESET) {
			t.Fatalf("the stalled upstream connection was not reset: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the upstream connection was left open")
	}
	listener.Close()
	if again, _ := send(t, mustRequest(t, http.MethodGet, front.URL+"/api/bootstrap", nil)); again.StatusCode != http.StatusBadGateway {
		t.Fatalf("the client allowance was not released after the cut: %d", again.StatusCode)
	}
}

type failingFlush struct {
	recordedWriter
}

func (w *failingFlush) FlushError() error {
	return &net.OpError{Op: "write", Err: timeoutError{}}
}

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }

func TestAFlushThatTimesOutCountsAsAStalledClient(t *testing.T) {
	underlying := &failingFlush{recordedWriter: recordedWriter{header: http.Header{}}}
	writer := newProgressWriter(underlying, http.NewResponseController(underlying), time.Minute)
	if err := writer.FlushError(); err == nil || !writer.stalled {
		t.Fatalf("flush error %v, stalled %v", err, writer.stalled)
	}
}

func TestCappedConnectionsKeepHalfCloseAndSendfile(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	capped := LimitConnections(listener, 1)
	go func() {
		client, err := net.Dial("tcp", listener.Addr().String())
		if err != nil {
			return
		}
		defer client.Close()
		data, _ := io.ReadAll(client)
		fmt.Fprint(client, len(data))
	}()
	connection, err := capped.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	if _, ok := connection.(io.ReaderFrom); !ok {
		t.Fatal("capped connections hide ReadFrom")
	}
	if _, err := connection.(io.ReaderFrom).ReadFrom(strings.NewReader("hello")); err != nil {
		t.Fatal(err)
	}
	closer, ok := connection.(interface{ CloseWrite() error })
	if !ok {
		t.Fatal("capped connections hide CloseWrite")
	}
	if err := closer.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	_ = connection.SetReadDeadline(time.Now().Add(5 * time.Second))
	reply, err := io.ReadAll(connection)
	if err != nil || string(reply) != "5" {
		t.Fatalf("the peer did not see the half-close: %q %v", reply, err)
	}
}

func TestAnExpectUploadThatOverflowsAfterContinuingIsDrainedNotReset(t *testing.T) {
	back := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.Copy(io.Discard, r.Body) }))
	defer back.Close()
	front := httptest.NewUnstartedServer(New(Options{Config: testConfig(t, back.URL), Logger: quietLogger()}))
	front.Listener = receiveBuffer{LimitConnections(front.Listener, 16)}
	front.Start()
	defer front.Close()
	dialer := &net.Dialer{Control: func(_, _ string, raw syscall.RawConn) error {
		return raw.Control(func(fd uintptr) { _ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF, 64<<10) })
	}}
	connection, err := dialer.Dial("tcp", hostOf(front))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(15 * time.Second))
	reader := bufio.NewReader(connection)
	fmt.Fprint(connection, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n")
	interim, err := http.ReadResponse(reader, nil)
	if err != nil || interim.StatusCode != http.StatusContinue {
		t.Fatalf("interim %v %v", interim, err)
	}
	body := strings.Repeat("a", 2<<20)
	if _, err := fmt.Fprintf(connection, "%x\r\n%s\r\n0\r\n\r\n", len(body), body); err != nil {
		t.Fatalf("the upload was reset before the client could read the answer: %v", err)
	}
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatalf("no well-formed 413: %v", err)
	}
	reply, _ := io.ReadAll(response.Body)
	expectErrorBody(t, response, reply, http.StatusRequestEntityTooLarge, "Request too large.")
}
