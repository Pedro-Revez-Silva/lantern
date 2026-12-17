package routes

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/origin"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const (
	appleTestOriginString = "https://lantern.example.net"
	appleTestPublishedAt  = "2026-11-17T00:00:00Z"
	appleTestProvisioning = "2030-01-01T00:00:00Z"
)

var (
	appleTestData        = appleIPA(appleIPAOptions{})
	appleSideloadData    = appleIPA(appleIPAOptions{Kind: "sideload"})
	appleTestSize        = strconv.Itoa(len(appleTestData))
	appleSideloadSize    = strconv.Itoa(len(appleSideloadData))
	appleTestOrigin      = origin.Origin{Scheme: "https", Host: "lantern.example.net"}
	appleNativeToken     = strings.Repeat("1", 64)
	appleDemoToken       = strings.Repeat("2", 64)
	appleOtherToken      = strings.Repeat("3", 64)
	appleChoosyToken     = strings.Repeat("4", 64)
	appleNoSessionToken  = strings.Repeat("5", 64)
	appleDeviceExpiresAt = now + 86400000
	appleSessionExpires  = now + 10800000
	appleExtraDevices    atomic.Int64
)

type appleClock struct {
	ms atomic.Int64
}

func newAppleClock(value int64) *appleClock {
	clock := &appleClock{}
	clock.ms.Store(value)
	return clock
}

func (c *appleClock) Now() time.Time {
	return time.UnixMilli(c.ms.Load()).UTC()
}

func (c *appleClock) Add(duration time.Duration) {
	c.ms.Add(duration.Milliseconds())
}

func (c *appleClock) SetMilli(value int64) {
	c.ms.Store(value)
}

type appleFixture struct {
	t      *testing.T
	raw    *sql.DB
	store  *store.Store
	clock  *appleClock
	kernel *api.Kernel
	app    *AppleApp
	router *api.Router
}

func newAppleFixture(t *testing.T, options AppleOptions) *appleFixture {
	t.Helper()
	return newAppleFixtureOwning(t, options, true)
}

