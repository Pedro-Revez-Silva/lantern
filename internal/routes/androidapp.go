package routes

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
)

const (
	AndroidAppGroup = "android-app"
	androidAppPath  = "/api/android-app/"
	androidAPKType  = "application/vnd.android.package-archive"
	androidAPKLimit = 256 << 20
	androidAppCache = "private, no-store"
)

var (
	androidVersionName = regexp.MustCompile(`^[a-zA-Z0-9._+-]{1,64}$`)
	androidSHA256      = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type androidRelease struct {
	SchemaVersion int    `json:"schemaVersion"`
	PackageName   string `json:"packageName"`
	VersionCode   int    `json:"versionCode"`
	VersionName   string `json:"versionName"`
	SizeBytes     int64  `json:"sizeBytes"`
	SHA256        string `json:"sha256"`
	MinSDK        int    `json:"minSdk"`
	APKPath       string `json:"apkPath"`
}

type androidReleaseManifest struct {
	androidRelease
	HomeServer string `json:"homeServer,omitempty"`
}

type AndroidApp struct {
	release  androidReleaseManifest
	file     *os.File
	identity syscall.Stat_t
}

func (a *AndroidApp) Routes() []api.Route {
	var routes []api.Route
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		routes = append(routes,
			api.Route{Group: AndroidAppGroup, Method: method, Path: "android-app/release", Access: api.DeviceAccess, Handle: a.describe},
			api.Route{Group: AndroidAppGroup, Method: method, Path: "android-app/:apk", Except: []string{"android-app/release"}, Access: api.DeviceAccess, Handle: a.download},
		)
	}
	for i := range routes {
		routes[i].NotReady = "Android distribution is pending review"
	}
	return routes
}

