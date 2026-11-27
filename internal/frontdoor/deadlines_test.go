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
	"sync"
	"syscall"
	"testing"
	"time"

	"lantern/internal/config"
)

var shortDeadlines = Deadlines{
	BodyProgress:  300 * time.Millisecond,
	WriteProgress: 500 * time.Millisecond,
	UpstreamStall: 400 * time.Millisecond,
}

func frontWith(t *testing.T, upstream http.Handler, deadlines Deadlines, adjust ...func(*config.Config)) *httptest.Server {
	t.Helper()
	back := httptest.NewServer(upstream)
	t.Cleanup(back.Close)
	cfg := testConfig(t, back.URL)
	for _, change := range adjust {
		change(&cfg)
	}
	front := cappedServer(New(Options{Config: cfg, Logger: quietLogger(), Deadlines: deadlines}))
	t.Cleanup(front.Close)
	return front
}

type trickle struct {
	pieces   int
	interval time.Duration
	stallAt  int
	stalled  chan struct{}
}

func (b *trickle) Read(p []byte) (int, error) {
	if b.pieces == 0 {
		return 0, io.EOF
	}
	if b.pieces == b.stallAt {
		<-b.stalled
		return 0, io.EOF
	}
	time.Sleep(b.interval)
	b.pieces--
	p[0] = 'x'
	return 1, nil
}

type upstreamResult struct {
	bytes int64
	err   error
}

func countingUpstream(results chan<- upstreamResult) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, err := io.Copy(io.Discard, r.Body)
		results <- upstreamResult{bytes: n, err: err}
		w.WriteHeader(http.StatusOK)
	})
}

func TestASteadyTrickledUploadOutlivesTheBodyDeadline(t *testing.T) {
	results := make(chan upstreamResult, 1)
	front := frontWith(t, countingUpstream(results), shortDeadlines)
	started := time.Now()
	request := mustRequest(t, http.MethodPost, front.URL+"/api/progress", &trickle{pieces: 15, interval: 100 * time.Millisecond, stallAt: -1})
	request.ContentLength = -1
	response, _ := send(t, request)
	if response.StatusCode != http.StatusOK || time.Since(started) < 3*shortDeadlines.BodyProgress {
		t.Fatalf("status %d after %s", response.StatusCode, time.Since(started))
	}
	if got := <-results; got.bytes != 15 || got.err != nil {
		t.Fatalf("upstream read %d bytes, %v", got.bytes, got.err)
	}
}

func TestAStalledUploadIsCutWith408AndTheUpstreamRequestEnds(t *testing.T) {
	results := make(chan upstreamResult, 1)
	front, log := loggedFront(t, countingUpstream(results), shortDeadlines)
	defer eventually(t, log, "request body stopped arriving; answered 408")
	stalled := make(chan struct{})
	defer close(stalled)
	for _, declared := range []bool{false, true} {
		request := mustRequest(t, http.MethodPost, front.URL+"/api/progress", &trickle{pieces: 10, interval: 10 * time.Millisecond, stallAt: 7, stalled: stalled})
		request.ContentLength = -1
		if declared {
			request.ContentLength = 10
		}
		response, err := http.DefaultTransport.RoundTrip(request)
		if err != nil {
			t.Fatalf("declared=%v: %v", declared, err)
		}
		body, _ := io.ReadAll(response.Body)
		response.Body.Close()
		expectErrorBody(t, response, body, http.StatusRequestTimeout, "The request body stopped arriving. Try again.")
		if !response.Close {
			t.Fatalf("declared=%v: the 408 did not close the connection", declared)
		}
		select {
		case got := <-results:
			if got.err == nil || got.bytes != 3 {
				t.Fatalf("declared=%v: upstream read %d bytes, %v; it must see an aborted body", declared, got.bytes, got.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("declared=%v: the upstream request did not end", declared)
		}
	}
}

func TestANativeHandlerReadingAStalledBodyAnswers408(t *testing.T) {
	native := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := io.ReadAll(r.Body)
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprint(w, err)
	})
	cfg := testConfig(t, "http://127.0.0.1:9")
	front := httptest.NewServer(New(Options{Config: cfg, Logger: quietLogger(), Deadlines: shortDeadlines, Native: claimByPath{"POST /api/ported": native}}))
	defer front.Close()
	stalled := make(chan struct{})
	defer close(stalled)
	request := mustRequest(t, http.MethodPost, front.URL+"/api/ported", &trickle{pieces: 5, interval: 10 * time.Millisecond, stallAt: 3, stalled: stalled})
	request.ContentLength = -1
	response, body := send(t, request)
	expectErrorBody(t, response, body, http.StatusRequestTimeout, "The request body stopped arriving. Try again.")
}