func newAppleFixtureOwning(t *testing.T, options AppleOptions, standalone bool) *appleFixture {
	t.Helper()
	clock := newAppleClock(now)
	if options.Now == nil {
		options.Now = clock.Now
	}
	if options.PublicOrigin.IsZero() {
		options.PublicOrigin = appleTestOrigin
	}
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	for _, statement := range []string{
		"INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('home','owner','Home','scrypt:x:y',1)",
		"INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('other','other','Other','scrypt:x:y',1)",
		"INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('demo-household','demo','Demo','scrypt:x:y',1)",
		"INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('owner','home','Owner','amber',1)",
		"INSERT INTO profiles (id,account_id,name,avatar) VALUES ('member','home','Member','teal')",
		"INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('other-profile','other','Other','rose',1)",
		"INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('demo','demo-household','Demo','amber',1)",
	} {
		storetest.Exec(t, raw, statement)
	}
	seeds := []struct {
		rawToken string
		profile  any
		session  string
		account  string
		expires  int64
		native   bool
	}{
		{ownerToken, "owner", "session-owner", "home", appleSessionExpires, false},
		{memberToken, "member", "session-member", "home", appleSessionExpires, false},
		{appleNativeToken, "owner", "session-native", "home", appleSessionExpires, true},
		{appleDemoToken, "demo", "session-demo", "demo-household", appleSessionExpires, false},
		{appleOtherToken, "other-profile", "session-other", "other", appleSessionExpires, false},
		{appleChoosyToken, nil, "session-choosy", "home", appleSessionExpires, false},
		{appleNoSessionToken, "owner", "", "home", appleSessionExpires, false},
	}
	for _, seed := range seeds {
		device := api.Digest(seed.rawToken)
		storetest.Exec(t, raw, "INSERT INTO devices (token,active_profile_id,expires_at) VALUES (?,?,?)", device, seed.profile, appleDeviceExpiresAt)
		storetest.Exec(t, raw, "INSERT INTO device_accounts (device_token,account_id) VALUES (?,?)", device, seed.account)
		if seed.session != "" {
			storetest.Exec(t, raw, "INSERT INTO account_sessions (id,device_token,account_id,label,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?,?)",
				seed.session, device, seed.account, "Device", now, now, seed.expires)
		}
		if seed.native {
			storetest.Exec(t, raw, "INSERT INTO native_devices (device_token,created_at) VALUES (?,?)", device, now)
		}
	}
	s, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	kernel := api.NewKernel(api.Options{
		Store:      s,
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		Clock:      clock.Now,
		Origin:     func(r *http.Request) origin.Origin { return origin.Origin{Scheme: "https", Host: r.Host} },
		Standalone: standalone,
	})
	t.Cleanup(kernel.Close)
	app := NewAppleApp(options)
	if app.OwnSelections(kernel) != standalone {
		t.Fatal("selection ownership does not follow the kernel")
	}
	router, disabled, err := api.NewRouter(t.Context(), kernel, app.Routes(), api.Selection{Groups: []string{AppleAppGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	t.Cleanup(app.Close)
	return &appleFixture{t: t, raw: raw, store: s, clock: clock, kernel: kernel, app: app, router: router}
}

func (f *appleFixture) exec(statement string, args ...any) {
	f.t.Helper()
	if _, err := f.raw.Exec(statement, args...); err != nil {
		f.t.Fatal(statement, err)
	}
}

func (f *appleFixture) addDevice(profile, account string) string {
	f.t.Helper()
	sequence := appleExtraDevices.Add(1)
	rawToken := fmt.Sprintf("%064x", 0x900000+sequence)
	device := api.Digest(rawToken)
	f.exec("INSERT INTO devices (token,active_profile_id,expires_at) VALUES (?,?,?)", device, profile, appleDeviceExpiresAt)
	f.exec("INSERT INTO device_accounts (device_token,account_id) VALUES (?,?)", device, account)
	f.exec("INSERT INTO account_sessions (id,device_token,account_id,label,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?,?)",
		fmt.Sprintf("session-extra-%d", sequence), device, account, "Device", now, now, appleSessionExpires)
	return rawToken
}

func (f *appleFixture) request(method, path, cookieToken, body string, headers ...[2]string) *httptest.ResponseRecorder {
	f.t.Helper()
	return f.requestWithRouter(f.router, method, path, cookieToken, body, headers...)
}

func (f *appleFixture) requestWithRouter(router *api.Router, method, path, cookieToken, body string, headers ...[2]string) *httptest.ResponseRecorder {
	f.t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	request := httptest.NewRequest(method, path, reader)
	request.Host = appleTestOrigin.Host
	if cookieToken != "" {
		request.AddCookie(&http.Cookie{Name: "lantern_device", Value: cookieToken})
	}
	for _, header := range headers {
		if header[0] == "Host" {
			request.Host = header[1]
			continue
		}
		request.Header.Add(header[0], header[1])
	}
	recorder := httptest.NewRecorder()
	handler, ok := router.Claim(request)
	if !ok {
		f.t.Fatalf("no route for %s %s", method, path)
	}
	handler.ServeHTTP(recorder, request)
	return recorder
}

func appleReleaseFields(data string) map[string]any {
	return map[string]any{
		"schemaVersion":         1,
		"bundleId":              appleBundleID,
		"buildNumber":           9,
		"versionName":           "2026.12.9",
		"sha256":                api.Digest(data),
		"sizeBytes":             len(data),
		"minOSVersion":          "17.0",
		"homeServer":            appleTestOriginString,
		"distributionKind":      "adhoc",
		"publishedAt":           appleTestPublishedAt,
		"provisioningExpiresAt": appleTestProvisioning,
	}
}

func appleSideloadFields(data string) map[string]any {
	fields := appleReleaseFields(data)
	fields["distributionKind"] = "sideload"
	fields["provisioningExpiresAt"] = nil
	fields["appPermissions"] = map[string]any{
		"entitlements": []any{},
		"privacy": map[string]any{
			"NSLocalNetworkUsageDescription": appleTestUsage,
		},
	}
	return fields
}

func appleJSON(t *testing.T, fields map[string]any) string {
	t.Helper()
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func writeAppleReleaseRaw(t *testing.T, manifest, data string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "release.json"), []byte(manifest), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "lantern.ipa"), []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeAppleRelease(t *testing.T, fields map[string]any, data string) string {
	t.Helper()
	return writeAppleReleaseRaw(t, appleJSON(t, fields), data)
}

func TestAppleAppHTTP(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	digest := api.Digest(appleTestData)
	path := appleAppPath + "9-" + digest + ".ipa"
	for _, target := range []string{appleAppPath + "release", path} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			w := f.request(method, target, "", "")
			if w.Code != http.StatusUnauthorized || w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Referrer-Policy") != "no-referrer" {
				t.Fatalf("%s %s unauth: %d %v %s", method, target, w.Code, w.Header(), w.Body)
			}
			if method == http.MethodHead && w.Body.Len() != 0 {
				t.Fatal("HEAD error returned a body")
			}
			if w := f.request(method, target, "", "", [2]string{"Authorization", "LanternDevice " + ownerToken}); w.Code != http.StatusUnauthorized {
				t.Fatalf("%s %s cookie-as-bearer: %d %s", method, target, w.Code, w.Body)
			}
			w = f.request(method, target, ownerToken, "")
			if w.Code != http.StatusNotFound || w.Header().Get("Cache-Control") != "no-store" ||
				(method == http.MethodGet && (!strings.Contains(w.Body.String(), "apple-package-unavailable") || !strings.Contains(w.Body.String(), "This Apple package is unavailable."))) ||
				(method == http.MethodHead && w.Body.Len() != 0) {
				t.Fatalf("%s %s missing: %d %q", method, target, w.Code, w.Body)
			}
		}
	}
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	for _, auth := range []struct {
		name string
		do   func(method, path string, headers ...[2]string) *httptest.ResponseRecorder
	}{
		{name: "owner cookie", do: func(method, path string, headers ...[2]string) *httptest.ResponseRecorder {
			return f.request(method, path, ownerToken, "", headers...)
		}},
		{name: "member cookie", do: func(method, path string, headers ...[2]string) *httptest.ResponseRecorder {
			return f.request(method, path, memberToken, "", headers...)
		}},
		{name: "paired device", do: func(method, path string, headers ...[2]string) *httptest.ResponseRecorder {
			return f.request(method, path, "", "", append([][2]string{{"Authorization", "LanternDevice " + appleNativeToken}}, headers...)...)
		}},
		{name: "before profile selection", do: func(method, path string, headers ...[2]string) *httptest.ResponseRecorder {
			return f.request(method, path, appleChoosyToken, "", headers...)
		}},
	} {
		w := auth.do(http.MethodGet, appleAppPath+"release")
		var release appleRelease
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &release) != nil ||
			release.SchemaVersion != 1 || release.BundleID != appleBundleID || release.BuildNumber != 9 || release.VersionName != "2026.12.9" ||
			release.SHA256 != digest || release.SizeBytes != int64(len(appleTestData)) || release.MinOSVersion != "17.0" ||
			release.IPAPath != path || release.ManifestPath == nil || *release.ManifestPath != appleManifestTemplate ||
			release.AltstoreSourcePath != nil || release.HomeServer != appleTestOriginString || release.DistributionKind != "adhoc" ||
			w.Header().Get("Cache-Control") != appleAppCache || w.Header().Get("Referrer-Policy") != "no-referrer" ||
			w.Header().Get("Content-Type") != "application/json" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%s: %d %v %s", auth.name, w.Code, w.Header(), w.Body)
		}
		for _, field := range []string{`"schemaVersion":1`, `"bundleId":"local.lantern.apple"`, `"buildNumber":9`, `"versionName":"2026.12.9"`, `"sizeBytes":` + appleTestSize, `"minOSVersion":"17.0"`, `"manifestPath":"/api/apple-app/manifest/{ticket}.plist"`, `"altstoreSourcePath":null`, `"homeServer":"https://lantern.example.net"`, `"distributionKind":"adhoc"`} {
			if !strings.Contains(w.Body.String(), field) {
				t.Fatalf("%s missing %s in %s", auth.name, field, w.Body)
			}
		}
	}
	if w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "", [2]string{"X-Lantern-Profile", "member"}); w.Code != http.StatusConflict {
		t.Fatalf("profile mismatch: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "", [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusOK {
		t.Fatalf("profile match: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"release", appleChoosyToken, "", [2]string{"X-Lantern-Profile", "owner"}); w.Code != http.StatusUnauthorized {
		t.Fatalf("profile header before selection: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodHead, appleAppPath+"release", ownerToken, ""); w.Code != http.StatusOK || w.Body.Len() != 0 || w.Header().Get("Cache-Control") != appleAppCache || w.Header().Get("Referrer-Policy") != "no-referrer" {
		t.Fatalf("HEAD release: %d %s", w.Code, w.Body)
	}
	etag := `"` + digest + `"`
	size := len(appleTestData)
	for _, test := range []struct {
		name, method, rangeHeader, ifRange, ifNoneMatch string
		status                                          int
		text, length, contentRange                      string
	}{
		{name: "GET", method: "GET", status: 200, text: appleTestData, length: appleTestSize},
		{name: "HEAD ignores range", method: "HEAD", rangeHeader: "bytes=4-6", status: 200, length: appleTestSize},
		{name: "range", method: "GET", rangeHeader: "bytes=4-6", status: 206, text: appleTestData[4:7], length: "3", contentRange: "bytes 4-6/" + appleTestSize},
		{name: "suffix", method: "GET", rangeHeader: "bytes=-5", status: 206, text: appleTestData[size-5:], length: "5", contentRange: fmt.Sprintf("bytes %d-%d/%d", size-5, size-1, size)},
		{name: "valid If-Range", method: "GET", rangeHeader: "bytes=7-", ifRange: etag, status: 206, text: appleTestData[7:], length: strconv.Itoa(size - 7), contentRange: fmt.Sprintf("bytes 7-%d/%d", size-1, size)},
		{name: "stale If-Range", method: "GET", rangeHeader: "bytes=2-4", ifRange: `"old"`, status: 200, text: appleTestData, length: appleTestSize},
		{name: "not modified", method: "GET", rangeHeader: "bytes=100000-", ifNoneMatch: `"old", W/` + etag, status: 304},
		{name: "invalid range", method: "GET", rangeHeader: "bytes=" + appleTestSize + "-", status: 416, contentRange: "bytes */" + appleTestSize},
		{name: "multiple ranges", method: "GET", rangeHeader: "bytes=1-2,4-6", status: 416, contentRange: "bytes */" + appleTestSize},
	} {
		t.Run(test.name, func(t *testing.T) {
			w := f.request(test.method, path, ownerToken, "", [2]string{"Range", test.rangeHeader}, [2]string{"If-Range", test.ifRange}, [2]string{"If-None-Match", test.ifNoneMatch})
			if w.Code != test.status || w.Body.String() != test.text || w.Header().Get("Content-Range") != test.contentRange ||
				w.Header().Get("Content-Length") != test.length || w.Header().Get("Cache-Control") != appleAppCache ||
				w.Header().Get("Referrer-Policy") != "no-referrer" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("%d %v %q", w.Code, w.Header(), w.Body)
			}
			if w.Code == http.StatusOK || w.Code == http.StatusPartialContent {
				if w.Header().Get("Content-Type") != appleIPAType || w.Header().Get("ETag") != etag ||
					w.Header().Get("Accept-Ranges") != "bytes" || w.Header().Get("Content-Disposition") != `attachment; filename="lantern-2026.12.9.ipa"` {
					t.Fatal(w.Header())
				}
			}
		})
	}
	if w := f.request(http.MethodGet, appleAppPath+"8-"+digest+".ipa", ownerToken, ""); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "apple-package-unavailable") {
		t.Fatalf("stale path: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"09-"+digest+".ipa", ownerToken, ""); w.Code != http.StatusNotFound {
		t.Fatalf("noncanonical build path: %d", w.Code)
	}
	for _, badPath := range []string{
		appleAppPath + "release?x=1",
		appleAppPath + "release/",
		"/api/x/../apple-app/release",
		"/api/apple-app/%72elease",
		appleAppPath + "release.json",
	} {
		w := f.request(http.MethodGet, badPath, ownerToken, "")
		if w.Code != http.StatusNotFound {
			t.Fatalf("noncanonical path %q: %d %s", badPath, w.Code, w.Body)
		}
	}
	if w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "", [2]string{"Host", "evil.example"}); w.Code != http.StatusNotFound {
		t.Fatalf("wrong origin: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, path, ownerToken, "", [2]string{"Host", "evil.example"}); w.Code != http.StatusNotFound {
		t.Fatalf("wrong origin download: %d %s", w.Code, w.Body)
	}
	var wait sync.WaitGroup
	errs := make(chan string, 16)
	for range 16 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			request := httptest.NewRequest(http.MethodGet, path, nil)
			request.Host = appleTestOrigin.Host
			request.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
			recorder := httptest.NewRecorder()
			handler, ok := f.router.Claim(request)
			if !ok {
				errs <- "not claimed"
				return
			}
			handler.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusOK || recorder.Body.String() != appleTestData {
				errs <- fmt.Sprintf("%d %q", recorder.Code, recorder.Body.String())
			}
		}()
	}
	wait.Wait()
	close(errs)
	for message := range errs {
		t.Fatal("simultaneous read:", message)
	}
	f.exec("UPDATE account_sessions SET expires_at=? WHERE device_token=?", now-1, api.Digest(memberToken))
	if w := f.request(http.MethodGet, path, memberToken, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("expired household: %d", w.Code)
	}
	f.exec("DELETE FROM account_sessions WHERE device_token=?", api.Digest(ownerToken))
	if w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("revoked household: %d", w.Code)
	}
	if w := f.request(http.MethodGet, appleAppPath+"release", appleNoSessionToken, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("missing account session: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"release", appleDemoToken, ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("demo household: %d %s", w.Code, w.Body)
	}
	f.exec("UPDATE devices SET expires_at=? WHERE token=?", now-1, api.Digest(appleNativeToken))
	if w := f.request(http.MethodGet, appleAppPath+"release", "", "", [2]string{"Authorization", "LanternDevice " + appleNativeToken}); w.Code != http.StatusUnauthorized {
		t.Fatalf("expired device: %d", w.Code)
	}
}

