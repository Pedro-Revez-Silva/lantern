package routes

import (
	"bytes"
	"compress/flate"
	"compress/zlib"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/nodeenv"
)

func checkServiceEncodings(t *testing.T, request *http.Request) {
	t.Helper()
	codings := strings.Split(strings.ToLower(request.Header.Get("Accept-Encoding")), ",")
	for _, coding := range codings {
		if strings.TrimSpace(coding) == "br" {
			t.Error("service request advertised Brotli")
		}
	}
}

func TestProwlarrDecodesDeflateAndClassifiesUnreadableReplies(t *testing.T) {
	const document = `[{"title":"Feature.2024.480p.en"}]`
	for _, mode := range []string{"zlib", "raw", "short", "deflate-short", "brotli", "oversize"} {
		t.Run(mode, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				checkServiceEncodings(t, r)
				if r.URL.Path != "/api/v1/search" || !strings.Contains(r.Header.Get("Accept-Encoding"), "deflate") {
					t.Errorf("unexpected Prowlarr request %s", r.URL.Path)
				}
				var body io.WriteCloser
				switch mode {
				case "zlib", "oversize":
					w.Header().Set("Content-Encoding", "deflate")
					body = zlib.NewWriter(w)
				case "raw":
					w.Header().Set("Content-Encoding", "deflate")
					body, _ = flate.NewWriter(w, flate.DefaultCompression)
				case "short":
					w.Header().Set("Content-Length", "100")
				case "deflate-short":
					var encoded bytes.Buffer
					compressed := zlib.NewWriter(&encoded)
					io.WriteString(compressed, document)
					compressed.Close()
					w.Header().Set("Content-Encoding", "deflate")
					w.Header().Set("Content-Length", strconv.Itoa(encoded.Len()+1))
					w.Write(encoded.Bytes())
					return
				case "brotli":
					w.Header().Set("Content-Encoding", "br")
				}
				if body == nil {
					fmt.Fprint(w, document)
				} else {
					if mode == "oversize" {
						fmt.Fprint(body, strings.Repeat(" ", 3000001))
					} else {
						fmt.Fprint(body, document)
					}
					body.Close()
				}
			}))
			defer server.Close()
			acquisition := newAcquisition(nodeenv.Options{ProwlarrURL: server.URL, ProwlarrKey: "fixture"})
			defer acquisition.client.client.CloseIdleConnections()
			result, err := acquisition.prowlarr(t.Context(), "api/v1/search")
			switch mode {
			case "zlib", "raw":
				if err != nil || seerrJSON(result) != document {
					t.Fatalf("Prowlarr reply = %s, %v", seerrJSON(result), err)
				}
			case "short", "deflate-short", "brotli":
				checkServiceError(t, err, "Prowlarr returned invalid metadata.")
			case "oversize":
				checkServiceError(t, err, "The acquisition service response is too large.")
			}
		})
	}
}

func checkServiceError(t *testing.T, err error, message string) {
	t.Helper()
	var failure *api.Error
	if !errors.As(err, &failure) || failure.Status != 502 || failure.Message != message {
		t.Fatalf("received %v, want 502 %s", err, message)
	}
}

func TestServiceClientsClassifyShortAndUnsolicitedBrotliReplies(t *testing.T) {
	for _, mode := range []string{"short", "brotli"} {
		t.Run(mode, func(t *testing.T) {
			unreadable := func(w http.ResponseWriter, r *http.Request) {
				checkServiceEncodings(t, r)
				if r.URL.Path == "/api/v2/auth/login" {
					w.Header().Set("Set-Cookie", "SID=fixture")
					fmt.Fprint(w, "Ok.")
					return
				}
				if mode == "short" {
					w.Header().Set("Content-Length", "64")
				} else {
					w.Header().Set("Content-Encoding", "br")
				}
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprint(w, `{"body":"unreadable"}`)
			}
			server := httptest.NewServer(http.HandlerFunc(unreadable))
			defer server.Close()
			base, err := canonicalServiceBase(server.URL, false)
			if err != nil {
				t.Fatal(err)
			}
			client := acquisitionHTTPClient()
			defer client.CloseIdleConnections()
			d := newCompletedDownloader(nodeenv.CompletedDownloader{})
			defer d.client.CloseIdleConnections()
			ctx := t.Context()
			_, err = d.qbJSON(ctx, downloadEndpoint{address: server.URL + "/"}, "torrents/info")
			checkServiceError(t, err, "qBittorrent returned invalid metadata.")
			_, err = d.transmissionRPC(ctx, downloadEndpoint{address: server.URL + "/rpc"}, "session_get", nil, 4096)
			checkServiceError(t, err, downloadTransmissionInvalid)
			_, _, err = d.delugeExchange(ctx, downloadEndpoint{address: server.URL + "/json"}, "web.connected", nil, "", 4096)
			checkServiceError(t, err, downloadDelugeInvalid)

			keyFile := filepath.Join(t.TempDir(), "key")
			if err := os.WriteFile(keyFile, []byte(newID()), 0600); err != nil {
				t.Fatal(err)
			}
			arr := arrHTTP{client}
			_, err = arr.read(ctx, arrTarget{app: "sonarr", keyFile: keyFile, base: base}, "system/status", arrAny)
			checkServiceError(t, err, "Sonarr returned an unexpected answer.")
			_, err = (&arrRoutes{http: arr}).fetchSeerr(ctx, arrSeerrConfig{base: base}, "settings/public", "", 4096)
			checkServiceError(t, err, seerrUnexpected)

			jellyfin := jellyfinMetadataConfig{base: base, client: client}
			_, err = jellyfin.getJSON(ctx, "Items")
			checkServiceError(t, err, jellyfinMetadataUnreachable)
			claim := verifyPendingSourceCredential(ctx, jellyfin, sourceActivation{name: "Viewer"}, "fixture")
			checkServiceError(t, claim, sourceClaimUnavailable)

			tmdb := metadataFake(t, unreadable)
			_, err = tmdb.fetch(ctx, "movie/1")
			checkServiceError(t, err, tmdbUnreachable)

			worker := DeliveryWorker{
				config: delivery.Config{URL: server.URL, Transport: "ntfy", Topic: "fixture", TimeoutMs: 2000},
				client: client,
			}
			outcome, err := worker.attempt(ctx, &claimedDelivery{})
			if err != nil || outcome == nil || outcome.kind != "retry" || outcome.outcome != outcomeUnconfirmed {
				t.Fatalf("ntfy acknowledgement: %+v, %v", outcome, err)
			}
		})
	}
}