func TestAResponseOutlastingTheBodyDeadlineIsNotCut(t *testing.T) {
	front := frontWith(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		for range 8 {
			_, _ = w.Write([]byte("segment "))
			w.(http.Flusher).Flush()
			time.Sleep(150 * time.Millisecond)
		}
	}), shortDeadlines)
	response, body := send(t, mustRequest(t, http.MethodPost, front.URL+"/api/playback/start", strings.NewReader(`{"item":"x"}`)))
	if response.StatusCode != http.StatusOK || string(body) != strings.Repeat("segment ", 8) {
		t.Fatalf("%d %q", response.StatusCode, body)
	}
}

func endlessStream(cancelled chan<- struct{}) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		chunk := make([]byte, 32<<10)
		for {
			if _, err := w.Write(chunk); err != nil {
				break
			}
			w.(http.Flusher).Flush()
			if r.Context().Err() != nil {
				break
			}
		}
		<-r.Context().Done()
		close(cancelled)
	})
}

type smallBuffers struct {
	net.Listener
}

func (l smallBuffers) Accept() (net.Conn, error) {
	connection, err := l.Listener.Accept()
	if tcp, ok := connection.(*net.TCPConn); ok {
		_ = tcp.SetWriteBuffer(16 << 10)
		_ = tcp.SetReadBuffer(16 << 10)
	}
	return connection, err
}

func smallBufferFront(t *testing.T, upstream http.Handler, deadlines Deadlines) *httptest.Server {
	t.Helper()
	back := httptest.NewServer(upstream)
	t.Cleanup(back.Close)
	front := httptest.NewUnstartedServer(New(Options{Config: testConfig(t, back.URL), Logger: quietLogger(), Deadlines: deadlines}))
	front.Listener = smallBuffers{front.Listener}
	front.Start()
	t.Cleanup(front.Close)
	return front
}

func smallBufferClient() *http.Client {
	dialer := &net.Dialer{Control: func(_, _ string, raw syscall.RawConn) error {
		return raw.Control(func(fd uintptr) {
			_ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_RCVBUF, 16<<10)
			_ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF, 16<<10)
		})
	}}
	return &http.Client{Transport: &http.Transport{DialContext: dialer.DialContext}}
}

func readSteadily(t *testing.T, front *httptest.Server, slice int, pause, duration time.Duration, cancelled <-chan struct{}) {
	t.Helper()
	response, err := smallBufferClient().Get(front.URL + "/api/stream/file")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	buffer := make([]byte, slice)
	started := time.Now()
	for time.Since(started) < duration {
		if _, err := io.ReadFull(response.Body, buffer); err != nil {
			t.Fatalf("a steady reader was cut after %s: %v", time.Since(started), err)
		}
		time.Sleep(pause)
	}
	select {
	case <-cancelled:
		t.Fatal("the upstream stream was cancelled while the client kept reading")
	default:
	}
}

func TestASlowButSteadyReaderKeepsItsDownload(t *testing.T) {
	cancelled := make(chan struct{})
	front := smallBufferFront(t, endlessStream(cancelled), shortDeadlines)
	readSteadily(t, front, 16<<10, 100*time.Millisecond, 4*shortDeadlines.WriteProgress, cancelled)
}