func TestAppleRejectsUnverifiedArtifacts(t *testing.T) {
	for _, test := range []string{"digest", "missing ipa", "missing manifest", "symlink ipa", "symlink manifest", "symlink directory", "fifo", "directory ipa"} {
		t.Run(test, func(t *testing.T) {
			fields := appleReleaseFields(appleTestData)
			if test == "digest" {
				fields["sha256"] = api.Digest("something else")
			}
			dir := writeAppleRelease(t, fields, appleTestData)
			manifest := filepath.Join(dir, "release.json")
			ipa := filepath.Join(dir, "lantern.ipa")
			switch test {
			case "missing ipa":
				if err := os.Remove(ipa); err != nil {
					t.Fatal(err)
				}
			case "missing manifest":
				if err := os.Remove(manifest); err != nil {
					t.Fatal(err)
				}
			case "symlink ipa", "symlink manifest":
				target := ipa
				sourceName := "lantern.ipa"
				if test == "symlink manifest" {
					target = manifest
					sourceName = "release.json"
				}
				if err := os.Remove(target); err != nil {
					t.Fatal(err)
				}
				sourceDir := writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)
				if err := os.Symlink(filepath.Join(sourceDir, sourceName), target); err != nil {
					t.Fatal(err)
				}
			case "symlink directory":
				link := filepath.Join(t.TempDir(), "release")
				if err := os.Symlink(dir, link); err != nil {
					t.Fatal(err)
				}
				dir = link
			case "fifo":
				if err := os.Remove(ipa); err != nil {
					t.Fatal(err)
				}
				if err := syscall.Mkfifo(ipa, 0600); err != nil {
					t.Fatal(err)
				}
			case "directory ipa":
				if err := os.Remove(ipa); err != nil {
					t.Fatal(err)
				}
				if err := os.Mkdir(ipa, 0700); err != nil {
					t.Fatal(err)
				}
			}
			app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
			err := app.Load(dir)
			if err == nil || app.file != nil {
				app.Close()
				t.Fatal("unverified artifact was loaded")
			}
		})
	}
}