func openAndroidArtifact(directory, name string) (*os.File, syscall.Stat_t, error) {
	file, err := os.OpenFile(filepath.Join(directory, name), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, syscall.Stat_t{}, err
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(int(file.Fd()), &info); err != nil {
		file.Close()
		return nil, info, err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG {
		file.Close()
		return nil, info, fmt.Errorf("%s must be a regular file", name)
	}
	return file, info, nil
}

func (a *AndroidApp) Load(directory string) error {
	if directory == "" {
		return nil
	}
	manifest, _, err := openAndroidArtifact(directory, "release.json")
	if err != nil {
		return err
	}
	defer manifest.Close()
	raw, err := io.ReadAll(io.LimitReader(manifest, 4097))
	if err != nil {
		return err
	}
	var release androidReleaseManifest
	if len(raw) > 4096 || json.Unmarshal(raw, &release) != nil ||
		release.SchemaVersion != 1 || release.PackageName != "local.lantern.client" ||
		release.VersionCode < 1 || release.VersionCode > 2100000000 ||
		!androidVersionName.MatchString(release.VersionName) || !androidSHA256.MatchString(release.SHA256) ||
		release.SizeBytes < 1 || release.SizeBytes > androidAPKLimit || release.MinSDK < 26 || release.MinSDK > 10000 {
		return errors.New("invalid Android release description")
	}
	file, info, err := openAndroidArtifact(directory, "lantern.apk")
	if err != nil {
		return err
	}
	keep := false
	defer func() {
		if !keep {
			file.Close()
		}
	}()
	hash := sha256.New()
	var verified syscall.Stat_t
	if info.Size != release.SizeBytes {
		return errors.New("Android package size does not match the release description")
	}
	if err := waitUntilLaterChangesGetNewTimestamps(info.Ctim); err != nil {
		return err
	}
	n, err := io.Copy(hash, io.LimitReader(file, release.SizeBytes+1))
	if err != nil || n != release.SizeBytes || hex.EncodeToString(hash.Sum(nil)) != release.SHA256 ||
		syscall.Fstat(int(file.Fd()), &verified) != nil || !sameReadIdentity(info, verified) || info.Ctim != verified.Ctim {
		return errors.New("Android package could not be verified against the release description")
	}
	release.APKPath = fmt.Sprintf("%s%d-%s.apk", androidAppPath, release.VersionCode, release.SHA256)
	a.release, a.file, a.identity = release, file, verified
	keep = true
	return nil
}

func waitUntilLaterChangesGetNewTimestamps(changed syscall.Timespec) error {
	deadline := time.Now().Add(time.Second + time.Millisecond)
	for {
		var now unix.Timespec
		if err := unix.ClockGettime(unix.CLOCK_REALTIME_COARSE, &now); err != nil {
			return err
		}
		if now.Sec > changed.Sec {
			return nil
		}
		remaining := time.Until(deadline)
		if now.Sec < changed.Sec || remaining <= 0 {
			return errors.New("Android package change time is not older than the system clock")
		}
		time.Sleep(min(remaining, time.Second-time.Duration(now.Nsec)+time.Millisecond))
	}
}

func (a *AndroidApp) Close() {
	if a.file != nil {
		a.file.Close()
	}
}

func androidPackageAvailable(r *api.Request, a *AndroidApp) error {
	if err := r.ReadSession(func(s *api.Session) error {
		if s.Device == "" {
			return api.Fail(http.StatusUnauthorized, api.MessageSignIn)
		}
		var grant int
		err := s.QueryRow(`SELECT 1 FROM account_sessions s JOIN accounts a ON a.id=s.account_id
			WHERE s.device_token=? AND s.expires_at>? AND a.disabled=0 AND a.id<>? LIMIT 1`,
			s.Device, s.Now(), api.DemoHousehold).Scan(&grant)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(http.StatusUnauthorized, api.MessageSignIn)
		}
		return err
	}); err != nil {
		return err
	}
	if a.file != nil {
		var present syscall.Stat_t
		if syscall.Fstat(int(a.file.Fd()), &present) == nil &&
			sameReadIdentity(a.identity, present) && a.identity.Ctim == present.Ctim {
			return nil
		}
	}
	return unavailableAndroidPackage()
}

func unavailableAndroidPackage() error {
	return &api.Error{Status: http.StatusNotFound, Code: "android-package-unavailable", Message: "This Android package is unavailable."}
}

func (a *AndroidApp) describe(r *api.Request) (api.Response, error) {
	if err := androidPackageAvailable(r, a); err != nil {
		return api.Response{}, err
	}
	response := api.JSON(a.release.androidRelease)
	if a.release.HomeServer != "" {
		response.Body = a.release
	}
	response.CacheControl = androidAppCache
	return response, nil
}

func (a *AndroidApp) download(r *api.Request) (api.Response, error) {
	if err := androidPackageAvailable(r, a); err != nil {
		return api.Response{}, err
	}
	if r.Param("apk") != strings.TrimPrefix(a.release.APKPath, androidAppPath) {
		return api.Response{}, unavailableAndroidPackage()
	}
	etag := `"` + a.release.SHA256 + `"`
	for tag := range strings.SplitSeq(strings.Join(r.HTTP.Header.Values("If-None-Match"), ","), ",") {
		if tag = strings.TrimSpace(tag); tag == "*" || strings.TrimPrefix(tag, "W/") == etag {
			return api.Response{Status: http.StatusNotModified, CacheControl: androidAppCache, Stream: func(w http.ResponseWriter, status int) {
				w.Header().Del("Content-Type")
				w.Header().Set("ETag", etag)
				w.WriteHeader(status)
			}}, nil
		}
	}

	size := a.release.SizeBytes
	var span *byteRange
	if conditional := r.HTTP.Header.Get("If-Range"); r.HTTP.Method == http.MethodGet && (conditional == "" || conditional == etag) {
		var valid bool
		span, valid = parseRange(r.HTTP.Header.Values("Range"), size)
		if !valid {
			return api.Response{Status: http.StatusRequestedRangeNotSatisfiable, CacheControl: androidAppCache, Stream: func(w http.ResponseWriter, status int) {
				w.Header().Del("Content-Type")
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
				w.Header().Set("Accept-Ranges", "bytes")
				w.WriteHeader(status)
			}}, nil
		}
	}
	body := &fileBody{file: a.file, identity: a.identity, requireChangeTime: true, end: size}
	status := http.StatusOK
	if span != nil {
		status = http.StatusPartialContent
		body.position, body.end = span.start, span.end+1
	}
	return api.Response{Status: status, CacheControl: androidAppCache, ContentType: androidAPKType, Stream: func(w http.ResponseWriter, status int) {
		h := w.Header()
		h.Set("ETag", etag)
		h.Set("Accept-Ranges", "bytes")
		h.Set("Content-Disposition", `attachment; filename="lantern-`+a.release.VersionName+`.apk"`)
		h.Set("Content-Length", strconv.FormatInt(body.end-body.position, 10))
		if span != nil {
			h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", span.start, span.end, size))
		}
		w.WriteHeader(status)
		for r.HTTP.Method == http.MethodGet && body.position < body.end && r.Context().Err() == nil {
			chunk, err := body.next()
			if err != nil {
				panic(http.ErrAbortHandler)
			}
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}}, nil
}
