package livetv

import (
	"compress/zlib"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/httpbody"
	"lantern/internal/tvsource"
)

func TestProviderManifestDistinguishesDeflateAndUnreadableBodies(t *testing.T) {
	const document = "#EXTM3U\n"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(strings.ToLower(r.Header.Get("Accept-Encoding")), "br") {
			t.Error("IPTV stream request advertised Brotli")
		}
		w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
		switch r.URL.Path {
		case "/deflate.m3u8":
			w.Header().Set("Content-Encoding", "deflate")
			body := zlib.NewWriter(w)
			io.WriteString(body, document)
			body.Close()
			return
		case "/short.m3u8":
			w.Header().Set("Content-Length", "64")
		case "/brotli.m3u8":
			w.Header().Set("Content-Encoding", "br")
		}
		io.WriteString(w, document)
	}))
	defer server.Close()
	client := NewProvider(tvsource.NewSource(server.URL))
	defer client.Close()
	for _, test := range []struct {
		path string
		want error
	}{
		{"/deflate.m3u8", nil}, {"/short.m3u8", io.ErrUnexpectedEOF}, {"/brotli.m3u8", httpbody.ErrEncoding},
	} {
		result, err := client.Fetch(t.Context(), server.URL+test.path, "", func() error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		data, err := result.ReadBounded(64)
		result.Body.Close()
		if !errors.Is(err, test.want) || test.want == nil && string(data) != document {
			t.Errorf("%s returned %q, %v, want %v", test.path, data, err, test.want)
		}
	}
}