func TestAppleRejectsNonCanonicalPublicOrigin(t *testing.T) {
	dir := writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)
	for _, originValue := range []origin.Origin{
		{Scheme: "https", Host: "lantern.example.net."},
		{Scheme: "https", Host: "lantern_app.example.net"},
		{Scheme: "http", Host: "lantern.example.net"},
	} {
		app := NewAppleApp(AppleOptions{PublicOrigin: originValue})
		if err := app.Load(dir); err == nil || app.file != nil {
			app.Close()
			t.Fatalf("accepted noncanonical Apple origin %q", originValue.String())
		}
		app.Close()
	}
}

func TestAppleRejectsMalformedReleaseDescriptions(t *testing.T) {
	valid := appleJSON(t, appleReleaseFields(appleTestData))
	mutate := func(edit func(map[string]any)) string {
		fields := appleReleaseFields(appleTestData)
		edit(fields)
		return appleJSON(t, fields)
	}
	mutateSideload := func(edit func(map[string]any)) string {
		fields := appleSideloadFields(appleTestData)
		edit(fields)
		return appleJSON(t, fields)
	}
	duplicate := `{"schemaVersion":1,` + valid[1:]
	cases := map[string]struct {
		raw  string
		data string
	}{
		"invalid JSON":             {"{", appleTestData},
		"trailing value":           {valid + `{}`, appleTestData},
		"duplicate key":            {duplicate, appleTestData},
		"unknown key":              {`{"extra":1,` + valid[1:], appleTestData},
		"missing field":            {mutate(func(fields map[string]any) { delete(fields, "bundleId") }), appleTestData},
		"empty description":        {"", appleTestData},
		"invalid UTF-8":            {"{\"schemaVersion\":1,\xff}", appleTestData},
		"oversized description":    {"{" + strings.Repeat(" ", appleReleaseBytes) + "}", appleTestData},
		"wrong schema":             {mutate(func(fields map[string]any) { fields["schemaVersion"] = 2 }), appleTestData},
		"fractional schema":        {strings.Replace(valid, `"schemaVersion":1`, `"schemaVersion":1.0`, 1), appleTestData},
		"string schema":            {strings.Replace(valid, `"schemaVersion":1`, `"schemaVersion":"1"`, 1), appleTestData},
		"wrong bundle":             {mutate(func(fields map[string]any) { fields["bundleId"] = "local.lantern.other" }), appleTestData},
		"zero build":               {strings.Replace(valid, `"buildNumber":9`, `"buildNumber":0`, 1), appleTestData},
		"large build":              {strings.Replace(valid, `"buildNumber":9`, `"buildNumber":10000`, 1), appleTestData},
		"exponent build":           {strings.Replace(valid, `"buildNumber":9`, `"buildNumber":9e0`, 1), appleTestData},
		"negative build":           {strings.Replace(valid, `"buildNumber":9`, `"buildNumber":-9`, 1), appleTestData},
		"missing build":            {strings.Replace(valid, `"buildNumber":9,`, ``, 1), appleTestData},
		"uppercase digest":         {strings.Replace(valid, api.Digest(appleTestData), strings.ToUpper(api.Digest(appleTestData)), 1), appleTestData},
		"short digest":             {strings.Replace(valid, api.Digest(appleTestData), api.Digest(appleTestData)[:63], 1), appleTestData},
		"bad version":              {mutate(func(fields map[string]any) { fields["versionName"] = "2026.12" }), appleTestData},
		"leading zero version":     {mutate(func(fields map[string]any) { fields["versionName"] = "02026.12.9" }), appleTestData},
		"bad min OS":               {mutate(func(fields map[string]any) { fields["minOSVersion"] = "16.0" }), appleTestData},
		"leading zero min OS":      {mutate(func(fields map[string]any) { fields["minOSVersion"] = "17.010" }), appleTestData},
		"single min OS component":  {mutate(func(fields map[string]any) { fields["minOSVersion"] = "17" }), appleTestData},
		"wrong home":               {mutate(func(fields map[string]any) { fields["homeServer"] = "https://other.example.net" }), appleTestData},
		"trailing dot home":        {mutate(func(fields map[string]any) { fields["homeServer"] = "https://lantern.example.net." }), appleTestData},
		"underscore home":          {mutate(func(fields map[string]any) { fields["homeServer"] = "https://lantern_app.example.net" }), appleTestData},
		"bad label home":           {mutate(func(fields map[string]any) { fields["homeServer"] = "https://-lantern.example.net" }), appleTestData},
		"noncanonical ip home":     {mutate(func(fields map[string]any) { fields["homeServer"] = "https://127.1" }), appleTestData},
		"bad distribution kind":    {mutate(func(fields map[string]any) { fields["distributionKind"] = "personal" }), appleTestData},
		"null provisioning":        {mutate(func(fields map[string]any) { fields["provisioningExpiresAt"] = nil }), appleTestData},
		"bad publication date":     {mutate(func(fields map[string]any) { fields["publishedAt"] = "2026-12-17T00:00:00.5Z" }), appleTestData},
		"offset publication date":  {mutate(func(fields map[string]any) { fields["publishedAt"] = "2026-12-17T00:00:00+00:00" }), appleTestData},
		"publication after expiry": {mutate(func(fields map[string]any) { fields["publishedAt"] = "2031-01-01T00:00:00Z" }), appleTestData},
		"expired provisioning":     {mutate(func(fields map[string]any) { fields["provisioningExpiresAt"] = "2020-01-01T00:00:00Z" }), appleTestData},
		"size mismatch":            {valid, "different-size"},
		"wrong size field":         {mutate(func(fields map[string]any) { fields["sizeBytes"] = 1 }), appleTestData},
		"zero size":                {strings.Replace(valid, `"sizeBytes":`+appleTestSize, `"sizeBytes":0`, 1), appleTestData},
		"enterprise disabled":      {mutate(func(fields map[string]any) { fields["distributionKind"] = "enterprise" }), appleTestData},
		"trailing dot disk home":   {mutate(func(fields map[string]any) { fields["homeServer"] = "https://lantern.example.net." }), appleTestData},
		"adhoc with permissions": {mutate(func(fields map[string]any) {
			fields["appPermissions"] = appleSideloadFields(appleTestData)["appPermissions"]
		}), appleTestData},
		"sideload with expiry": {mutateSideload(func(fields map[string]any) {
			fields["provisioningExpiresAt"] = appleTestProvisioning
		}), appleTestData},
		"sideload missing permissions": {mutateSideload(func(fields map[string]any) {
			delete(fields, "appPermissions")
		}), appleTestData},
		"sideload permissions null": {mutateSideload(func(fields map[string]any) {
			fields["appPermissions"] = nil
		}), appleTestData},
		"sideload permissions type": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["entitlements"] = "none"
		}), appleTestData},
		"sideload privacy key": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["privacy"] = map[string]any{"OtherKey": "value"}
		}), appleTestData},
		"sideload privacy value": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["privacy"] = map[string]any{"NSLocalNetworkUsageDescription": ""}
		}), appleTestData},
		"sideload entitlement type": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["entitlements"] = []any{1}
		}), appleTestData},
		"sideload disallowed entitlement": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["entitlements"] = []any{"com.apple.developer.arbitrary"}
		}), appleTestData},
		"sideload duplicate entitlement": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["entitlements"] = []any{"com.apple.developer.arbitrary", "com.apple.developer.arbitrary"}
		}), appleTestData},
		"sideload arbitrary usage key": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["privacy"] = map[string]any{"NSCameraUsageDescription": "Camera"}
		}), appleTestData},
		"unknown permissions field": {mutateSideload(func(fields map[string]any) {
			permissions := fields["appPermissions"].(map[string]any)
			permissions["extra"] = true
		}), appleTestData},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
			dir := writeAppleReleaseRaw(t, test.raw, test.data)
			err := app.Load(dir)
			if err == nil || app.file != nil {
				app.Close()
				t.Fatalf("malformed release was accepted: %v", err)
			}
		})
	}
}