func TestTimeSpentWaitingOnTheClientIsNotAnUpstreamStall(t *testing.T) {
	cancelled := make(chan struct{})
	front := smallBufferFront(t, endlessStream(cancelled), Deadlines{BodyProgress: 30 * time.Second, WriteProgress: 5 * time.Second, UpstreamStall: 300 * time.Millisecond})
	readSteadily(t, front, 16<<10, 250*time.Millisecond, 2*time.Second, cancelled)
}

type syncLog struct {
	mu   sync.Mutex
	text bytes.Buffer
}

func (l *syncLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.Write(p)
}

func (l *syncLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.text.String()
}

func loggedFront(t *testing.T, upstream http.Handler, deadlines Deadlines) (*httptest.Server, *syncLog) {
	t.Helper()
	back := httptest.NewServer(upstream)
	t.Cleanup(back.Close)
	log := &syncLog{}
	front := httptest.NewServer(New(Options{Config: testConfig(t, back.URL), Logger: slog.New(slog.NewTextHandler(log, nil)), Deadlines: deadlines}))
	t.Cleanup(front.Close)
	return front, log
}

func eventually(t *testing.T, log *syncLog, text string) {
	t.Helper()
	for range 100 {
		if strings.Contains(log.String(), text) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("the log never said %q:\n%s", text, log.String())
}

func TestAPausedReaderIsCutAndTheUpstreamStreamEnds(t *testing.T) {
	cancelled := make(chan struct{})
	front, log := loggedFront(t, endlessStream(cancelled), shortDeadlines)
	defer eventually(t, log, "client stopped reading; response cut")
	connection, err := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	if tcp, ok := connection.(*net.TCPConn); ok {
		_ = tcp.SetReadBuffer(4 << 10)
	}
	fmt.Fprint(connection, "GET /api/stream/file HTTP/1.1\r\nHost: lantern.test\r\n\r\n")
	select {
	case <-cancelled:
	case <-time.After(10 * time.Second):
		t.Fatal("a client that stopped reading held the stream past the write deadline")
	}
}

func TestASteadySlowUpstreamOutlivesTheStallDeadline(t *testing.T) {
	front := frontWith(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for range 10 {
			_, _ = w.Write([]byte("tick "))
			w.(http.Flusher).Flush()
			time.Sleep(150 * time.Millisecond)
		}
	}), shortDeadlines)
	response, body := send(t, mustRequest(t, http.MethodGet, front.URL+"/api/live/channel.ts", nil))
	if response.StatusCode != http.StatusOK || string(body) != strings.Repeat("tick ", 10) {
		t.Fatalf("%d %q", response.StatusCode, body)
	}
}

func TestAStalledUpstreamBodyIsCut(t *testing.T) {
	cancelled := make(chan struct{})
	front := frontWith(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "100")
		_, _ = w.Write([]byte("partial"))
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		close(cancelled)
	}), shortDeadlines)
	response, err := http.Get(front.URL + "/api/stream/file")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err == nil || string(body) != "partial" {
		t.Fatalf("read %q, %v; the client must see the stream cut, not a complete response", body, err)
	}
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("the stalled upstream request was not cancelled")
	}
}

func TestStaleDeadlinesDoNotLeakIntoTheNextRequestOnAConnection(t *testing.T) {
	front := frontWith(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		fmt.Fprint(w, "ok")
	}), shortDeadlines)
	connection, err := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	reader := bufio.NewReader(connection)
	for i := range 3 {
		if i == 2 {
			fmt.Fprint(connection, "POST /api/progress HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n")
			interim, err := http.ReadResponse(reader, nil)
			if err != nil || interim.StatusCode != http.StatusContinue {
				t.Fatalf("interim response after an idle gap: %v %v", interim, err)
			}
			fmt.Fprint(connection, "{}")
		} else {
			fmt.Fprint(connection, "POST /api/progress HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 2\r\n\r\n{}")
		}
		response, err := http.ReadResponse(reader, nil)
		if err != nil {
			t.Fatalf("request %d on the same connection: %v", i+1, err)
		}
		body, _ := io.ReadAll(response.Body)
		if response.StatusCode != http.StatusOK || string(body) != "ok" {
			t.Fatalf("request %d: %d %q", i+1, response.StatusCode, body)
		}
		time.Sleep(2 * shortDeadlines.WriteProgress)
	}
}

