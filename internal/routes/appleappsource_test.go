package routes

import (
	"bytes"
	cryptorand "crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
)

type appleGrantResponse struct {
	ID          string `json:"id"`
	SourcePath  string `json:"sourcePath"`
	ExpiresAt   int64  `json:"expiresAt"`
	BuildNumber int    `json:"buildNumber"`
	SHA256      string `json:"sha256"`
}

type appleGrantListResponse struct {
	Items []struct {
		ID        string `json:"id"`
		CreatedAt int64  `json:"createdAt"`
		ExpiresAt int64  `json:"expiresAt"`
	} `json:"items"`
}

type appleFeedTest struct {
	Name       string `json:"name"`
	Identifier string `json:"identifier"`
	Apps       []struct {
		Name                 string `json:"name"`
		BundleIdentifier     string `json:"bundleIdentifier"`
		DeveloperName        string `json:"developerName"`
		LocalizedDescription string `json:"localizedDescription"`
		IconURL              string `json:"iconURL"`
		TintColor            string `json:"tintColor"`
		AppPermissions       struct {
			Entitlements []string          `json:"entitlements"`
			Privacy      map[string]string `json:"privacy"`
		} `json:"appPermissions"`
		Versions []struct {
			Version      string `json:"version"`
			Date         string `json:"date"`
			Size         int64  `json:"size"`
			MinOSVersion string `json:"minOSVersion"`
			DownloadURL  string `json:"downloadURL"`
		} `json:"versions"`
	} `json:"apps"`
	News []any `json:"news"`
}

func replyAppleGrant(t *testing.T, f *appleFixture, router *api.Router, cookieToken, profile, body string, headers ...[2]string) *httptest.ResponseRecorder {
	t.Helper()
	all := [][2]string{{"Content-Type", "application/json"}, {"X-Lantern-Request", "1"}, {"X-Lantern-Profile", profile}}
	all = append(all, headers...)
	if router == nil {
		router = f.router
	}
	return f.requestWithRouter(router, http.MethodPost, appleAppPath+"altstore-grants", cookieToken, body, all...)
}

func decodeAppleGrant(t *testing.T, w *httptest.ResponseRecorder) appleGrantResponse {
	t.Helper()
	var grant appleGrantResponse
	if w.Code != http.StatusCreated || json.Unmarshal(w.Body.Bytes(), &grant) != nil {
		t.Fatalf("grant response: %d %s", w.Code, w.Body)
	}
	if w.Header().Get("Cache-Control") != appleAppCache || w.Header().Get("Referrer-Policy") != "no-referrer" ||
		w.Header().Get("Content-Type") != "application/json" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("grant headers: %v", w.Header())
	}
	if len(grant.ID) != 32 || strings.Trim(grant.ID, "0123456789abcdef") != "" ||
		!strings.HasPrefix(grant.SourcePath, appleAppPath+"altstore/") || !strings.HasSuffix(grant.SourcePath, ".json") {
		t.Fatalf("grant shape: %+v", grant)
	}
	secret := strings.TrimSuffix(strings.TrimPrefix(grant.SourcePath, appleAppPath+"altstore/"), ".json")
	if _, ok := decodeAppleCapability(secret); !ok {
		t.Fatalf("grant secret is not canonical: %q", secret)
	}
	return grant
}

func parseAppleFeed(t *testing.T, w *httptest.ResponseRecorder) (appleFeedTest, string, string) {
	t.Helper()
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != appleAppCache || w.Header().Get("Referrer-Policy") != "no-referrer" ||
		w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("feed response: %d %v %s", w.Code, w.Header(), w.Body)
	}
	var feed appleFeedTest
	if err := json.Unmarshal(w.Body.Bytes(), &feed); err != nil {
		t.Fatalf("feed JSON: %v %s", err, w.Body)
	}
	if feed.Name != "Lantern" || len(feed.Apps) != 1 || len(feed.Apps[0].Versions) != 1 || feed.News == nil || len(feed.News) != 0 {
		t.Fatalf("feed shape: %s", w.Body)
	}
	if strings.Contains(w.Body.String(), `"marketplaceID"`) || strings.Contains(w.Body.String(), `"buildVersion"`) || !strings.Contains(w.Body.String(), `"news":[]`) {
		t.Fatalf("feed fields: %s", w.Body)
	}
	app := feed.Apps[0]
	if app.Name != "Lantern" || app.BundleIdentifier != appleBundleID || app.DeveloperName != "Lantern" ||
		app.LocalizedDescription != sourceDescription || app.IconURL != appleTestOriginString+"/lantern-app-icon.png" ||
		app.TintColor != "EDBC75" {
		t.Fatalf("feed app: %+v", app)
	}
	if app.AppPermissions.Entitlements == nil || len(app.AppPermissions.Entitlements) != 0 ||
		app.AppPermissions.Privacy["NSLocalNetworkUsageDescription"] == "" {
		t.Fatalf("feed permissions: %+v", app.AppPermissions)
	}
	version := app.Versions[0]
	if version.Version == "" || version.Date == "" || version.Size <= 0 || version.MinOSVersion == "" {
		t.Fatalf("feed version: %+v", version)
	}
	prefix := appleTestOriginString + appleAppPath + "altstore/download/"
	if !strings.HasPrefix(version.DownloadURL, prefix) {
		t.Fatalf("feed download URL: %s", version.DownloadURL)
	}
	rest := strings.TrimPrefix(version.DownloadURL, prefix)
	proof, file, found := strings.Cut(rest, "/")
	if !found || !strings.HasSuffix(file, ".ipa") {
		t.Fatalf("feed download path: %s", version.DownloadURL)
	}
	return feed, proof, strings.TrimPrefix(version.DownloadURL, appleTestOriginString)
}