func TestAppleRejectsFileChangesAfterLoading(t *testing.T) {
	fields := appleReleaseFields(appleTestData)
	dir := writeAppleRelease(t, fields, appleTestData)
	app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
	if err := app.Load(dir); err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	ipa := filepath.Join(dir, "lantern.ipa")
	if err := os.WriteFile(ipa, []byte("123456789012345"), 0600); err != nil {
		t.Fatal(err)
	}
	f := newAppleFixture(t, AppleOptions{})
	router, _, err := api.NewRouter(t.Context(), f.kernel, app.Routes(), api.Selection{Groups: []string{AppleAppGroup}})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, appleAppPath+"release", nil)
	request.Host = appleTestOrigin.Host
	request.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
	recorder := httptest.NewRecorder()
	handler, ok := router.Claim(request)
	if !ok {
		t.Fatal("release route not claimed")
	}
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("changed file remains advertised: %d", recorder.Code)
	}
	replacement := filepath.Join(t.TempDir(), "lantern.ipa")
	if err := os.WriteFile(replacement, []byte(appleTestData), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(ipa); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, ipa); err != nil {
		t.Fatal(err)
	}
	request = httptest.NewRequest(http.MethodGet, appleAppPath+"release", nil)
	request.Host = appleTestOrigin.Host
	request.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
	recorder = httptest.NewRecorder()
	handler, ok = router.Claim(request)
	if !ok {
		t.Fatal("release route not claimed")
	}
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusNotFound {
		t.Fatalf("replaced file remains advertised: %d", recorder.Code)
	}
}

