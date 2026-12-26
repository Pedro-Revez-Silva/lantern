package routes

import (
	"bytes"
	cryptorand "crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"lantern/internal/api"
)

func stringPointer(value string) *string {
	return &value
}

type appleTicketBody struct {
	BuildNumber  int    `json:"buildNumber"`
	SHA256       string `json:"sha256"`
	ManifestPath string `json:"manifestPath"`
	ExpiresAt    int64  `json:"expiresAt"`
}

func appleTicketRequestBody(build int, digest string) string {
	return fmt.Sprintf(`{"buildNumber":%d,"sha256":"%s"}`, build, digest)
}

func replyAppleTicket(t *testing.T, f *appleFixture, cookieToken, profile, body string, headers ...[2]string) *httptest.ResponseRecorder {
	t.Helper()
	all := [][2]string{{"Content-Type", "application/json"}, {"X-Lantern-Request", "1"}, {"X-Lantern-Profile", profile}}
	all = append(all, headers...)
	return f.request(http.MethodPost, appleAppPath+"install-ticket", cookieToken, body, all...)
}

func decodeAppleTicket(t *testing.T, w *httptest.ResponseRecorder) appleTicketBody {
	t.Helper()
	var ticket appleTicketBody
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &ticket) != nil {
		t.Fatalf("ticket response: %d %s", w.Code, w.Body)
	}
	if w.Header().Get("Cache-Control") != appleAppCache || w.Header().Get("Referrer-Policy") != "no-referrer" ||
		w.Header().Get("Content-Type") != "application/json" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("ticket headers: %v", w.Header())
	}
	if ticket.BuildNumber != 9 || !strings.HasPrefix(ticket.ManifestPath, appleAppPath+"manifest/") || !strings.HasSuffix(ticket.ManifestPath, ".plist") {
		t.Fatalf("ticket body: %+v", ticket)
	}
	token := strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist")
	if _, ok := decodeAppleCapability(token); !ok {
		t.Fatalf("ticket token is not canonical: %q", token)
	}
	return ticket
}

func cookieFreeAppleRequest(t *testing.T, router *api.Router, method, target, host string, headers ...[2]string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, target, nil)
	request.Host = host
	for _, header := range headers {
		request.Header.Add(header[0], header[1])
	}
	recorder := httptest.NewRecorder()
	handler, ok := router.Claim(request)
	if !ok {
		t.Fatalf("no route for %s %s", method, target)
	}
	handler.ServeHTTP(recorder, request)
	return recorder
}