func TestAppleAltStoreRoundTrip(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	digest := api.Digest(appleSideloadData)
	releaseDir := writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)
	if err := f.app.Load(releaseDir); err != nil {
		t.Fatal(err)
	}
	meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	var release appleRelease
	if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &release) != nil ||
		release.DistributionKind != "sideload" || release.ManifestPath != nil ||
		release.AltstoreSourcePath == nil || *release.AltstoreSourcePath != appleAltstoreTemplate {
		t.Fatalf("sideload metadata: %d %s", meta.Code, meta.Body)
	}
	ticket := replyAppleTicket(t, f, ownerToken, "owner", appleTicketRequestBody(9, digest))
	if ticket.Code != http.StatusConflict || !strings.Contains(ticket.Body.String(), "apple-release-changed") {
		t.Fatalf("install ticket on sideload release: %d %s", ticket.Code, ticket.Body)
	}
	grant := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	if grant.BuildNumber != 9 || grant.SHA256 != digest || grant.ExpiresAt != appleSessionExpires {
		t.Fatalf("grant expiry/body: %+v", grant)
	}
	secret := strings.TrimSuffix(strings.TrimPrefix(grant.SourcePath, appleAppPath+"altstore/"), ".json")
	source := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host)
	feed, proof, downloadPath := parseAppleFeed(t, source)
	if size := feed.Apps[0].Versions[0].Size; size != int64(len(appleSideloadData)) {
		t.Fatalf("feed size: %d", size)
	}
	if feed.Identifier != sourceIdentifier(appleTestOriginString) || feed.Identifier != "local.lantern.source."+hex.EncodeToString(func() []byte { sum := sha256.Sum256([]byte(appleTestOriginString)); return sum[:8] }()) {
		t.Fatalf("feed identifier: %s", feed.Identifier)
	}
	firstVersion := feed.Apps[0].Versions[0]
	if firstVersion.Version != "2026.12.9" || firstVersion.Date != "2026-11-17T00:00:00Z" || firstVersion.MinOSVersion != "17.0" {
		t.Fatalf("initial feed version: %+v", firstVersion)
	}
	if strings.Contains(source.Body.String(), secret) {
		t.Fatal("source feed exposed the subscription secret")
	}
	proofID, proofSignature, ok := strings.Cut(proof, ".")
	if !ok || proofID != grant.ID || !appleGrantID.MatchString(proofID) {
		t.Fatalf("proof shape: %q", proof)
	}
	if _, ok := decodeAppleCapability(proofSignature); !ok {
		t.Fatalf("proof signature is not canonical: %q", proofSignature)
	}
	sourceHead := cookieFreeAppleRequest(t, f.router, http.MethodHead, grant.SourcePath, appleTestOrigin.Host)
	if sourceHead.Code != http.StatusOK || sourceHead.Body.Len() != 0 || sourceHead.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("source HEAD: %d %v %q", sourceHead.Code, sourceHead.Header(), sourceHead.Body)
	}
	etag := `"` + digest + `"`
	full := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host)
	if full.Code != http.StatusOK || full.Body.String() != appleSideloadData || full.Header().Get("Content-Type") != appleIPAType ||
		full.Header().Get("Content-Disposition") != "inline" || full.Header().Get("ETag") != etag || full.Header().Get("Content-Length") != appleSideloadSize ||
		full.Header().Get("Cache-Control") != appleAppCache || full.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("store download full: %d %v %q", full.Code, full.Header(), full.Body)
	}
	head := cookieFreeAppleRequest(t, f.router, http.MethodHead, downloadPath, appleTestOrigin.Host)
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Content-Length") != appleSideloadSize || head.Header().Get("ETag") != etag {
		t.Fatalf("store download HEAD: %d %v %q", head.Code, head.Header(), head.Body)
	}
	ranged := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host, [2]string{"Range", "bytes=4-6"}, [2]string{"If-Range", etag})
	if ranged.Code != http.StatusPartialContent || ranged.Body.String() != appleSideloadData[4:7] || ranged.Header().Get("Content-Range") != "bytes 4-6/"+appleSideloadSize {
		t.Fatalf("store download range: %d %v %q", ranged.Code, ranged.Header(), ranged.Body)
	}
	notModified := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host, [2]string{"If-None-Match", etag})
	if notModified.Code != http.StatusNotModified || notModified.Body.Len() != 0 {
		t.Fatalf("store not modified: %d %q", notModified.Code, notModified.Body)
	}
	invalidRange := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host, [2]string{"Range", "bytes=" + appleSideloadSize + "-"})
	if invalidRange.Code != http.StatusRequestedRangeNotSatisfiable || invalidRange.Header().Get("Content-Range") != "bytes */"+appleSideloadSize {
		t.Fatalf("store invalid range: %d %v", invalidRange.Code, invalidRange.Header())
	}
	staleRange := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host, [2]string{"Range", "bytes=0-4"}, [2]string{"If-Range", `"old"`})
	if staleRange.Code != http.StatusOK || staleRange.Body.String() != appleSideloadData {
		t.Fatalf("store stale If-Range: %d %q", staleRange.Code, staleRange.Body)
	}
	otaToken := strings.Repeat("A", 43)
	otaProof := appleAppPath + "altstore/download/" + otaToken + "/9-" + digest + ".ipa"
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, otaProof, appleTestOrigin.Host); w.Code != http.StatusNotFound || w.Body.String() != `{"error":"Not found."}` {
		t.Fatalf("OTA token accepted for store download: %d %s", w.Code, w.Body)
	}
	for _, bad := range []string{
		grant.SourcePath + "?x=1",
		grant.SourcePath + "/",
		appleAppPath + "altstore/" + strings.Repeat("A", 43) + ".json",
		downloadPath + "?download=1",
		appleAppPath + "altstore/download/" + proof + "/10-" + digest + ".ipa",
		appleAppPath + "altstore/download/" + proof + ".extra/9-" + digest + ".ipa",
	} {
		if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, bad, appleTestOrigin.Host); w.Code != http.StatusNotFound || strings.Contains(w.Body.String(), secret) {
			t.Fatalf("invalid store path %q: %d %s", bad, w.Code, w.Body)
		}
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, "evil.example"); w.Code != http.StatusNotFound {
		t.Fatalf("store wrong origin: %d %s", w.Code, w.Body)
	}
	list := f.request(http.MethodGet, appleAppPath+"altstore-grants", ownerToken, "", [2]string{"X-Lantern-Profile", "owner"})
	var listed appleGrantListResponse
	if list.Code != http.StatusOK || json.Unmarshal(list.Body.Bytes(), &listed) != nil || len(listed.Items) != 1 ||
		listed.Items[0].ID != grant.ID || listed.Items[0].CreatedAt != now || listed.Items[0].ExpiresAt != grant.ExpiresAt ||
		strings.Contains(list.Body.String(), secret) {
		t.Fatalf("grant list: %d %s", list.Code, list.Body)
	}
	if strings.Contains(list.Body.String(), "secret") || strings.Contains(list.Body.String(), secret) {
		t.Fatalf("grant list exposed a secret: %s", list.Body)
	}
	extraDevice := f.addDevice("owner", "home")
	if w := f.request(http.MethodGet, appleAppPath+"altstore-grants", extraDevice, "", [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusOK {
		t.Fatalf("grant list across devices: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"altstore-grants", appleOtherToken, "", [2]string{"X-Lantern-Profile", "other-profile"}); w.Code != http.StatusOK ||
		!strings.Contains(w.Body.String(), `"items":[]`) {
		t.Fatalf("foreign account list: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodDelete, appleAppPath+"altstore-grants/"+grant.ID, appleOtherToken, "", [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "other-profile"}); w.Code != http.StatusNotFound {
		t.Fatalf("foreign account revoke: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("foreign revoke broke owner source: %d %s", w.Code, w.Body)
	}
	entries, err := os.ReadDir(stateDir)
	if err != nil || len(entries) != 2 {
		t.Fatalf("state files: %v %v", entries, err)
	}
	dirInfo, err := os.Stat(stateDir)
	if err != nil || dirInfo.Mode().Perm() != 0700 {
		t.Fatalf("state directory mode: %v %v", dirInfo, err)
	}
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 {
			t.Fatalf("state symlink: %s", entry.Name())
		}
		info, err := entry.Info()
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("state file mode %s: %v %v", entry.Name(), info, err)
		}
		raw, err := os.ReadFile(filepath.Join(stateDir, entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), secret) {
			t.Fatalf("state file %s contains the subscription secret", entry.Name())
		}
		if entry.Name() == sourceKeyFile && (len(raw) != 64 || !appleSHA256.MatchString(string(raw))) {
			t.Fatalf("key file malformed: %q", raw)
		}
		if entry.Name() == sourceRegistryFile {
			secretDigest := sha256.Sum256([]byte(secret))
			if !strings.Contains(string(raw), hex.EncodeToString(secretDigest[:])) || !strings.Contains(string(raw), grant.ID) {
				t.Fatalf("registry missing hashed secret or id: %s", raw)
			}
		}
	}
	app2 := NewAppleApp(AppleOptions{Now: f.clock.Now, PublicOrigin: appleTestOrigin, SourceStateDir: stateDir})
	t.Cleanup(app2.Close)
	if err := app2.Load(releaseDir); err != nil {
		t.Fatal(err)
	}
	router2, disabled, err := api.NewRouter(t.Context(), f.kernel, app2.Routes(), api.Selection{Groups: []string{AppleAppGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	restarted := cookieFreeAppleRequest(t, router2, http.MethodGet, grant.SourcePath, appleTestOrigin.Host)
	_, _, restartedDownload := parseAppleFeed(t, restarted)
	if restartedDownload != downloadPath {
		t.Fatalf("restart changed source proof: %s != %s", restartedDownload, downloadPath)
	}
	if w := cookieFreeAppleRequest(t, router2, http.MethodGet, downloadPath, appleTestOrigin.Host); w.Code != http.StatusOK || w.Body.String() != appleSideloadData {
		t.Fatalf("pre-restart download failed: %d %s", w.Code, w.Body)
	}
	nextFields, nextData := appleBuild("sideload", 10, "2026.12.10")
	if err := app2.Load(writeAppleRelease(t, nextFields, nextData)); err != nil {
		t.Fatal(err)
	}
	if w := cookieFreeAppleRequest(t, router2, http.MethodGet, downloadPath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
		t.Fatalf("old child URL survived publication: %d %s", w.Code, w.Body)
	}
	republished := cookieFreeAppleRequest(t, router2, http.MethodGet, grant.SourcePath, appleTestOrigin.Host)
	newFeed, newProof, newDownloadPath := parseAppleFeed(t, republished)
	if size := newFeed.Apps[0].Versions[0].Size; size != int64(len(nextData)) {
		t.Fatalf("republished feed size: %d", size)
	}
	if newDownloadPath == downloadPath || newProof == proof || !strings.Contains(newDownloadPath, "/10-"+api.Digest(nextData)+".ipa") {
		t.Fatalf("republished feed: %s", republished.Body)
	}
	if w := cookieFreeAppleRequest(t, router2, http.MethodGet, newDownloadPath, appleTestOrigin.Host); w.Code != http.StatusOK || w.Body.String() != nextData {
		t.Fatalf("new child download: %d", w.Code)
	}
	f.exec("UPDATE devices SET active_profile_id=NULL WHERE token=?", api.Digest(ownerToken))
	if w := cookieFreeAppleRequest(t, router2, http.MethodGet, grant.SourcePath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("source without active profile: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, router2, http.MethodGet, newDownloadPath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("download without active profile: %d %s", w.Code, w.Body)
	}
	f.exec("UPDATE devices SET active_profile_id='owner' WHERE token=?", api.Digest(ownerToken))
	revoke := f.requestWithRouter(router2, http.MethodDelete, appleAppPath+"altstore-grants/"+grant.ID, ownerToken, "", [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"})
	if revoke.Code != http.StatusOK || revoke.Body.String() != `{"ok":true}` || revoke.Header().Get("Cache-Control") != appleAppCache || revoke.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("revoke: %d %s %v", revoke.Code, revoke.Body, revoke.Header())
	}
	for _, target := range []string{grant.SourcePath, downloadPath, newDownloadPath} {
		if w := cookieFreeAppleRequest(t, router2, http.MethodGet, target, appleTestOrigin.Host); w.Code != http.StatusNotFound || strings.Contains(w.Body.String(), secret) {
			t.Fatalf("revoked grant still served %q: %d %s", target, w.Code, w.Body)
		}
	}
	if w := f.requestWithRouter(router2, http.MethodGet, appleAppPath+"altstore-grants", ownerToken, "", [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"items":[]`) {
		t.Fatalf("list after revoke: %d %s", w.Code, w.Body)
	}
	if w := f.requestWithRouter(router2, http.MethodDelete, appleAppPath+"altstore-grants/"+grant.ID, ownerToken, "", [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusNotFound {
		t.Fatalf("second revoke: %d %s", w.Code, w.Body)
	}
	replacement := decodeAppleGrant(t, replyAppleGrant(t, f, router2, extraDevice, "owner", appleTicketRequestBody(10, api.Digest(nextData))))
	if replacement.ID == grant.ID {
		t.Fatal("replacement grant reused the old id")
	}
	replacementSecret := strings.TrimSuffix(strings.TrimPrefix(replacement.SourcePath, appleAppPath+"altstore/"), ".json")
	if replacementSecret == secret {
		t.Fatal("replacement grant reused the old secret")
	}
	if w := cookieFreeAppleRequest(t, router2, http.MethodGet, replacement.SourcePath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("replacement source: %d %s", w.Code, w.Body)
	}
}

func TestAppleAltStoreChannelChangeKeepsManagement(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	digest := api.Digest(appleSideloadData)
	if err := f.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	grant := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	source := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host)
	_, _, downloadPath := parseAppleFeed(t, source)
	next, nextData := appleBuild("adhoc", 11, "2026.12.11")
	if err := f.app.Load(writeAppleRelease(t, next, nextData)); err != nil {
		t.Fatal(err)
	}
	meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	var release appleRelease
	if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &release) != nil ||
		release.DistributionKind != "adhoc" || release.ManifestPath == nil || release.AltstoreSourcePath != nil {
		t.Fatalf("adhoc metadata: %d %s", meta.Code, meta.Body)
	}
	for _, target := range []string{grant.SourcePath, downloadPath} {
		if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, target, appleTestOrigin.Host); w.Code != http.StatusNotFound || w.Body.String() != `{"error":"Not found."}` {
			t.Fatalf("store link served for adhoc channel %q: %d %s", target, w.Code, w.Body)
		}
	}
	stale := replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(11, api.Digest(nextData)))
	if stale.Code != http.StatusConflict || !strings.Contains(stale.Body.String(), "apple-release-changed") {
		t.Fatalf("ad hoc grant creation: %d %s", stale.Code, stale.Body)
	}
	list := f.request(http.MethodGet, appleAppPath+"altstore-grants", ownerToken, "", [2]string{"X-Lantern-Profile", "owner"})
	if list.Code != http.StatusOK || !strings.Contains(list.Body.String(), grant.ID) {
		t.Fatalf("grant list after channel change: %d %s", list.Code, list.Body)
	}
	revoke := f.request(http.MethodDelete, appleAppPath+"altstore-grants/"+grant.ID, ownerToken, "", [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"})
	if revoke.Code != http.StatusOK || revoke.Body.String() != `{"ok":true}` {
		t.Fatalf("revoke after channel change: %d %s", revoke.Code, revoke.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"altstore-grants", ownerToken, "", [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"items":[]`) {
		t.Fatalf("list after revoke: %d %s", w.Code, w.Body)
	}
}

func TestAppleAltStoreCapsRateLimitAndReplacement(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	digest := api.Digest(appleSideloadData)
	if err := f.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	first := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	second := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	thirdDevice := f.addDevice("owner", "home")
	third := replyAppleGrant(t, f, nil, thirdDevice, "owner", appleTicketRequestBody(9, digest))
	if third.Code != http.StatusTooManyRequests {
		t.Fatalf("per-profile cap: %d %s", third.Code, third.Body)
	}
	memberDevice := f.addDevice("member", "home")
	for range sourceCreateRate {
		if w := replyAppleGrant(t, f, nil, memberDevice, "member", `{}`); w.Code != http.StatusBadRequest {
			t.Fatalf("malformed grant creation: %d %s", w.Code, w.Body)
		}
	}
	if w := replyAppleGrant(t, f, nil, memberDevice, "member", appleTicketRequestBody(9, digest)); w.Code != http.StatusTooManyRequests {
		t.Fatalf("grant creation rate limit: %d %s", w.Code, w.Body)
	}
	revoke := f.request(http.MethodDelete, appleAppPath+"altstore-grants/"+first.ID, ownerToken, "", [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"})
	if revoke.Code != http.StatusOK {
		t.Fatalf("revoke for replacement: %d %s", revoke.Code, revoke.Body)
	}
	replacementDevice := f.addDevice("owner", "home")
	replacement := decodeAppleGrant(t, replyAppleGrant(t, f, nil, replacementDevice, "owner", appleTicketRequestBody(9, digest)))
	if replacement.ID == first.ID || replacement.ID == second.ID || replacement.SourcePath == first.SourcePath {
		t.Fatal("grant replacement reused an old identity")
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, first.SourcePath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
		t.Fatalf("revoked grant source: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, second.SourcePath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("live grant source: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, replacement.SourcePath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("replacement source: %d %s", w.Code, w.Body)
	}
}

func TestAppleAltStoreGrantExpiry(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	digest := api.Digest(appleSideloadData)
	if err := f.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	longExpiry := now + int64(100*24*time.Hour/time.Millisecond)
	f.exec("UPDATE devices SET expires_at=? WHERE token=?", longExpiry, api.Digest(ownerToken))
	f.exec("UPDATE account_sessions SET expires_at=? WHERE id='session-owner'", longExpiry)
	grant := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	expected := now + int64(sourceGrantTTL/time.Millisecond)
	if grant.ExpiresAt != expected {
		t.Fatalf("90 day expiry: got %d want %d", grant.ExpiresAt, expected)
	}
	source := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host)
	_, _, downloadPath := parseAppleFeed(t, source)
	f.clock.Add(sourceGrantTTL - time.Second)
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("source before expiry: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("download before expiry: %d %s", w.Code, w.Body)
	}
	f.clock.Add(time.Second)
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
		t.Fatalf("source at expiry: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
		t.Fatalf("download at expiry: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"altstore-grants", ownerToken, "", [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"items":[]`) {
		t.Fatalf("expired grant listed: %d %s", w.Code, w.Body)
	}
	cappedDevice := f.addDevice("owner", "home")
	base := f.clock.Now().UnixMilli()
	cappedExpiry := base + int64(2*time.Hour/time.Millisecond)
	f.exec("UPDATE devices SET expires_at=? WHERE token=?", cappedExpiry, api.Digest(cappedDevice))
	f.exec("UPDATE account_sessions SET expires_at=? WHERE device_token=?", cappedExpiry, api.Digest(cappedDevice))
	capped := decodeAppleGrant(t, replyAppleGrant(t, f, nil, cappedDevice, "owner", appleTicketRequestBody(9, digest)))
	if capped.ExpiresAt != cappedExpiry {
		t.Fatalf("grant expiry not capped by session: %d want %d", capped.ExpiresAt, cappedExpiry)
	}
	f.clock.Add(2 * time.Hour)
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, capped.SourcePath, appleTestOrigin.Host); w.Code != http.StatusNotFound {
		t.Fatalf("session-capped grant at expiry: %d %s", w.Code, w.Body)
	}
}

func writeAppleSourceState(t *testing.T, dir string, key, registry []byte) {
	t.Helper()
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if key != nil {
		if err := os.WriteFile(filepath.Join(dir, sourceKeyFile), key, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if registry != nil {
		if err := os.WriteFile(filepath.Join(dir, sourceRegistryFile), registry, 0600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAppleAltStoreRegistryUnavailableAndCorrupt(t *testing.T) {
	digest := api.Digest(appleSideloadData)
	noState := newAppleFixture(t, AppleOptions{})
	if err := noState.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	meta := noState.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	var release appleRelease
	if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &release) != nil || release.AltstoreSourcePath != nil {
		t.Fatalf("unconfigured registry metadata: %d %s", meta.Code, meta.Body)
	}
	if w := replyAppleGrant(t, noState, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)); w.Code != http.StatusServiceUnavailable ||
		w.Body.String() != `{"error":"Lantern is busy right now. Try again in a moment."}` {
		t.Fatalf("unconfigured registry grant: %d %s", w.Code, w.Body)
	}
	if w := noState.request(http.MethodGet, appleAppPath+"altstore-grants", ownerToken, "", [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured registry list: %d %s", w.Code, w.Body)
	}
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	releaseDir := writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)
	if err := f.app.Load(releaseDir); err != nil {
		t.Fatal(err)
	}
	validKey := []byte(strings.Repeat("0123456789abcdef", 4))
	validToken := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	assertUnhealthy := func(t *testing.T) {
		t.Helper()
		meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
		var pushed appleRelease
		if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &pushed) != nil || pushed.AltstoreSourcePath != nil {
			t.Fatalf("unhealthy registry metadata: %d %s", meta.Code, meta.Body)
		}
		created := replyAppleGrant(t, f, nil, f.addDevice("owner", "home"), "owner", appleTicketRequestBody(9, digest))
		if created.Code != http.StatusServiceUnavailable || created.Body.String() != `{"error":"Lantern is busy right now. Try again in a moment."}` {
			t.Fatalf("unhealthy registry grant: %d %s", created.Code, created.Body)
		}
		source := cookieFreeAppleRequest(t, f.router, http.MethodGet, appleAppPath+"altstore/"+validToken+".json", appleTestOrigin.Host)
		if source.Code != http.StatusServiceUnavailable || strings.Contains(source.Body.String(), validToken) {
			t.Fatalf("unhealthy registry source: %d %s", source.Code, source.Body)
		}
	}
	t.Run("corrupt registry", func(t *testing.T) {
		writeAppleSourceState(t, stateDir, validKey, []byte("{"))
		assertUnhealthy(t)
	})
	t.Run("duplicate keys", func(t *testing.T) {
		writeAppleSourceState(t, stateDir, validKey, []byte(`{"version":1,"version":1,"grants":[]}`))
		assertUnhealthy(t)
	})
	t.Run("duplicate grant ids", func(t *testing.T) {
		grant := `{"id":"` + strings.Repeat("a", 32) + `","secretHash":"` + strings.Repeat("b", 64) + `","device":"` + strings.Repeat("c", 64) + `","accountId":"home","profileId":"owner","sessionId":"session-owner","native":false,"origin":"` + appleTestOriginString + `","bundleId":"local.lantern.apple","scope":"sideload","createdAt":1,"expiresAt":2}`
		writeAppleSourceState(t, stateDir, validKey, []byte(`{"version":1,"grants":[`+grant+`,`+grant+`]}`))
		assertUnhealthy(t)
	})
	t.Run("malformed key", func(t *testing.T) {
		writeAppleSourceState(t, stateDir, []byte("not-a-key"), []byte(`{"version":1,"grants":[]}`))
		assertUnhealthy(t)
	})
	t.Run("missing key with records", func(t *testing.T) {
		writeAppleSourceState(t, stateDir, nil, nil)
		created := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
		if err := os.Remove(filepath.Join(stateDir, sourceKeyFile)); err != nil {
			t.Fatal(err)
		}
		meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
		var pushed appleRelease
		if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &pushed) != nil || pushed.AltstoreSourcePath != nil {
			t.Fatalf("missing key metadata: %d %s", meta.Code, meta.Body)
		}
		if w := replyAppleGrant(t, f, nil, f.addDevice("owner", "home"), "owner", appleTicketRequestBody(9, digest)); w.Code != http.StatusServiceUnavailable {
			t.Fatalf("missing key grant: %d %s", w.Code, w.Body)
		}
		if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, created.SourcePath, appleTestOrigin.Host); w.Code != http.StatusServiceUnavailable ||
			strings.Contains(w.Body.String(), strings.TrimSuffix(strings.TrimPrefix(created.SourcePath, appleAppPath+"altstore/"), ".json")) {
			t.Fatalf("missing key source: %d %s", w.Code, w.Body)
		}
	})
	t.Run("symlink key", func(t *testing.T) {
		writeAppleSourceState(t, stateDir, nil, []byte(`{"version":1,"grants":[]}`))
		target := filepath.Join(t.TempDir(), "key")
		if err := os.WriteFile(target, validKey, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(stateDir, sourceKeyFile)); err != nil {
			t.Fatal(err)
		}
		assertUnhealthy(t)
	})
	t.Run("symlink registry", func(t *testing.T) {
		writeAppleSourceState(t, stateDir, validKey, nil)
		target := filepath.Join(t.TempDir(), "registry.json")
		if err := os.WriteFile(target, []byte(`{"version":1,"grants":[]}`), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(stateDir, sourceRegistryFile)); err != nil {
			t.Fatal(err)
		}
		assertUnhealthy(t)
	})
}

func TestAppleSourceRegistryConcurrentIssueAndRevoke(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	clock := newAppleClock(now)
	registry := newSourceRegistry(dir, &appleRandom{reader: cryptorand.Reader}, clock.Now)
	issuer := appleIssuer{Device: api.Digest(ownerToken), AccountID: "home", ProfileID: "owner", SessionID: "session-owner"}
	first, firstSecret, err := registry.create(issuer, appleTestOriginString, now+int64(time.Hour/time.Millisecond))
	if err != nil {
		t.Fatal(err)
	}
	var wait sync.WaitGroup
	errs := make(chan error, 64)
	for i := range 32 {
		wait.Add(1)
		go func(index int) {
			defer wait.Done()
			profile := fmt.Sprintf("profile-%d", index)
			createdIssuer := appleIssuer{Device: api.Digest(ownerToken), AccountID: "home", ProfileID: profile, SessionID: "session-owner"}
			grant, _, err := registry.create(createdIssuer, appleTestOriginString, now+int64(time.Hour/time.Millisecond))
			if err != nil {
				errs <- err
				return
			}
			if _, err := registry.list(profile); err != nil {
				errs <- err
				return
			}
			if err := registry.revoke(profile, grant.ID); err != nil {
				errs <- err
			}
		}(i)
	}
	wait.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent source state: %v", err)
	}
	reloaded := newSourceRegistry(dir, &appleRandom{reader: cryptorand.Reader}, clock.Now)
	if !reloaded.healthy() {
		t.Fatal("reloaded registry is unhealthy")
	}
	found, ok, err := reloaded.lookupSecret(firstSecret, now)
	if err != nil || !ok || found.ID != first.ID {
		t.Fatalf("first grant missing after concurrency: %+v %v %v", found, ok, err)
	}
	raw, exists, err := readSourceRegistryFileForTest(dir)
	if err != nil || !exists || strings.Contains(string(raw), firstSecret) {
		t.Fatalf("registry file after concurrency: %v %v %v", exists, raw, err)
	}
}

func readSourceRegistryFileForTest(dir string) ([]byte, bool, error) {
	raw, err := os.ReadFile(filepath.Join(dir, sourceRegistryFile))
	if os.IsNotExist(err) {
		return nil, false, nil
	}
	return raw, err == nil, err
}

func TestAppleAltStoreStatePermissionsAndParentModes(t *testing.T) {
	digest := api.Digest(appleSideloadData)
	parent := filepath.Join(t.TempDir(), "parent")
	if err := os.Mkdir(parent, 0750); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(parent, 0750); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(parent, "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	if err := f.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	var release appleRelease
	if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &release) != nil || release.AltstoreSourcePath == nil {
		t.Fatalf("healthy source state: %d %s", meta.Code, meta.Body)
	}
	grant := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	source := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host)
	_, _, downloadPath := parseAppleFeed(t, source)
	f.app.tickets.invalidate(api.SelectionChange{Device: api.Digest(ownerToken), Profile: "owner", Account: "home"})
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, grant.SourcePath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("source after selection generation: %d %s", w.Code, w.Body)
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, downloadPath, appleTestOrigin.Host); w.Code != http.StatusOK {
		t.Fatalf("source download after selection generation: %d %s", w.Code, w.Body)
	}
	if info, err := os.Stat(parent); err != nil || info.Mode().Perm() != 0750 {
		t.Fatalf("parent mode changed: %v %v", info, err)
	}
	if info, err := os.Stat(stateDir); err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("created state mode: %v %v", info, err)
	}
	unhealthy := func() {
		t.Helper()
		meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
		if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &release) != nil || release.AltstoreSourcePath != nil {
			t.Fatalf("unhealthy source metadata: %d %s", meta.Code, meta.Body)
		}
		if w := replyAppleGrant(t, f, nil, f.addDevice("owner", "home"), "owner", appleTicketRequestBody(9, digest)); w.Code != http.StatusServiceUnavailable {
			t.Fatalf("unhealthy source grant: %d %s", w.Code, w.Body)
		}
	}
	if err := os.Chmod(stateDir, 0755); err != nil {
		t.Fatal(err)
	}
	unhealthy()
	if info, err := os.Stat(stateDir); err != nil || info.Mode().Perm() != 0755 {
		t.Fatalf("existing state directory was chmodded: %v %v", info, err)
	}
	if err := os.Chmod(stateDir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{sourceKeyFile, sourceRegistryFile} {
		path := filepath.Join(stateDir, name)
		if err := os.Chmod(path, 0640); err != nil {
			t.Fatal(err)
		}
		unhealthy()
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0640 {
			t.Fatalf("existing %s was chmodded: %v %v", name, info, err)
		}
		if err := os.Chmod(path, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, ""); meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &release) != nil || release.AltstoreSourcePath == nil {
		t.Fatalf("restored source state: %d %s", meta.Code, meta.Body)
	}
}

func TestAppleSourceFailureLeavesAuthenticatedIPAAvailable(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	releaseDir := writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)
	if err := f.app.Load(releaseDir); err != nil {
		t.Fatal(err)
	}
	digest := api.Digest(appleSideloadData)
	if err := os.MkdirAll(stateDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(stateDir, 0755); err != nil {
		t.Fatal(err)
	}
	meta := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	var release appleRelease
	if meta.Code != http.StatusOK || json.Unmarshal(meta.Body.Bytes(), &release) != nil || release.AltstoreSourcePath != nil {
		t.Fatalf("failed source state metadata: %d %s", meta.Code, meta.Body)
	}
	download := f.request(http.MethodGet, appleAppPath+"9-"+digest+".ipa", ownerToken, "")
	if download.Code != http.StatusOK || download.Body.String() != appleSideloadData {
		t.Fatalf("authenticated IPA after source failure: %d %q", download.Code, download.Body)
	}
}

func TestAppleAltStoreManagementAdmission(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	if err := f.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	digest := api.Digest(appleSideloadData)
	grant := decodeAppleGrant(t, replyAppleGrant(t, f, nil, ownerToken, "owner", appleTicketRequestBody(9, digest)))
	for name, tc := range map[string]struct {
		method, path, token string
		headers             [][2]string
		status              int
	}{
		"list missing profile":   {http.MethodGet, appleAppPath + "altstore-grants", ownerToken, nil, http.StatusBadRequest},
		"list wrong profile":     {http.MethodGet, appleAppPath + "altstore-grants", ownerToken, [][2]string{{"X-Lantern-Profile", "member"}}, http.StatusConflict},
		"list demo":              {http.MethodGet, appleAppPath + "altstore-grants", appleDemoToken, [][2]string{{"X-Lantern-Profile", "demo"}}, http.StatusForbidden},
		"delete missing profile": {http.MethodDelete, appleAppPath + "altstore-grants/" + grant.ID, ownerToken, [][2]string{{"X-Lantern-Request", "1"}}, http.StatusBadRequest},
		"delete wrong profile":   {http.MethodDelete, appleAppPath + "altstore-grants/" + grant.ID, ownerToken, [][2]string{{"X-Lantern-Request", "1"}, {"X-Lantern-Profile", "member"}}, http.StatusConflict},
		"delete demo":            {http.MethodDelete, appleAppPath + "altstore-grants/" + grant.ID, appleDemoToken, [][2]string{{"X-Lantern-Request", "1"}, {"X-Lantern-Profile", "demo"}}, http.StatusForbidden},
	} {
		t.Run(name, func(t *testing.T) {
			w := f.request(tc.method, tc.path, tc.token, "", tc.headers...)
			if w.Code != tc.status {
				t.Fatalf("%s: %d %s", name, w.Code, w.Body)
			}
		})
	}
	release := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	if release.Code != http.StatusOK || !strings.Contains(release.Body.String(), `"altstoreSourcePath":"/api/apple-app/altstore/{ticket}.json"`) {
		t.Fatalf("source availability after rejected management: %d %s", release.Code, release.Body)
	}
}

func TestAppleSourceGrantJSONContentType(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	f := newAppleFixture(t, AppleOptions{SourceStateDir: stateDir})
	if err := f.app.Load(writeAppleRelease(t, appleSideloadFields(appleSideloadData), appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	digest := api.Digest(appleSideloadData)
	for name, contentType := range map[string]string{
		"missing": "",
		"wrong":   "text/plain",
	} {
		headers := [][2]string{{"X-Lantern-Request", "1"}, {"X-Lantern-Profile", "owner"}}
		if contentType != "" {
			headers = append(headers, [2]string{"Content-Type", contentType})
		}
		w := f.request(http.MethodPost, appleAppPath+"altstore-grants", f.addDevice("owner", "home"), appleTicketRequestBody(9, digest), headers...)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("%s content type: %d %s", name, w.Code, w.Body)
		}
	}
	ok := f.request(http.MethodPost, appleAppPath+"altstore-grants", f.addDevice("owner", "home"), appleTicketRequestBody(9, digest),
		[2]string{"Content-Type", "application/json; charset=utf-8"}, [2]string{"X-Lantern-Request", "1"}, [2]string{"X-Lantern-Profile", "owner"})
	if ok.Code != http.StatusCreated {
		t.Fatalf("json charset grant: %d %s", ok.Code, ok.Body)
	}
}

func TestAppleIconAsset(t *testing.T) {
	raw, err := os.ReadFile("../../public/lantern-app-icon.png")
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) < 8 || string(raw[:8]) != "\x89PNG\r\n\x1a\n" {
		t.Fatal("app icon is not a PNG")
	}
	config, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || config.Width != 512 || config.Height != 512 {
		t.Fatalf("app icon dimensions: %+v %v", config, err)
	}
	decoded, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	for y := 0; y < decoded.Bounds().Dy(); y++ {
		for x := 0; x < decoded.Bounds().Dx(); x++ {
			_, _, _, alpha := decoded.At(x, y).RGBA()
			if alpha != 0xffff {
				t.Fatalf("app icon is not opaque at %d,%d: %d", x, y, alpha)
			}
		}
	}
	canvas := color.RGBA{R: 0x10, G: 0x11, B: 0x13, A: 0xff}
	corner := color.RGBAModel.Convert(decoded.At(0, 0)).(color.RGBA)
	if corner != canvas {
		t.Fatalf("app icon canvas color: %+v", corner)
	}
	minX, maxX, minY, maxY := 512, 0, 512, 0
	foundFlame := false
	for y := 0; y < 512; y++ {
		for x := 0; x < 512; x++ {
			pixel := color.RGBAModel.Convert(decoded.At(x, y)).(color.RGBA)
			if pixel == canvas {
				continue
			}
			if x < minX {
				minX = x
			}
			if x > maxX {
				maxX = x
			}
			if y < minY {
				minY = y
			}
			if y > maxY {
				maxY = y
			}
			if pixel.R > 200 && pixel.G > 150 && pixel.B < 150 {
				foundFlame = true
			}
		}
	}
	if !foundFlame {
		t.Fatal("app icon has no flame color")
	}
	if minX == 512 || maxX == 0 || minY == 512 || maxY == 0 {
		t.Fatal("app icon has no flame pixels")
	}
	centerX, centerY := float64(minX+maxX)/2, float64(minY+maxY)/2
	if centerX < 254 || centerX > 258 || centerY < 254 || centerY > 258 {
		t.Fatalf("app icon flame is not centered: x %.1f y %.1f bounds %d..%d %d..%d", centerX, centerY, minX, maxX, minY, maxY)
	}
}

func TestAppleSourceDirectoryIsCreatedAtomicallyAndExistingModesStayUntouched(t *testing.T) {
	base := t.TempDir()
	mode := func(path string) os.FileMode {
		t.Helper()
		info, err := os.Lstat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info.Mode()
	}
	previous := syscall.Umask(0)
	defer syscall.Umask(previous)
	deep := filepath.Join(base, "missing", "state")
	if fd, err := openSourceDirectory(deep); err == nil {
		unix.Close(fd)
		t.Fatal("a state directory was created below a missing parent")
	}
	if _, err := os.Lstat(filepath.Join(base, "missing")); !os.IsNotExist(err) {
		t.Fatalf("a missing parent was created: %v", err)
	}
	fresh := filepath.Join(base, "fresh")
	for attempt := range 2 {
		fd, err := openSourceDirectory(fresh)
		if err != nil {
			t.Fatalf("fresh state directory, open %d: %v", attempt, err)
		}
		unix.Close(fd)
		if got := mode(fresh); got != os.ModeDir|0o700 {
			t.Fatalf("fresh state directory mode after open %d: %v", attempt, got)
		}
	}
	for _, permissions := range []os.FileMode{0o750, 0o755, 0o701, 0o770, 0o777} {
		existing := filepath.Join(base, fmt.Sprintf("existing-%o", permissions))
		if err := os.Mkdir(existing, permissions); err != nil {
			t.Fatal(err)
		}
		if fd, err := openSourceDirectory(existing); err == nil {
			unix.Close(fd)
			t.Fatalf("an existing %o directory was accepted", permissions)
		}
		if got := mode(existing); got != os.ModeDir|permissions {
			t.Fatalf("an existing %o directory became %v", permissions, got)
		}
	}
	restricted := filepath.Join(base, "restricted")
	if err := os.Mkdir(restricted, 0o500); err != nil {
		t.Fatal(err)
	}
	if fd, err := openSourceDirectory(restricted); err != nil {
		t.Fatalf("an existing private directory was refused: %v", err)
	} else {
		unix.Close(fd)
	}
	if got := mode(restricted); got != os.ModeDir|0o500 {
		t.Fatalf("an existing private directory became %v", got)
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(fresh, link); err != nil {
		t.Fatal(err)
	}
	if fd, err := openSourceDirectory(link); err == nil {
		unix.Close(fd)
		t.Fatal("a linked state directory was accepted")
	}
	plain := filepath.Join(base, "plain")
	if err := os.WriteFile(plain, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if fd, err := openSourceDirectory(plain); err == nil {
		unix.Close(fd)
		t.Fatal("a file was accepted as the state directory")
	}
	if fd, err := openSourceDirectory("relative/state"); err == nil {
		unix.Close(fd)
		t.Fatal("a relative state directory was accepted")
	}
	if got := mode(fresh); got != os.ModeDir|0o700 {
		t.Fatalf("the linked target became %v", got)
	}
	if got := mode(plain); got != 0o600 {
		t.Fatalf("the file became %v", got)
	}
}

func TestAppleSourceFilesAreReadWithinExactSizeLimits(t *testing.T) {
	dir := t.TempDir()
	dirfd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(dirfd)
	for name, size := range map[string]int{"empty": 0, "full": 8, "over": 9} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(strings.Repeat("a", size)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if raw, exists, err := readSourceFileAt(dirfd, "empty", 8); err != nil || !exists || len(raw) != 0 {
		t.Fatalf("empty file: %q %v %v", raw, exists, err)
	}
	if raw, exists, err := readSourceFileAt(dirfd, "full", 8); err != nil || !exists || string(raw) != "aaaaaaaa" {
		t.Fatalf("file at the limit: %q %v %v", raw, exists, err)
	}
	if _, _, err := readSourceFileAt(dirfd, "over", 8); err == nil || !strings.Contains(err.Error(), "too large") {
		t.Fatalf("file past the limit: %v", err)
	}
	if raw, exists, err := readSourceFileAt(dirfd, "absent", 8); err != nil || exists || raw != nil {
		t.Fatalf("absent file: %q %v %v", raw, exists, err)
	}
}

func TestAppleSourceRegistryWithoutStateIsUnhealthy(t *testing.T) {
	var absent *sourceRegistry
	if absent.healthy() {
		t.Fatal("a missing registry reported healthy")
	}
	if newSourceRegistry("", nil, time.Now).healthy() {
		t.Fatal("a registry without a state directory reported healthy")
	}
}