func TestAppleExpiredProvisioningIsRefusedOnEveryRead(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{})
	fields := appleReleaseFields(appleTestData)
	fields["provisioningExpiresAt"] = time.UnixMilli(now + 60000).UTC().Format("2006-01-02T15:04:05Z")
	if err := f.app.Load(writeAppleRelease(t, fields, appleTestData)); err != nil {
		t.Fatal(err)
	}
	if w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, ""); w.Code != http.StatusOK {
		t.Fatalf("before expiry: %d %s", w.Code, w.Body)
	}
	f.clock.Add(60 * time.Second)
	if w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, ""); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "apple-package-unavailable") {
		t.Fatalf("expired release advertised: %d %s", w.Code, w.Body)
	}
	if w := f.request(http.MethodGet, appleAppPath+"9-"+api.Digest(appleTestData)+".ipa", ownerToken, ""); w.Code != http.StatusNotFound {
		t.Fatalf("expired package served: %d %s", w.Code, w.Body)
	}
}

func TestAppleSideloadAndEnterpriseMetadata(t *testing.T) {
	f := newAppleFixture(t, AppleOptions{EnterpriseEnabled: true})
	sideload := appleSideloadFields(appleSideloadData)
	if err := f.app.Load(writeAppleRelease(t, sideload, appleSideloadData)); err != nil {
		t.Fatal(err)
	}
	w := f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	var release appleRelease
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &release) != nil ||
		release.DistributionKind != "sideload" || release.ManifestPath != nil || release.AltstoreSourcePath != nil {
		t.Fatalf("sideload metadata: %d %s", w.Code, w.Body)
	}
	enterprise, enterpriseData := appleBuild("enterprise", 9, "2026.12.9")
	f.app.Close()
	if err := f.app.Load(writeAppleRelease(t, enterprise, enterpriseData)); err != nil {
		t.Fatal(err)
	}
	w = f.request(http.MethodGet, appleAppPath+"release", ownerToken, "")
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &release) != nil ||
		release.DistributionKind != "enterprise" || release.ManifestPath == nil || *release.ManifestPath != appleManifestTemplate {
		t.Fatalf("enterprise metadata: %d %s", w.Code, w.Body)
	}
}