func exchangeOn(t *testing.T, connection net.Conn, request string) (*http.Response, string) {
	t.Helper()
	_ = connection.SetDeadline(time.Now().Add(5 * time.Second))
	if request != "" {
		fmt.Fprint(connection, request)
	}
	response, err := http.ReadResponse(bufio.NewReader(connection), nil)
	if err != nil {
		t.Fatalf("no response: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	return response, string(body)
}

func cappedFront(t *testing.T, upstream http.Handler, limit int) (*cappedListener, func()) {
	t.Helper()
	back := httptest.NewServer(upstream)
	cfg := testConfig(t, back.URL)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	capped := LimitConnections(listener, limit).(*cappedListener)
	go func() {
		done <- Serve(ctx, NewServer(New(Options{Config: cfg, Logger: quietLogger()}), quietLogger()), capped, time.Second)
	}()
	return capped, func() {
		stop()
		<-done
		back.Close()
	}
}

func healthyUpstream() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"ok":true}`)
	})
}

func waitForConnectionSlots(t *testing.T, listener *cappedListener, ordinary, reserved int) {
	t.Helper()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	check := time.NewTicker(time.Millisecond)
	defer check.Stop()
	for len(listener.slots) != ordinary || len(listener.reserved) != reserved {
		select {
		case <-check.C:
		case <-deadline.C:
			t.Fatalf("held slots: ordinary=%d reserved=%d, want ordinary=%d reserved=%d",
				len(listener.slots), len(listener.reserved), ordinary, reserved)
		}
	}
}

func TestTheConnectionCapRefusesOnlyTheExtraConnectionAndKeepsHealthAnswerable(t *testing.T) {
	listener, stop := cappedFront(t, healthyUpstream(), 2)
	address := listener.Addr().String()
	defer stop()
	var held []net.Conn
	for range 2 {
		connection, err := net.Dial("tcp", address)
		if err != nil {
			t.Fatal(err)
		}
		defer connection.Close()
		held = append(held, connection)
	}
	waitForConnectionSlots(t, listener, 2, 0)
	for range reservedForHealth / 2 {
		extra, err := net.Dial("tcp", address)
		if err != nil {
			t.Fatal(err)
		}
		response, body := exchangeOn(t, extra, "GET /api/bootstrap HTTP/1.1\r\nHost: lantern.test\r\n\r\n")
		if response.StatusCode != http.StatusServiceUnavailable || body != `{"error":"Lantern is busy. Try again in a moment."}` || !response.Close {
			t.Fatalf("an ordinary request over the cap: %d %s close=%v", response.StatusCode, body, response.Close)
		}
		extra.Close()
		probe, err := net.Dial("tcp", address)
		if err != nil {
			t.Fatal(err)
		}
		response, body = exchangeOn(t, probe, "GET /lanternd/health HTTP/1.1\r\nHost: lantern.test\r\n\r\n")
		if response.StatusCode != http.StatusOK || !strings.HasPrefix(body, `{"ok":true`) || !response.Close {
			t.Fatalf("health over the cap: %d %s close=%v", response.StatusCode, body, response.Close)
		}
		probe.Close()
	}
	waitForConnectionSlots(t, listener, 2, 0)
	for range reservedForHealth {
		connection, err := net.Dial("tcp", address)
		if err != nil {
			t.Fatal(err)
		}
		defer connection.Close()
	}
	waitForConnectionSlots(t, listener, 2, reservedForHealth)
	beyond, err := net.Dial("tcp", address)
	if err != nil {
		t.Fatal(err)
	}
	response, body := exchangeOn(t, beyond, "")
	if response.StatusCode != http.StatusServiceUnavailable || body != `{"error":"Lantern is busy. Try again in a moment."}` {
		t.Fatalf("beyond the reserve: %d %s", response.StatusCode, body)
	}
	beyond.Close()
	for i, connection := range held {
		response, body := exchangeOn(t, connection, "GET /lanternd/health HTTP/1.1\r\nHost: lantern.test\r\n\r\n")
		if response.StatusCode != http.StatusOK || response.Close {
			t.Fatalf("held connection %d was disturbed: %d %s", i+1, response.StatusCode, body)
		}
	}
}

func TestTheUpstreamDialerOnlyReachesLoopback(t *testing.T) {
	for address, allowed := range map[string]bool{"127.0.0.1:4318": true, "127.5.6.7:80": true, "[::1]:4318": true, "[::ffff:127.0.0.1]:4318": true, "192.0.2.10:4318": false, "[2001:db8::1]:80": false, "localhost:80": false} {
		err := onlyLoopback("tcp", address, nil)
		if (err == nil) != allowed {
			t.Errorf("%s: %v", address, err)
		}
	}
	if !errors.Is(onlyLoopback("tcp", "192.0.2.10:1", nil), errUpstreamNotLoopback) {
		t.Fatal("a non-loopback dial is not refused with errUpstreamNotLoopback")
	}
}

func TestAnEarlyAnswerDoesNotWaitForAnUnfinishedUpload(t *testing.T) {
	front := frontWith(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Connection", "close")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"error":"This request must originate from Lantern."}`)
	}), Deadlines{BodyProgress: 3 * time.Second, WriteProgress: 5 * time.Second, UpstreamStall: time.Minute})
	connection, err := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
	started := time.Now()
	fmt.Fprint(connection, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 1000\r\n\r\n{\"user")
	response, err := http.ReadResponse(bufio.NewReader(connection), nil)
	if err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusForbidden || time.Since(started) > time.Second || !response.Close {
		t.Fatalf("status %d after %s, close %v; the answer waited for the rest of the upload", response.StatusCode, time.Since(started), response.Close)
	}
}

