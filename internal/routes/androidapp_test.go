package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"lantern/internal/api"
)

const sampleAPK = "abcdefghijk"

func writeAndroidRelease(t *testing.T, data, hash, homeServer string) string {
	t.Helper()
	dir := t.TempDir()
	raw, err := json.Marshal(androidReleaseManifest{
		androidRelease: androidRelease{
			SchemaVersion: 1, PackageName: "local.lantern.client", VersionCode: 12, VersionName: "2026.12.1",
			SizeBytes: int64(len(data)), SHA256: hash, MinSDK: 26, APKPath: "//wrong.example/payload",
		},
		HomeServer: homeServer,
	})
	if err != nil {
		t.Fatal(err)
	}
	for name, contents := range map[string]string{"release.json": string(raw), "lantern.apk": data} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestAndroidAppHTTP(t *testing.T) {
	f := newFixture(t)
	exec := func(statement string, args ...any) {
		t.Helper()
		if _, err := f.raw.Exec(statement, args...); err != nil {
			t.Fatal(err)
		}
	}
	var app AndroidApp
	digest := api.Digest(sampleAPK)
	routes := app.Routes()
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: StandaloneGroups(routes)})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	exec("UPDATE devices SET active_profile_id=NULL")
	exec("INSERT INTO native_devices (device_token,created_at) VALUES (?,?)", api.Digest(memberToken), now)
	path := androidAppPath + "12-" + digest + ".apk"
	serve := func(method, path, auth string, headers ...[2]string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, nil)
		switch auth {
		case "member":
			r.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
		case "paired":
			r.Header.Set("Authorization", "LanternDevice "+memberToken)
		case "cookie-as-bearer":
			r.Header.Set("Authorization", "LanternDevice "+ownerToken)
		}
		for _, h := range headers {
			r.Header.Add(h[0], h[1])
		}
		w := httptest.NewRecorder()
		if handler, ok := router.Claim(r); ok {
			handler.ServeHTTP(w, r)
		} else {
			t.Fatalf("no route for %s %s", method, path)
		}
		return w
	}
	for _, path := range []string{androidAppPath + "release", path} {
		for _, method := range []string{"GET", "HEAD"} {
			for _, auth := range []string{"", "cookie-as-bearer"} {
				if w := serve(method, path, auth); w.Code != 401 || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("%s %s refused: %d %v", method, path, w.Code, w.Header())
				}
			}
			if w := serve(method, path, "member"); w.Code != 404 || (method == "GET" && !strings.Contains(w.Body.String(), "android-package-unavailable")) ||
				(method == "HEAD" && w.Body.Len() != 0) {
				t.Fatalf("%s %s missing: %d %q", method, path, w.Code, w.Body)
			}
		}
	}
	t.Cleanup(app.Close)
	for _, homeServer := range []string{"", "https://lantern.example.net"} {
		app.Close()
		if err := app.Load(writeAndroidRelease(t, sampleAPK, digest, homeServer)); err != nil {
			t.Fatal(err)
		}
		for _, auth := range []string{"member", "paired"} {
			w := serve("GET", androidAppPath+"release", auth)
			var release androidReleaseManifest
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &release) != nil ||
				release != app.release || release.APKPath != path || release.HomeServer != homeServer ||
				strings.Contains(w.Body.String(), `"homeServer":`) != (homeServer != "") ||
				w.Header().Get("Cache-Control") != androidAppCache ||
				w.Header().Get("Content-Type") != "application/json" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("%s: %d %v %s", auth, w.Code, w.Header(), w.Body)
			}
		}
	}
	if w := serve("HEAD", androidAppPath+"release", "member"); w.Code != 200 || w.Body.Len() != 0 {
		t.Fatalf("HEAD release: %d %s", w.Code, w.Body)
	}
	etag := `"` + digest + `"`
	for _, test := range []struct {
		name, method, rangeHeader, ifRange, ifNoneMatch string
		status                                          int
		text, length, contentRange                      string
	}{
		{name: "GET", method: "GET", status: 200, text: sampleAPK, length: "11"},
		{name: "HEAD ignores range", method: "HEAD", rangeHeader: "bytes=4-6", status: 200, length: "11"},
		{name: "range", method: "GET", rangeHeader: "bytes=4-6", status: 206, text: "efg", length: "3", contentRange: "bytes 4-6/11"},
		{name: "suffix", method: "GET", rangeHeader: "bytes=-2", status: 206, text: "jk", length: "2", contentRange: "bytes 9-10/11"},
		{name: "valid If-Range", method: "GET", rangeHeader: "bytes=7-", ifRange: etag, status: 206, text: "hijk", length: "4", contentRange: "bytes 7-10/11"},
		{name: "stale If-Range", method: "GET", rangeHeader: "bytes=2-4", ifRange: `"old"`, status: 200, text: sampleAPK, length: "11"},
		{name: "not modified", method: "GET", rangeHeader: "bytes=100-", ifNoneMatch: `"old", W/` + etag, status: 304},
		{name: "invalid range", method: "GET", rangeHeader: "bytes=11-", status: 416, contentRange: "bytes */11"},
		{name: "multiple ranges", method: "GET", rangeHeader: "bytes=1-2,4-6", status: 416, contentRange: "bytes */11"},
	} {
		t.Run(test.name, func(t *testing.T) {
			w := serve(test.method, path, "paired", [2]string{"Range", test.rangeHeader}, [2]string{"If-Range", test.ifRange}, [2]string{"If-None-Match", test.ifNoneMatch})
			if w.Code != test.status || w.Body.String() != test.text || w.Header().Get("Content-Range") != test.contentRange ||
				w.Header().Get("Content-Length") != test.length || w.Header().Get("Cache-Control") != androidAppCache ||
				w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("%d %v %q", w.Code, w.Header(), w.Body)
			}
			if w.Code == 200 || w.Code == 206 {
				if w.Header().Get("Content-Type") != androidAPKType || w.Header().Get("ETag") != etag ||
					w.Header().Get("Accept-Ranges") != "bytes" || w.Header().Get("Content-Disposition") != `attachment; filename="lantern-2026.12.1.apk"` {
					t.Fatal(w.Header())
				}
			}
		})
	}
	if w := serve("GET", androidAppPath+"11-"+digest+".apk", "member"); w.Code != 404 {
		t.Fatalf("stale path: %d", w.Code)
	}
	if w := serve("GET", path, ""); w.Code != 401 {
		t.Fatalf("public download: %d", w.Code)
	}
	exec("UPDATE account_sessions SET expires_at=? WHERE device_token=?", now-1, api.Digest(memberToken))
	if w := serve("GET", path, "paired"); w.Code != 401 {
		t.Fatalf("expired household: %d", w.Code)
	}
	exec("DELETE FROM account_sessions WHERE device_token=?", api.Digest(ownerToken))
	if w := serve("GET", androidAppPath+"release", "member"); w.Code != 401 {
		t.Fatalf("revoked household: %d", w.Code)
	}
}

