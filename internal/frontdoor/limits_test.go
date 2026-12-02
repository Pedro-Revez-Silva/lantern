package frontdoor

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"lantern/internal/config"
)

type endlessBody struct {
	remaining int64
}

func (b *endlessBody) Read(p []byte) (int, error) {
	if b.remaining <= 0 {
		return 0, io.EOF
	}
	n := min(int64(len(p)), b.remaining)
	for i := range p[:n] {
		p[i] = 'x'
	}
	b.remaining -= n
	return int(n), nil
}

func TestDeclaredOversizedBodyIsRefusedBeforeReachingTheUpstream(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream)
	request := mustRequest(t, http.MethodPost, front.URL+"/api/auth/login", bytes.NewReader(make([]byte, testLimit+1)))
	response, body := send(t, request)
	expectErrorBody(t, response, body, http.StatusRequestEntityTooLarge, "Request too large.")
	if upstream.count() != 0 {
		t.Fatal("an oversized declared body reached the upstream")
	}
}

func TestUndeclaredOversizedBodyIsCutAtTheLimit(t *testing.T) {
	received := make(chan int64, 1)
	front, _ := frontFor(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n, _ := io.Copy(io.Discard, r.Body)
		received <- n
	}))
	request := mustRequest(t, http.MethodPost, front.URL+"/Users/AuthenticateByName", &endlessBody{remaining: 50 * testLimit})
	request.ContentLength = -1
	response, body := send(t, request)
	expectErrorBody(t, response, body, http.StatusRequestEntityTooLarge, "Request too large.")
	select {
	case n := <-received:
		if n > testLimit {
			t.Fatalf("the upstream received %d bytes; the limit is %d", n, testLimit)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the upstream request never ended")
	}
}

func TestBodiesWithinTheLimitArriveWhole(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream)
	for _, declared := range []bool{true, false} {
		request := mustRequest(t, http.MethodPost, front.URL+"/api/auth/login", &endlessBody{remaining: testLimit})
		if declared {
			request.ContentLength = testLimit
		} else {
			request.ContentLength = -1
		}
		response, _ := send(t, request)
		if response.StatusCode != http.StatusOK {
			t.Fatalf("declared=%v: status %d", declared, response.StatusCode)
		}
		if seen := upstream.last(t); len(seen.body) != testLimit || seen.err != nil {
			t.Fatalf("declared=%v: upstream read %d bytes, %v", declared, len(seen.body), seen.err)
		}
	}
}

func TestHistoryImportUploadsGetTheirLargerLimit(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream, func(c *config.Config) { c.MaxBodyBytes = 1 << 20 })
	upload := int64(3 << 20)
	for _, check := range []struct {
		path   string
		status int
	}{
		{"/api/history-import/previews", http.StatusOK},
		{"/api/history-import/previews/", http.StatusOK},
		{"/api/history-import/previewsx", http.StatusRequestEntityTooLarge},
		{"/api/auth/login", http.StatusRequestEntityTooLarge},
	} {
		request := mustRequest(t, http.MethodPost, front.URL+check.path, &endlessBody{remaining: upload})
		request.ContentLength = upload
		response, _ := send(t, request)
		if response.StatusCode != check.status {
			t.Fatalf("%s: status %d, want %d", check.path, response.StatusCode, check.status)
		}
	}
	over := mustRequest(t, http.MethodPost, front.URL+"/api/history-import/previews", &endlessBody{remaining: 5 << 20})
	over.ContentLength = -1
	response, body := send(t, over)
	expectErrorBody(t, response, body, http.StatusRequestEntityTooLarge, "Request too large.")
}

func TestNativeHistoryImportKeepsTheUploadLimitMessage(t *testing.T) {
	upstream := &recordingUpstream{}
	front, _ := frontFor(t, upstream, func(c *config.Config) {
		c.MaxBodyBytes = 1 << 20
		c.NativeRoutes.Groups = []string{"history-import"}
	})
	for _, contentLength := range []int64{5 << 20, -1} {
		request := mustRequest(t, http.MethodPost, front.URL+"/api/history-import/previews", &endlessBody{remaining: 5 << 20})
		request.ContentLength = contentLength
		response, body := send(t, request)
		expectErrorBody(t, response, body, http.StatusRequestEntityTooLarge, "This upload is too large.")
	}
}

func TestHugeChunkedUploadStillGetsAWellFormed413(t *testing.T) {
	front, _ := frontFor(t, &recordingUpstream{})
	connection, err := net.Dial("tcp", strings.TrimPrefix(front.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(10 * time.Second))
	go func() {
		writer := bufio.NewWriter(connection)
		fmt.Fprint(writer, "POST /api/auth/login HTTP/1.1\r\nHost: lantern.example.org\r\nContent-Type: application/json\r\nX-Lantern-Request: 1\r\nTransfer-Encoding: chunked\r\n\r\n")
		chunk := bytes.Repeat([]byte("a"), 32<<10)
		for range 2048 {
			if _, err := fmt.Fprintf(writer, "%x\r\n%s\r\n", len(chunk), chunk); err != nil {
				return
			}
		}
		fmt.Fprint(writer, "0\r\n\r\n")
		_ = writer.Flush()
	}()
	response, err := http.ReadResponse(bufio.NewReader(connection), nil)
	if err != nil {
		t.Fatalf("no well-formed response: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	expectErrorBody(t, response, body, http.StatusRequestEntityTooLarge, "Request too large.")
}