func TestAppleDownloadAbortsWhenPackageChangesAfterAdmission(t *testing.T) {
	digest := api.Digest(appleTestData)
	dir := writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)
	app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
	if err := app.Load(dir); err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	f := newAppleFixture(t, AppleOptions{})
	router, _, err := api.NewRouter(t.Context(), f.kernel, app.Routes(), api.Selection{Groups: []string{AppleAppGroup}})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, appleAppPath+"9-"+digest+".ipa", nil)
	request.Host = appleTestOrigin.Host
	request.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
	handler, ok := router.Claim(request)
	if !ok {
		t.Fatal("download route not claimed")
	}
	recorder := httptest.NewRecorder()
	writer := androidEditOnHeader{ResponseRecorder: recorder, edit: func() {
		ipa := filepath.Join(dir, "lantern.ipa")
		if err := os.WriteFile(ipa, []byte("0123456789abcde"), 0600); err != nil {
			t.Fatal(err)
		}
		mtime := time.Unix(app.identity.Mtim.Sec, app.identity.Mtim.Nsec)
		if err := os.Chtimes(ipa, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}}
	defer func() {
		if got := recover(); got != http.ErrAbortHandler || recorder.Code != http.StatusOK || recorder.Body.Len() != 0 {
			t.Fatalf("download should abort before sending changed bytes: panic=%v status=%d body=%q", got, recorder.Code, recorder.Body.String())
		}
	}()
	handler.ServeHTTP(writer, request)
}