func TestAndroidAppRejectsUnverifiedArtifacts(t *testing.T) {
	for _, test := range []string{"digest", "missing", "symlink", "in-place edit"} {
		t.Run(test, func(t *testing.T) {
			hash := api.Digest(sampleAPK)
			if test == "digest" {
				hash = api.Digest("something else")
			}
			dir := writeAndroidRelease(t, sampleAPK, hash, "")
			apk := filepath.Join(dir, "lantern.apk")
			if test == "missing" || test == "symlink" {
				if err := os.Remove(apk); err != nil {
					t.Fatal(err)
				}
			}
			if test == "symlink" {
				source := filepath.Join(writeAndroidRelease(t, sampleAPK, hash, ""), "lantern.apk")
				if err := os.Symlink(source, apk); err != nil {
					t.Fatal(err)
				}
			}
			var app AndroidApp
			err := app.Load(dir)
			if test != "in-place edit" {
				if err == nil || app.file != nil {
					app.Close()
					t.Fatal("unverified artifact was loaded")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer app.Close()
			if err := os.WriteFile(apk, []byte("12345678901"), 0600); err != nil {
				t.Fatal(err)
			}
			f := newFixture(t)
			router, _, err := api.NewRouter(t.Context(), f.kernel, app.Routes(), api.Selection{Groups: []string{AndroidAppGroup}})
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest("GET", androidAppPath+"release", nil)
			req.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
			handler, ok := router.Claim(req)
			if !ok {
				t.Fatal("release route not claimed")
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != 404 {
				t.Fatalf("changed file remains advertised: %d", w.Code)
			}
		})
	}
}

func TestAndroidPackageChangeTimeAheadOfClock(t *testing.T) {
	done := make(chan error, 1)
	go func() {
		done <- waitUntilLaterChangesGetNewTimestamps(syscall.Timespec{Sec: time.Now().Add(time.Minute).Unix()})
	}()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("accepted a package timestamp ahead of the system clock")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("waiting for package timestamps blocked startup")
	}
}

type androidEditOnHeader struct {
	*httptest.ResponseRecorder
	edit func()
}

func (w androidEditOnHeader) WriteHeader(status int) {
	w.ResponseRecorder.WriteHeader(status)
	w.edit()
}

func TestAndroidDownloadAbortsWhenPackageChangesAfterAdmission(t *testing.T) {
	digest := api.Digest(sampleAPK)
	dir := writeAndroidRelease(t, sampleAPK, digest, "")
	var app AndroidApp
	if err := app.Load(dir); err != nil {
		t.Fatal(err)
	}
	defer app.Close()

	f := newFixture(t)
	router, _, err := api.NewRouter(t.Context(), f.kernel, app.Routes(), api.Selection{Groups: []string{AndroidAppGroup}})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, app.release.APKPath, nil)
	req.AddCookie(&http.Cookie{Name: "lantern_device", Value: ownerToken})
	handler, ok := router.Claim(req)
	if !ok {
		t.Fatal("download route not claimed")
	}
	recorder := httptest.NewRecorder()
	writer := androidEditOnHeader{ResponseRecorder: recorder, edit: func() {
		apk := filepath.Join(dir, "lantern.apk")
		if err := os.WriteFile(apk, []byte("12345678901"), 0600); err != nil {
			t.Fatal(err)
		}
		mtime := time.Unix(app.identity.Mtim.Sec, app.identity.Mtim.Nsec)
		if err := os.Chtimes(apk, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}}
	defer func() {
		if got := recover(); got != http.ErrAbortHandler || recorder.Code != http.StatusOK || recorder.Body.Len() != 0 {
			t.Fatalf("download should abort before sending changed bytes: panic=%v status=%d body=%q", got, recorder.Code, recorder.Body.String())
		}
	}()
	handler.ServeHTTP(writer, req)
}