func TestA408ClosesTheConnectionSoLeftoverBytesAreNeverARequest(t *testing.T) {
	results := make(chan upstreamResult, 1)
	front := frontWith(t, countingUpstream(results), shortDeadlines)
	connection, err := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
	reader := bufio.NewReader(connection)
	fmt.Fprint(connection, "POST /api/progress HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: 60\r\n\r\nabc")
	response, err := http.ReadResponse(reader, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(response.Body)
	if response.StatusCode != http.StatusRequestTimeout || !response.Close {
		t.Fatalf("%d, close %v", response.StatusCode, response.Close)
	}
	fmt.Fprint(connection, "GET /smuggled HTTP/1.1\r\nHost: lantern.test\r\n\r\n")
	if extra, err := http.ReadResponse(reader, nil); err == nil {
		t.Fatalf("the connection served another request after the 408: %d", extra.StatusCode)
	}
}

func TestA413ReachesAClientWhoseUploadOverflowsTheSocketBuffers(t *testing.T) {
	for _, framing := range []string{"declared", "chunked"} {
		back := httptest.NewServer(&recordingUpstream{})
		front := httptest.NewUnstartedServer(New(Options{Config: testConfig(t, back.URL), Logger: quietLogger()}))
		front.Listener = receiveBuffer{front.Listener}
		front.Start()
		dialer := &net.Dialer{Control: func(_, _ string, raw syscall.RawConn) error {
			return raw.Control(func(fd uintptr) { _ = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF, 64<<10) })
		}}
		connection, err := dialer.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
		if err != nil {
			t.Fatal(err)
		}
		_ = connection.SetDeadline(time.Now().Add(15 * time.Second))
		body := strings.Repeat("a", 2<<20)
		var request string
		if framing == "declared" {
			request = fmt.Sprintf("POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
		} else {
			request = fmt.Sprintf("POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nTransfer-Encoding: chunked\r\n\r\n%x\r\n%s\r\n0\r\n\r\n", len(body), body)
		}
		if _, err := io.WriteString(connection, request); err != nil {
			t.Fatalf("%s: the upload was cut before the client could read the answer: %v", framing, err)
		}
		response, err := http.ReadResponse(bufio.NewReader(connection), nil)
		if err != nil {
			t.Fatalf("%s: no well-formed 413: %v", framing, err)
		}
		reply, _ := io.ReadAll(response.Body)
		expectErrorBody(t, response, reply, http.StatusRequestEntityTooLarge, "Request too large.")
		connection.Close()
		front.Close()
		back.Close()
	}
}

type receiveBuffer struct {
	net.Listener
}

func (l receiveBuffer) Accept() (net.Conn, error) {
	connection, err := l.Listener.Accept()
	if tcp, ok := connection.(*net.TCPConn); ok {
		_ = tcp.SetReadBuffer(64 << 10)
	}
	return connection, err
}

type recordedWriter struct {
	header http.Header
	events []string
}

func (w *recordedWriter) Header() http.Header { return w.header }

func (w *recordedWriter) WriteHeader(status int) {
	w.events = append(w.events, fmt.Sprintf("status %d", status))
}

func (w *recordedWriter) Write(p []byte) (int, error) {
	w.events = append(w.events, fmt.Sprintf("write %d", len(p)))
	return len(p), nil
}

func (w *recordedWriter) SetWriteDeadline(time.Time) error {
	w.events = append(w.events, "deadline")
	return nil
}

func TestEveryWriteSliceGetsAFreshProgressDeadline(t *testing.T) {
	recorder := &recordedWriter{header: http.Header{}}
	writer := newProgressWriter(recorder, http.NewResponseController(recorder), time.Minute)
	if _, err := writer.Write(make([]byte, 20<<10)); err != nil {
		t.Fatal(err)
	}
	want := []string{"deadline", "status 200", "deadline", "write 8192", "deadline", "write 8192", "deadline", "write 4096"}
	if fmt.Sprint(recorder.events) != fmt.Sprint(want) {
		t.Fatalf("events %v, want %v", recorder.events, want)
	}
}

type recordedDeadlines struct {
	recordedWriter
	reads int
}

func (w *recordedDeadlines) SetReadDeadline(time.Time) error {
	w.reads++
	return nil
}

func TestAClosedBodyNeverTouchesTheConnectionAgain(t *testing.T) {
	recorder := &recordedDeadlines{recordedWriter: recordedWriter{header: http.Header{}}}
	body := newGuardedBody(io.NopCloser(strings.NewReader("abc")), http.NewResponseController(recorder), 10, time.Minute)
	before := recorder.reads
	_ = body.Close()
	if n, err := body.Read(make([]byte, 8)); n != 0 || !errors.Is(err, http.ErrBodyReadAfterClose) || recorder.reads != before {
		t.Fatalf("read after close: %d, %v, %d deadline changes", n, err, recorder.reads-before)
	}
}

func TestAnOversizedExpectUploadIsClosedWithoutWaitingForABody(t *testing.T) {
	front, _ := frontFor(t, &recordingUpstream{})
	connection, err := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
	started := time.Now()
	fmt.Fprintf(connection, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.test\r\nContent-Length: %d\r\nExpect: 100-continue\r\n\r\n", 10*testLimit)
	reader := bufio.NewReader(connection)
	response, err := http.ReadResponse(reader, nil)
	if err != nil || response.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("%v %v", response, err)
	}
	_, _ = io.ReadAll(response.Body)
	if _, err := reader.ReadByte(); err == nil || time.Since(started) > 2*time.Second {
		t.Fatalf("the connection stayed open %s after the 413 (%v)", time.Since(started), err)
	}
}