func TestAppleGroupIsPendingReviewAndExplicitlySelectable(t *testing.T) {
	app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
	routes := app.Routes()
	if !containsString(StandaloneGroups(routes), AppleAppGroup) {
		t.Fatal("standalone groups omitted apple-app")
	}
	f := newAppleFixture(t, AppleOptions{})
	all, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{All: true})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, group := range disabled {
		if group.Group == AppleAppGroup && group.NotReady == "Apple distribution is pending review" {
			found = true
		}
	}
	if !found || containsString(all.Enabled(), AppleAppGroup) {
		t.Fatalf("all did not withhold apple-app: %+v %v", disabled, all.Enabled())
	}
	explicit, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: []string{AppleAppGroup}})
	if err != nil || len(disabled) != 0 || !containsString(explicit.Enabled(), AppleAppGroup) {
		t.Fatalf("explicit selection: %v %+v %v", err, disabled, explicit.Enabled())
	}
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

func TestAppleReleaseDescriptionSizeLimitsAreExact(t *testing.T) {
	valid := appleJSON(t, appleReleaseFields(appleTestData))
	const sizeFailure = "invalid Apple release description size"
	load := func(raw string) error {
		app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
		t.Cleanup(app.Close)
		return app.Load(writeAppleReleaseRaw(t, raw, appleTestData))
	}
	if err := load(""); err == nil || err.Error() != sizeFailure {
		t.Fatalf("empty description: %v", err)
	}
	if err := load("{"); err == nil || err.Error() == sizeFailure {
		t.Fatalf("one-byte description was refused before it was read: %v", err)
	}
	if err := load(valid + strings.Repeat(" ", appleReleaseBytes-len(valid))); err != nil {
		t.Fatalf("description at the limit: %v", err)
	}
	if err := load(valid + strings.Repeat(" ", appleReleaseBytes-len(valid)+1)); err == nil || err.Error() != sizeFailure {
		t.Fatalf("description past the limit: %v", err)
	}
}

func TestAppleUndecodablePathsAreNeverMatchedAgainstRoutes(t *testing.T) {
	digest := api.Digest(appleTestData)
	f := newAppleFixture(t, AppleOptions{})
	if err := f.app.Load(writeAppleRelease(t, appleReleaseFields(appleTestData), appleTestData)); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{
		"/api/apple-app/%ff",
		"/api/apple-app/release%ff",
		"/api/apple-app/9-" + digest + ".ipa%ff",
		"/api/apple-app/manifest/%ff.plist",
	} {
		w := cookieFreeAppleRequest(t, f.router, http.MethodGet, path, appleTestOrigin.Host)
		if w.Code != http.StatusNotFound || w.Body.String() != `{"error":"Not found."}` || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d %s", path, w.Code, w.Body)
		}
	}
	if w := cookieFreeAppleRequest(t, f.router, http.MethodGet, "/api/apple-app/release", appleTestOrigin.Host); w.Code != http.StatusUnauthorized {
		t.Fatalf("a decodable path was not matched: %d %s", w.Code, w.Body)
	}
}