func parseManifestWithPython(t *testing.T, manifest []byte) (string, string) {
	t.Helper()
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Fatalf("python3 is required for this test: %v", err)
	}
	script := `import json,plistlib,sys
value = plistlib.loads(sys.stdin.buffer.read())
item = value["items"][0]
asset = item["assets"][0]
meta = item["metadata"]
assert asset["kind"] == "software-package"
assert meta["kind"] == "software"
assert meta["title"] == "Lantern"
print(json.dumps({"url": asset["url"], "bundle": meta["bundle-identifier"], "version": meta["bundle-version"]}))`
	command := exec.Command(python, "-c", script)
	command.Stdin = bytes.NewReader(manifest)
	output, err := command.Output()
	if err != nil {
		t.Fatalf("plistlib failed: %v", err)
	}
	var parsed struct {
		URL     string `json:"url"`
		Bundle  string `json:"bundle"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(output, &parsed); err != nil {
		t.Fatal(err)
	}
	return parsed.URL, parsed.Bundle + "|" + parsed.Version
}

func TestAppleInstallRoundTrip(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	beforeLastSeen := int64(0)
	if err := f.raw.QueryRow("SELECT last_seen_at FROM account_sessions WHERE id='session-owner'").Scan(&beforeLastSeen); err != nil {
		t.Fatal(err)
	}
	ticketRecorder := replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest))
	ticket := decodeAppleTicket(t, ticketRecorder)
	if ticket.SHA256 != digest || ticket.ExpiresAt != now+300000 {
		t.Fatalf("ticket: %+v", ticket)
	}
	token := strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist")
	downloadPath := appleAppPath + "download/" + token + "/9-" + digest + ".ipa"
	manifest := cookieFreeAppleRequest(t, f.router, http.MethodGet, ticket.ManifestPath, appleTestOrigin.Host)
	if manifest.Code != http.StatusOK || manifest.Header().Get("Content-Type") != "text/xml" ||
		manifest.Header().Get("Cache-Control") != appleAppCache || manifest.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("manifest: %d %v %s", manifest.Code, manifest.Header(), manifest.Body)
	}
	expectedURL := appleTestOriginString + downloadPath
	if !strings.Contains(manifest.Body.String(), "<key>url</key><string>"+expectedURL+"</string>") ||
		!strings.Contains(manifest.Body.String(), "<key>bundle-version</key><string>9</string>") ||
		!strings.Contains(manifest.Body.String(), "<key>bundle-identifier</key><string>local.lantern.apple</string>") {
		t.Fatalf("manifest content: %s", manifest.Body)
	}
	plistURL, metadata := parseManifestWithPython(t, manifest.Body.Bytes())
	if plistURL != expectedURL || metadata != "local.lantern.apple|9" {
		t.Fatalf("independent plist parse: %s %s", plistURL, metadata)
	}
	manifestHead := cookieFreeAppleRequest(t, f.router, http.MethodHead, ticket.ManifestPath, appleTestOrigin.Host)
	if manifestHead.Code != http.StatusOK || manifestHead.Body.Len() != 0 || manifestHead.Header().Get("Content-Type") != "text/xml" {
		t.Fatalf("manifest HEAD: %d %v %q", manifestHead.Code, manifestHead.Header(), manifestHead.Body)
	}
	etag := `"` + digest + `"`
	full := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host)
	if full.Code != http.StatusOK || full.Body.String() != appleTestData || full.Header().Get("Content-Type") != appleIPAType ||
		full.Header().Get("Content-Disposition") != "inline" || full.Header().Get("ETag") != etag ||
		full.Header().Get("Accept-Ranges") != "bytes" || full.Header().Get("Content-Length") != appleTestSize ||
		full.Header().Get("Cache-Control") != appleAppCache || full.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("download full: %d %v %q", full.Code, full.Header(), full.Body)
	}
	head := cookieFreeAppleRequest(t, f.router, http.MethodHead, downloadPath, appleTestOrigin.Host)
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Content-Length") != appleTestSize ||
		head.Header().Get("ETag") != etag || head.Header().Get("Content-Type") != appleIPAType ||
		head.Header().Get("Content-Disposition") != "inline" {
		t.Fatalf("download HEAD: %d %v %q", head.Code, head.Header(), head.Body)
	}
	ranged := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host,
		[2]string{"Range", "bytes=4-6"}, [2]string{"If-Range", etag})
	if ranged.Code != http.StatusPartialContent || ranged.Body.String() != appleTestData[4:7] ||
		ranged.Header().Get("Content-Range") != "bytes 4-6/"+appleTestSize || ranged.Header().Get("Content-Length") != "3" {
		t.Fatalf("download range: %d %v %q", ranged.Code, ranged.Header(), ranged.Body)
	}
	replay := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host)
	if replay.Code != http.StatusOK || replay.Body.String() != appleTestData {
		t.Fatalf("in-window replay: %d %q", replay.Code, replay.Body)
	}
	notModified := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host, [2]string{"If-None-Match", `"old", W/` + etag})
	if notModified.Code != http.StatusNotModified || notModified.Body.Len() != 0 || notModified.Header().Get("ETag") != etag ||
		notModified.Header().Get("Cache-Control") != appleAppCache || notModified.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("not modified: %d %v %q", notModified.Code, notModified.Header(), notModified.Body)
	}
	invalidRange := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host, [2]string{"Range", "bytes=" + appleTestSize + "-"})
	if invalidRange.Code != http.StatusRequestedRangeNotSatisfiable || invalidRange.Header().Get("Content-Range") != "bytes */"+appleTestSize ||
		invalidRange.Header().Get("Accept-Ranges") != "bytes" || invalidRange.Body.Len() != 0 {
		t.Fatalf("invalid range: %d %v %q", invalidRange.Code, invalidRange.Header(), invalidRange.Body)
	}
	staleIfRange := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host,
		[2]string{"Range", "bytes=2-4"}, [2]string{"If-Range", `"old"`})
	if staleIfRange.Code != http.StatusOK || staleIfRange.Body.String() != appleTestData {
		t.Fatalf("stale If-Range: %d %q", staleIfRange.Code, staleIfRange.Body)
	}
	afterLastSeen := int64(0)
	if err := f.raw.QueryRow("SELECT last_seen_at FROM account_sessions WHERE id='session-owner'").Scan(&afterLastSeen); err != nil {
		t.Fatal(err)
	}
	if afterLastSeen != beforeLastSeen {
		t.Fatalf("capability read touched last_seen_at: %d -> %d", beforeLastSeen, afterLastSeen)
	}
	uniform := `{"error":"Not found."}`
	invalidPaths := []string{
		appleAppPath + "manifest/" + token + ".plist?x=1",
		appleAppPath + "manifest/" + token + ".plist/",
		appleAppPath + "download/" + token + "/8-" + digest + ".ipa",
		appleAppPath + "download/" + token + "/9-" + digest + ".ipa?download=1",
		appleAppPath + "download/" + strings.Repeat("a", 43) + "/9-" + digest + ".ipa",
		appleAppPath + "download/" + token + "/9-" + digest + ".apk",
	}
	for _, target := range invalidPaths {
		method := http.MethodGet
		if strings.Contains(target, ".ipa?download=1") {
			method = http.MethodHead
		}
		w := cookieFreeAppleRequest(t, f.router, method, target, appleTestOrigin.Host)
		if w.Code != http.StatusNotFound || (method == http.MethodGet && w.Body.String() != uniform) ||
			(method == http.MethodHead && w.Body.Len() != 0) || strings.Contains(w.Body.String(), token) {
			t.Fatalf("invalid capability path %q: %d %q %v", target, w.Code, w.Body, w.Header())
		}
	}
	for _, target := range []string{ticket.ManifestPath, downloadPath} {
		w := cookieFreeAppleRequest(t, f.router, http.MethodGet, target, "evil.example")
		if w.Code != http.StatusNotFound || w.Body.String() != uniform || strings.Contains(w.Body.String(), token) {
			t.Fatalf("wrong origin %q: %d %q", target, w.Code, w.Body)
		}
	}
	for _, target := range []string{ticket.ManifestPath, downloadPath} {
		w := cookieFreeAppleRequest(t, f.router, http.MethodHead, target, appleTestOrigin.Host)
		if w.Code != http.StatusOK || w.Body.Len() != 0 {
			t.Fatalf("capability HEAD %q: %d %q", target, w.Code, w.Body)
		}
	}
}

func TestAppleTicketExpiresAtThreeHundredSeconds(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	ticket := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	token := strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist")
	downloadPath := appleAppPath + "download/" + token + "/9-" + digest + ".ipa"
	f.clock.Add(299 * time.Second)
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, ticket.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("manifest at 299 s: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host, [2]string{"Range", "bytes=0-4"}); w.Code != http.StatusPartialContent || w.Body.String() != appleTestData[:5] {
		t.Fatalf("download at 299 s: %d %q", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, ticket.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("manifest replay at 299 s: %d %s", w.Code, w.Body)
	}
	f.clock.Add(time.Second)
	for _, target := range []string{ticket.ManifestPath, downloadPath} {
		w := cookieFreeAppleRequest(t, f.router, http.MethodGet, target, appleTestOrigin.Host)
		if w.Code != http.StatusNotFound || w.Body.String() != `{"error":"Not found."}` {
			t.Fatalf("at 300 s %q: %d %q", target, w.Code, w.Body)
		}
	}
}

func TestAppleTicketBoundedByGrantExpiry(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	f.exec("UPDATE account_sessions SET expires_at=? WHERE id='session-owner'", now+120000)
	ticket := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	if ticket.ExpiresAt != now+120000 {
		t.Fatalf("ticket expiry not bounded by session grant: %d", ticket.ExpiresAt)
	}
	f.clock.Add(119 * time.Second)
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, ticket.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("before grant expiry: %d %s", w.Code, w.Body)
	}
	f.clock.Add(time.Second)
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, ticket.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
		t.Fatalf("at grant expiry: %d %s", w.Code, w.Body)
	}
}

func TestAppleTicketBoundedBySigningExpiry(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	fields := appleReleaseFields(appleTestData)
	fields["provisioningExpiresAt"] = time.UnixMilli(now + 90000).UTC().Format("2006-01-02T15:04:05Z")
	if err := f.app.Load(writeAppleRelease(t, fields, appleTestData)); err != nil {
		t.Fatal(err)
	}
	ticket := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	if ticket.ExpiresAt != now+90000 {
		t.Fatalf("ticket expiry not bounded by signing expiry: %d", ticket.ExpiresAt)
	}
	f.clock.Add(90000 * time.Millisecond)
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, ticket.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
		t.Fatalf("at signing expiry: %d %s", w.Code, w.Body)
	}
}

func TestAppleTicketInvalidation(t *testing.T) {
	digest := api.Digest(appleTestData)
	cases := map[string]func(t *testing.T, f *appleFixture) *httptest.ResponseRecorder{
		"profile switched": func(t *testing.T, f *appleFixture) *httptest.ResponseRecorder {
			f.exec("UPDATE devices SET active_profile_id='member' WHERE token=?", api.Digest(ownerToken))
			return nil
		},
		"profile disabled": func(t *testing.T, f *appleFixture) *httptest.ResponseRecorder {
			f.exec("UPDATE profiles SET disabled=1 WHERE id='owner'")
			return nil
		},
		"grant revoked": func(t *testing.T, f *appleFixture) *httptest.ResponseRecorder {
			f.exec("DELETE FROM account_sessions WHERE id='session-owner'")
			return nil
		},
		"device disconnected": func(t *testing.T, f *appleFixture) *httptest.ResponseRecorder {
			f.exec("DELETE FROM devices WHERE token=?", api.Digest(ownerToken))
			return nil
		},
		"account disabled": func(t *testing.T, f *appleFixture) *httptest.ResponseRecorder {
			f.exec("UPDATE accounts SET disabled=1 WHERE id='home'")
			return nil
		},
		"native device row removed": func(t *testing.T, f *appleFixture) *httptest.ResponseRecorder {
			f.exec("DELETE FROM native_devices WHERE device_token=?", api.Digest(appleNativeToken))
			return replyAppleTicket(t, f, "", "owner", appleTicketRequestBody(9, digest), [2]string{"Authorization", "LanternDevice " + appleNativeToken})
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := newAppleFixture(t, AppleOptions{})
			if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
				t.Fatal(err)
			}
			var ticket appleTicketBody
			if name == "native device row removed" {
				first := replyAppleTicket(t, f, "", "owner", appleTicketRequestBody(9, digest), [2]string{"Authorization", "LanternDevice " + appleNativeToken})
				ticket = decodeAppleTicket(t, first)
				f.exec("DELETE FROM native_devices WHERE device_token=?", api.Digest(appleNativeToken))
			} else {
				ticket = decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
				if mutate(t, f) != nil {
					t.Fatal("unexpected issuance in mutation")
				}
			}
			for _, target := range []string{ticket.ManifestPath, appleAppPath + "download/" + strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist") + "/9-" + digest + ".ipa"} {
				w := cookieFreeAppleRequest(t, f.router, http.MethodGet, target, appleTestOrigin.Host)
				if w.Code != http.StatusNotFound || w.Body.String() != `{"error":"Not found."}` || strings.Contains(w.Body.String(), strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist")) {
					t.Fatalf("invalidated ticket served %q: %d %q", target, w.Code, w.Body)
				}
			}
		})
	}
}

func TestAppleInstallRejectsMalformedRequests(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	validBody := appleTicketRequestBody(9, digest)
	fresh := func() string { return f.addDevice("owner", "home") }
	if w := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody,
		[2]string{"X-Lantern-Profile", "owner"}, [2]string{"X-Lantern-Request", "1"}, [2]string{"Origin", "https://evil.example"}); w.Code != http.StatusForbidden {
		t.Fatalf("cross origin token proposal: %d %s", w.Code, w.Body)
	}
	malformed := map[string]string{
		"empty":          "",
		"array":          "[]",
		"duplicate key":  fmt.Sprintf(`{"buildNumber":9,"buildNumber":9,"sha256":"%s"}`, digest),
		"unknown key":    fmt.Sprintf(`{"buildNumber":9,"sha256":"%s","extra":1}`, digest),
		"missing sha":    `{"buildNumber":9}`,
		"missing build":  fmt.Sprintf(`{"sha256":"%s"}`, digest),
		"fraction build": fmt.Sprintf(`{"buildNumber":9.0,"sha256":"%s"}`, digest),
		"exponent build": fmt.Sprintf(`{"buildNumber":9e0,"sha256":"%s"}`, digest),
		"string build":   fmt.Sprintf(`{"buildNumber":"9","sha256":"%s"}`, digest),
		"zero build":     fmt.Sprintf(`{"buildNumber":0,"sha256":"%s"}`, digest),
		"large build":    fmt.Sprintf(`{"buildNumber":10000,"sha256":"%s"}`, digest),
		"uppercase sha":  fmt.Sprintf(`{"buildNumber":9,"sha256":"%s"}`, strings.ToUpper(digest)),
		"short sha":      `{"buildNumber":9,"sha256":"abcd"}`,
		"trailing value": validBody + `{}`,
		"invalid UTF-8":  "{}\xff",
		"wrong fields":   `{"buildNumber":9,"sha256":"` + digest + `","profile":"owner"}`,
	}
	for name, body := range malformed {
		t.Run(name, func(t *testing.T) {
			w := replyAppleTicket(t, f, fresh(), "owner", body)
			if w.Code != http.StatusBadRequest || w.Body.String() != `{"error":"Check the fields and try again."}` || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("%s: %d %s %v", name, w.Code, w.Body, w.Header())
			}
		})
	}
	if w := replyAppleTicket(t, f, fresh(), "owner", strings.Repeat(" ", 513)); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("declared oversized body: %d %s", w.Code, w.Body)
	}
	request := httptest.NewRequest(http.MethodPost, appleAppPath+"install-ticket", strings.NewReader(strings.Repeat(" ", 513)))
	request.Host = appleTestOrigin.Host
	request.ContentLength = -1
	request.AddCookie(&http.Cookie{Name: "lantern_device", Value: fresh()})
	request.Header.Set("X-Lantern-Request", "1")
	request.Header.Set("X-Lantern-Profile", "owner")
	recorder := httptest.NewRecorder()
	handler, ok := f.router.Claim(request)
	if !ok {
		t.Fatal("install-ticket route not claimed")
	}
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("chunked oversized body: %d %s", recorder.Code, recorder.Body)
	}
	markerMissing := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody, [2]string{"X-Lantern-Profile", "owner"})
	if markerMissing.Code != http.StatusForbidden || !strings.Contains(markerMissing.Body.String(), "must originate from Lantern") {
		t.Fatalf("missing marker: %d %s", markerMissing.Code, markerMissing.Body)
	}
	profileMissing := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody, [2]string{"X-Lantern-Request", "1"})
	if profileMissing.Code != http.StatusBadRequest {
		t.Fatalf("missing profile header: %d %s", profileMissing.Code, profileMissing.Body)
	}
	profileQuery := f.request(http.MethodPost, appleAppPath+"install-ticket?profile=owner", fresh(), validBody, [2]string{"X-Lantern-Request", "1"})
	if profileQuery.Code != http.StatusNotFound || profileQuery.Body.String() != `{"error":"Not found."}` {
		t.Fatalf("profile query without header: %d %s", profileQuery.Code, profileQuery.Body)
	}
	profileWrong := replyAppleTicket(t, f, fresh(), "member", validBody)
	if profileWrong.Code != http.StatusConflict {
		t.Fatalf("wrong profile header: %d %s", profileWrong.Code, profileWrong.Body)
	}
	duplicateProfile := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody,
		[2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"}, [2]string{"X-Lantern-Profile", "owner"})
	if duplicateProfile.Code != http.StatusConflict {
		t.Fatalf("duplicate profile header: %d %s", duplicateProfile.Code, duplicateProfile.Body)
	}
	if w := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody,
		[2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"}, [2]string{"Host", "evil.example"}); w.Code != http.StatusNotFound {
		t.Fatalf("wrong origin issuance: %d %s", w.Code, w.Body)
	}
	for name, contentType := range map[string]string{
		"missing content type": "",
		"wrong content type":   "text/plain",
		"malformed parameter":  "application/json; charset",
	} {
		t.Run(name, func(t *testing.T) {
			headers := [][2]string{{"X-Lantern-Request", "1"}, {"X-Lantern-Profile", "owner"}}
			if contentType != "" {
				headers = append(headers, [2]string{"Content-Type", contentType})
			}
			w := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody, headers...)
			if w.Code != http.StatusBadRequest || w.Body.String() != `{"error":"Check the fields and try again."}` {
				t.Fatalf("%s: %d %s", name, w.Code, w.Body)
			}
		})
	}
	if w := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody,
		[2]string{"Content-Type", "application/json; charset=utf-8"}, [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusOK {
		t.Fatalf("json charset issuance: %d %s", w.Code, w.Body)
	}
	for _, target := range []string{appleAppPath + "install-ticket?x=1", appleAppPath + "install-ticket/"} {
		if w := f.request(http.MethodPost, target, fresh(), validBody, [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusNotFound {
			t.Fatalf("noncanonical issuance path %q: %d %s", target, w.Code, w.Body)
		}
	}
	if w := replyAppleTicket(t, f, appleDemoToken, "demo", validBody); w.Code != http.StatusForbidden {
		t.Fatalf("demo issuance: %d %s", w.Code, w.Body)
	}
	if w := replyAppleTicket(t, f, appleChoosyToken, "owner", validBody); w.Code != http.StatusUnauthorized {
		t.Fatalf("issuance before profile selection: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodPost, appleAppPath+"install-ticket", fresh(), validBody,
		[2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"}, [2]string{"X-Lantern-Profile", "member"}); w.Code != http.StatusConflict {
		t.Fatalf("conflicting profile headers: %d %s", w.Code, w.Body)
	}
	if w := replyAppleTicket(t, f, fresh(), "owner", validBody); w.Code != http.StatusOK {
		t.Fatalf("valid issuance after malformed cases: %d %s", w.Code, w.Body)
	}
}

func TestAppleInstallRateLimitAndStaleRelease(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	for range 6 {
		if w := replyAppleTicket(t, f, ownerToken, "owner", `{}`); w.Code != http.StatusBadRequest {
			t.Fatalf("malformed request before rate limit: %d %s", w.Code, w.Body)
		}
	}
	if w := replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)); w.Code != http.StatusTooManyRequests {
		t.Fatalf("rate limit: %d %s", w.Code, w.Body)
	}
	f2 := newAppleFixture(t, AppleOptions{})
	if err := f2.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	ticket := decodeAppleTicket(t, replyAppleTicket(t, f2, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	nextFields, nextData := appleBuild("adhoc", 10, "2026.12.10")
	if err := f2.app.Load(writeAppleRelease(t, nextFields, nextData)); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{ticket.ManifestPath, appleAppPath + "download/" + strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist") + "/9-" + digest + ".ipa"} {
		if w := cookieFreeAppleRequest(t, f2.router, http.MethodGet, target, appleTestOrigin.Host); w.Code != http.StatusNotFound {
			t.Fatalf("stale ticket served %q: %d %s", target, w.Code, w.Body)
		}
	}
	stale := replyAppleTicket(t, f2, ownerToken, "owner", appleTicketRequestBody(9, digest))
	if stale.Code != http.StatusConflict || !strings.Contains(stale.Body.String(), `"code":"apple-release-changed"`) || !strings.Contains(stale.Body.String(), "apple-release-changed") {
		t.Fatalf("stale metadata issuance: %d %s", stale.Code, stale.Body)
	}
	fresh := replyAppleTicket(t, f2, ownerToken, "owner", appleTicketRequestBody(10, api.Digest(nextData)))
	if fresh.Code != http.StatusOK {
		t.Fatalf("fresh metadata issuance: %d %s", fresh.Code, fresh.Body)
	}
	var freshTicket appleTicketBody
	if json.Unmarshal(fresh.Body.Bytes(), &freshTicket) != nil || freshTicket.BuildNumber != 10 {
		t.Fatalf("fresh ticket: %s", fresh.Body)
	}
}

func TestAppleInstallCapsAndRandomFailure(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	var tickets []appleTicketBody
	for range 4 {
		tickets = append(tickets, decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest))))
	}
	if w := replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)); w.Code != http.StatusTooManyRequests {
		t.Fatalf("per-device ticket cap: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, tickets[0].ManifestPath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("capacity evicted a live installation: %d %s", w.Code, w.Body)
	}
	password := `{"error":"Lantern is busy right now. Try again in a moment."}`
	failing := newAppleFixture(t, AppleOptions{Random: failingAppleReader{}})
	if err := failing.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	w := replyAppleTicket(t, failing, ownerToken, "owner", appleTicketRequestBody(9, digest))
	if w.Code != http.StatusServiceUnavailable || w.Body.String() != password || strings.Contains(w.Body.String(), "entropy") {
		t.Fatalf("random failure: %d %s", w.Code, w.Body)
	}
}

type failingAppleReader struct{}

func (failingAppleReader) Read([]byte) (int, error) {
	return 0, errors.New("entropy failed")
}

func TestAppleTicketStoreCapsAndConcurrency(t *testing.T) {
	clockNow := time.UnixMilli(now)
	clock := func() time.Time { return clockNow }
	store := newTicketStore(&appleRandom{reader: cryptorand.Reader}, clock)
	for i := range appleTicketMaxTotal {
		binding := installBinding{Device: fmt.Sprintf("%064x", i), GrantExpiresAtMs: clockNow.Add(time.Hour).UnixMilli()}
		if _, _, err := store.issue(binding, 0); err != nil {
			t.Fatalf("ticket %d: %v", i, err)
		}
	}
	if _, _, err := store.issue(installBinding{Device: "device-over", GrantExpiresAtMs: clockNow.Add(time.Hour).UnixMilli()}, 0); err == nil {
		t.Fatal("total ticket cap accepted another ticket")
	} else {
		var known *api.Error
		if !errors.As(err, &known) || known.Status != http.StatusTooManyRequests {
			t.Fatalf("total cap error: %v", err)
		}
	}
	concurrent := newTicketStore(&appleRandom{reader: cryptorand.Reader}, clock)
	var wait sync.WaitGroup
	for range 32 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			_, _, _ = concurrent.issue(installBinding{Device: "same-device", GrantExpiresAtMs: clockNow.Add(time.Hour).UnixMilli()}, 0)
		}()
	}
	wait.Wait()
	concurrent.mu.Lock()
	live := len(concurrent.entries)
	concurrent.mu.Unlock()
	if live != appleTicketMaxPerDevice {
		t.Fatalf("concurrent per-device cap left %d tickets", live)
	}
}

func TestAppleTicketStoreClockOrderingDoesNotEvictLiveTicket(t *testing.T) {
	clockNow := time.UnixMilli(now)
	current := clockNow
	store := newTicketStore(&appleRandom{reader: cryptorand.Reader}, func() time.Time { return current })
	grant := clockNow.Add(time.Hour).UnixMilli()
	current = clockNow.Add(time.Millisecond)
	first, _, err := store.issue(installBinding{Device: "device-one", GrantExpiresAtMs: grant}, 0)
	if err != nil {
		t.Fatal(err)
	}
	current = clockNow
	if _, _, err := store.issue(installBinding{Device: "device-two", GrantExpiresAtMs: grant}, 0); err != nil {
		t.Fatal(err)
	}
	current = clockNow.Add(2 * time.Millisecond)
	if _, ok := store.lookup(first); !ok {
		t.Fatal("a reordered earlier clock sample evicted a live ticket")
	}
}

func appleSessionRouter(t *testing.T, f *appleFixture) *api.Router {
	t.Helper()
	h := sessions{}
	sessionRoutes := []api.Route{
		{Group: "profile-selection", Method: http.MethodPost, Path: "profiles/select", Access: api.DeviceAccess, Tables: identityTables, Handle: h.selectProfile},
		{Group: "profile-selection", Method: http.MethodPost, Path: "profiles/clear", Access: api.DeviceAccess, Tables: identityTables, Handle: h.clearProfile},
	}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, append(f.app.Routes(), sessionRoutes...), api.Selection{Groups: []string{AppleAppGroup, "profile-selection"}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	return router
}

func TestAppleTicketPermanentlyInvalidatedByProfileSwitchAndClear(t *testing.T) {
	for _, test := range []struct {
		name    string
		actions func(t *testing.T, f *appleFixture, router *api.Router)
	}{
		{
			name: "switch away and back",
			actions: func(t *testing.T, f *appleFixture, router *api.Router) {
				for _, profile := range []string{"member", "owner"} {
					w := f.requestWithRouter(router, http.MethodPost, "/api/profiles/select", ownerToken, fmt.Sprintf(`{"profileId":"%s"}`, profile),
						[2]string{"Content-Type", "application/json"}, [2]string{"X-Lantern-Request", "1"})
					if w.Code != http.StatusOK {
						t.Fatalf("select %s: %d %s", profile, w.Code, w.Body)
					}
				}
			},
		},
		{
			name: "clear and reselect",
			actions: func(t *testing.T, f *appleFixture, router *api.Router) {
				w := f.requestWithRouter(router, http.MethodPost, "/api/profiles/clear", ownerToken, `{}`,
					[2]string{"Content-Type", "application/json"}, [2]string{"X-Lantern-Request", "1"})
				if w.Code != http.StatusOK {
					t.Fatalf("clear: %d %s", w.Code, w.Body)
				}
				w = f.requestWithRouter(router, http.MethodPost, "/api/profiles/select", ownerToken, `{"profileId":"owner"}`,
					[2]string{"Content-Type", "application/json"}, [2]string{"X-Lantern-Request", "1"})
				if w.Code != http.StatusOK {
					t.Fatalf("reselect: %d %s", w.Code, w.Body)
				}
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			digest := api.Digest(appleTestData)
			f := newAppleFixture(t, AppleOptions{})
			if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
				t.Fatal(err)
			}
			ticket := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
			router := appleSessionRouter(t, f)
			test.actions(t, f, router)
			token := strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist")
			for _, target := range []string{ticket.ManifestPath, appleAppPath + "download/" + token + "/9-" + digest + ".ipa"} {
				w := cookieFreeAppleRequest(t, router, http.MethodGet, target, appleTestOrigin.Host)
				if w.Code != http.StatusNotFound || w.Body.String() != `{"error":"Not found."}` {
					t.Fatalf("ticket survived profile change %q: %d %s", target, w.Code, w.Body)
				}
			}
			fresh := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
			if w := cookieFreeAppleRequest(t, router, http.MethodGet, fresh.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusOK {
				t.Fatalf("fresh ticket after reselection: %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestAppleTicketStreamAbortsWhenPackageChanges(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	dir := writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)
	if err := f.app.Load(dir); err != nil {
		t.Fatal(err)
	}
	ticket := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	token := strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist")
	request := httptest.NewRequest(http.MethodGet, appleAppPath+"download/"+token+"/9-"+digest+".ipa", nil)
	request.Host = appleTestOrigin.Host
	handler, ok := f.router.Claim(request)
	if !ok {
		t.Fatal("ticket download route not claimed")
	}
	recorder := httptest.NewRecorder()
	writer := androidEditOnHeader{ResponseRecorder: recorder, edit: func() {
		ipa := filepath.Join(dir, "lantern.ipa")
		if err := os.WriteFile(ipa, []byte("0123456789abcde"), 0600); err != nil {
			t.Fatal(err)
		}
		mtime := time.Unix(f.app.identity.Mtim.Sec, f.app.identity.Mtim.Nsec)
		if err := os.Chtimes(ipa, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}}
	defer func() {
		if got := recover(); got != http.ErrAbortHandler || recorder.Code != http.StatusOK || recorder.Body.Len() != 0 {
			t.Fatalf("ticket download should abort before sending changed bytes: panic=%v status=%d body=%q", got, recorder.Code, recorder.Body.String())
		}
	}()
	handler.ServeHTTP(writer, request)
}

func TestAppleManifestPlistParsesWithPython(t *testing.T) {
	release, err := buildAppleRelease(appleReleaseFile{
		SchemaVersion: 1, BundleID: appleBundleID, BuildNumber: 9, VersionName: "2026.12.9", SHA256: api.Digest(appleTestData),
		SizeBytes: int64(len(appleTestData)), MinOSVersion: "17.0", HomeServer: appleTestOriginString,
		DistributionKind: "adhoc", PublishedAt: appleTestPublishedAt, ProvisioningExpiresAt: stringPointer(appleTestProvisioning),
	}, AppleOptions{PublicOrigin: appleTestOrigin})
	if err != nil {
		t.Fatal(err)
	}
	token := "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"
	manifest := encodeManifest(appleTestOriginString, token, release)
	url, metadata := parseManifestWithPython(t, manifest)
	if url != appleTestOriginString+appleAppPath+"download/"+token+"/9-"+release.SHA256+".ipa" || metadata != "local.lantern.apple|9" {
		t.Fatalf("parsed manifest %s %s", url, metadata)
	}
}

func appleTicketTargets(ticket appleTicketBody, digest string) []string {
	token := strings.TrimSuffix(strings.TrimPrefix(ticket.ManifestPath, appleAppPath+"manifest/"), ".plist")
	return []string{ticket.ManifestPath, appleAppPath + "download/" + token + "/9-" + digest + ".ipa"}
}

func TestAppleTicketSurvivesSelectionWritesThatDoNotCommit(t *testing.T) {
	digest := api.Digest(appleTestData)
	f := newAppleFixture(t, AppleOptions{})
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	ticket := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	router := appleSessionRouter(t, f)
	device := api.Digest(ownerToken)
	refused := errors.New("refused")
	err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
		for _, profile := range []any{"member", nil, "owner"} {
			if _, err := b.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", profile, device); err != nil {
				return err
			}
			b.SelectionChanged(api.SelectionChange{Device: device, Profile: "owner", Account: "home"})
		}
		return refused
	})
	if !errors.Is(err, refused) {
		t.Fatalf("rolled back write: %v", err)
	}
	w := f.requestWithRouter(router, http.MethodPost, "/api/profiles/select", ownerToken, `{"profileId":"missing"}`,
		[2]string{"Content-Type", "application/json"}, [2]string{"X-Lantern-Request", "1"})
	if w.Code != http.StatusForbidden {
		t.Fatalf("refused selection: %d %s", w.Code, w.Body)
	}
	var active string
	if err := f.raw.QueryRow("SELECT active_profile_id FROM devices WHERE token=?", device).Scan(&active); err != nil || active != "owner" {
		t.Fatalf("selection after refused writes: %q %v", active, err)
	}
	for _, target := range appleTicketTargets(ticket, digest) {
		if w := cookieFreeAppleRequest(t, router, http.MethodGet, target, appleTestOrigin.Host); w.Code != http.StatusOK {
			t.Fatalf("an uncommitted selection write invalidated %q: %d %s", target, w.Code, w.Body)
		}
	}
	err = f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
		if _, err := b.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", "owner", device); err != nil {
			return err
		}
		b.SelectionChanged(api.SelectionChange{Device: device})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range appleTicketTargets(ticket, digest) {
		if w := cookieFreeAppleRequest(t, router, http.MethodGet, target, appleTestOrigin.Host); w.Code != http.StatusNotFound {
			t.Fatalf("a committed selection write kept %q: %d %s", target, w.Code, w.Body)
		}
	}
}

func TestAppleTicketInvalidatedByProfileAndHouseholdChanges(t *testing.T) {
	digest := api.Digest(appleTestData)
	for name, change := range map[string]api.SelectionChange{
		"profile":   {Profile: "owner"},
		"household": {Account: "home"},
		"device":    {Device: api.Digest(ownerToken)},
	} {
		t.Run(name, func(t *testing.T) {
			f := newAppleFixture(t, AppleOptions{})
			if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
				t.Fatal(err)
			}
			ticket := decodeAppleTicket(t, replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest)))
			other := decodeAppleTicket(t, replyAppleTicket(t, f, appleOtherToken, "other-profile", appleTicketRequestBody(9, digest)))
			if err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
				b.SelectionChanged(change)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, ticket.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
				t.Fatalf("ticket survived a %s change: %d %s", name, w.Code, w.Body)
			}
			if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, other.ManifestPath, appleTestOrigin.Host); w.Code != http.StatusOK {
				t.Fatalf("an unrelated ticket was invalidated by a %s change: %d %s", name, w.Code, w.Body)
			}
		})
	}
}

func TestAppleTicketStoreInvalidationKeepsNoPerDeviceState(t *testing.T) {
	clockNow := time.UnixMilli(now)
	store := newTicketStore(&appleRandom{reader: cryptorand.Reader}, func() time.Time { return clockNow })
	grant := clockNow.Add(time.Hour).UnixMilli()
	for i := range 100000 {
		store.invalidate(api.SelectionChange{Device: fmt.Sprintf("%064x", i)})
	}
	store.invalidate(api.SelectionChange{})
	if len(store.entries) != 0 || store.selectionEpoch() != 100000 {
		t.Fatalf("invalidation kept state: %d entries at epoch %d", len(store.entries), store.selectionEpoch())
	}
	stale := store.selectionEpoch()
	kept, _, err := store.issue(installBinding{Device: "device-one", ProfileID: "one", AccountID: "home", GrantExpiresAtMs: grant}, stale)
	if err != nil {
		t.Fatal(err)
	}
	dropped, _, err := store.issue(installBinding{Device: "device-two", ProfileID: "two", AccountID: "home", GrantExpiresAtMs: grant}, stale)
	if err != nil {
		t.Fatal(err)
	}
	store.invalidate(api.SelectionChange{Device: "device-two"})
	if _, ok := store.lookup(dropped); ok {
		t.Fatal("the switching device kept its ticket")
	}
	if _, ok := store.lookup(kept); !ok {
		t.Fatal("another device lost its ticket")
	}
	if _, _, err := store.issue(installBinding{Device: "device-two", GrantExpiresAtMs: grant}, stale); !errors.Is(err, errAppleSelectionMoved) {
		t.Fatalf("a ticket authorized before the selection moved was issued: %v", err)
	}
	if _, _, err := store.issue(installBinding{Device: "device-two", GrantExpiresAtMs: grant}, store.selectionEpoch()); err != nil {
		t.Fatal(err)
	}
}

func TestAppleOTAStaysOffWhileNodeCanChangeSelections(t *testing.T) {
	digest := api.Digest(appleTestData)
	f := newAppleFixtureOwning(t, AppleOptions{SourceStateDir: filepath.Join(t.TempDir(), "state")}, false)
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	router := appleSessionRouter(t, f)
	meta := f.requestWithRouter(router, http.MethodGet, appleAppPath+"release", ownerToken, "")
	if meta.Code != http.StatusOK || !strings.Contains(meta.Body.String(), `"manifestPath":null`) ||
		!strings.Contains(meta.Body.String(), `"ipaPath":"`+appleAppPath+"9-"+digest+`.ipa"`) {
		t.Fatalf("release metadata without selection ownership: %d %s", meta.Code, meta.Body)
	}
	for attempt := range 2 {
		w := f.requestWithRouter(router, http.MethodPost, appleAppPath+"install-ticket", ownerToken, appleTicketRequestBody(9, digest),
			[2]string{"Content-Type", "application/json"}, [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"})
		if w.Code != http.StatusNotFound || w.Body.String() != `{"error":"Not found."}` {
			t.Fatalf("install ticket %d without selection ownership: %d %s", attempt, w.Code, w.Body)
		}
	}
	planted, _, err := f.app.tickets.issue(installBinding{
		Device: api.Digest(ownerToken), AccountID: "home", ProfileID: "owner", SessionID: "session-owner",
		Origin: appleTestOriginString, Mode: "adhoc", BuildNumber: 9, SHA256: digest, GrantExpiresAtMs: now + 60000,
	}, f.app.tickets.selectionEpoch())
	if err != nil {
		t.Fatal(err)
	}
	for _, profile := range []string{"member", "owner"} {
		f.exec("UPDATE devices SET active_profile_id=? WHERE token=?", profile, api.Digest(ownerToken))
	}
	for _, target := range []string{appleAppPath + "manifest/" + planted + ".plist", appleAppPath + "download/" + planted + "/9-" + digest + ".ipa"} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			w := cookieFreeAppleRequest(t, router, method, target, appleTestOrigin.Host)
			if w.Code != http.StatusNotFound || (method == http.MethodGet && w.Body.String() != `{"error":"Not found."}`) {
				t.Fatalf("%s %s served without selection ownership: %d %s", method, target, w.Code, w.Body)
			}
		}
	}
	if w := f.requestWithRouter(router, http.MethodGet, appleAppPath+"9-"+digest+".ipa", ownerToken, ""); w.Code != http.StatusOK || w.Body.String() != appleTestData {
		t.Fatalf("authenticated download without selection ownership: %d", w.Code)
	}
	if err := f.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	grant := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, api.Digest(appleSideloadData))))
	source := cookieFreeAppleRequest(t, router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host)
	_, _, downloadPath := parseAppleFeed(t, source)
	if w := cookieFreeAppleRequest(t, router, http.MethodGet, downloadPath, appleTestOrigin.Host); w.Code != http.StatusOK || w.Body.String() != appleSideloadData {
		t.Fatalf("store download without selection ownership: %d", w.Code)
	}
}

func TestAppleTicketEntriesExpireAtTheGrantAndWithoutOne(t *testing.T) {
	issued := time.UnixMilli(now)
	if (ticketEntry{issued: issued, grantExpiresAtMs: now + 1}).expired(issued) {
		t.Fatal("a ticket expired before its grant")
	}
	if !(ticketEntry{issued: issued, grantExpiresAtMs: now + 1}).expired(issued.Add(time.Millisecond)) {
		t.Fatal("a ticket outlived its grant")
	}
	if !(ticketEntry{issued: time.UnixMilli(-5), grantExpiresAtMs: 0}).expired(time.UnixMilli(-5)) {
		t.Fatal("a ticket without a grant was live")
	}
	if !(ticketEntry{issued: issued, grantExpiresAtMs: now + appleTicketTTL.Milliseconds()*2}).expired(issued.Add(appleTicketTTL)) {
		t.Fatal("a ticket outlived its own lifetime")
	}
}

func TestSelectionListenersAreNotCalledForAnEmptyChange(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	recorder := recordSelections(f.kernel)
	if err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
		b.SelectionChanged(api.SelectionChange{})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if seen := recorder.seen(); len(seen) != 0 {
		t.Fatalf("an empty change notified %+v", seen)
	}
	if err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
		b.SelectionChanged(api.SelectionChange{Profile: "owner"})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if seen := recorder.seen(); len(seen) != 1 || seen[0] != (api.SelectionChange{Profile: "owner"}) {
		t.Fatalf("a profile change notified %+v", seen)
	}
}
