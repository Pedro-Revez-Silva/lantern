package routes

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/origin"
)

const (
	AppleAppGroup         = "apple-app"
	appleAppPath          = "/api/apple-app/"
	appleIPAType          = "application/octet-stream"
	appleIPALimit         = 268435456
	appleAppCache         = "private, no-store"
	appleReleaseBytes     = 4096
	appleBundleID         = "local.lantern.apple"
	appleManifestTemplate = "/api/apple-app/manifest/{ticket}.plist"
	appleAltstoreTemplate = "/api/apple-app/altstore/{ticket}.json"
)

var (
	appleVersionName     = regexp.MustCompile(`^(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})$`)
	appleMinOS           = regexp.MustCompile(`^(?:1[7-9]|[2-9][0-9])\.(?:0|[1-9][0-9]?)(?:\.(?:0|[1-9][0-9]?))?$`)
	appleSHA256          = regexp.MustCompile(`^[0-9a-f]{64}$`)
	appleGrantID         = regexp.MustCompile(`^[a-f0-9]{32}$`)
	appleAllowedEntitlem = map[string]struct{}{}
	appleAllowedPrivacy  = map[string]struct{}{"NSLocalNetworkUsageDescription": {}}
	appleReserved        = []string{
		"apple-app/release",
		"apple-app/install-ticket",
		"apple-app/manifest",
		"apple-app/download",
		"apple-app/altstore-grants",
		"apple-app/altstore",
	}
)

type appleAppPermissions struct {
	Entitlements []string
	Privacy      map[string]string
}

type appleReleaseFile struct {
	SchemaVersion         int
	BundleID              string
	BuildNumber           int
	VersionName           string
	SHA256                string
	SizeBytes             int64
	MinOSVersion          string
	HomeServer            string
	DistributionKind      string
	PublishedAt           string
	ProvisioningExpiresAt *string
	AppPermissions        *appleAppPermissions
}

type appleRelease struct {
	SchemaVersion         int                  `json:"schemaVersion"`
	BundleID              string               `json:"bundleId"`
	BuildNumber           int                  `json:"buildNumber"`
	VersionName           string               `json:"versionName"`
	SHA256                string               `json:"sha256"`
	SizeBytes             int64                `json:"sizeBytes"`
	MinOSVersion          string               `json:"minOSVersion"`
	IPAPath               string               `json:"ipaPath"`
	ManifestPath          *string              `json:"manifestPath"`
	AltstoreSourcePath    *string              `json:"altstoreSourcePath"`
	HomeServer            string               `json:"homeServer"`
	DistributionKind      string               `json:"distributionKind"`
	PublishedAt           time.Time            `json:"-"`
	ProvisioningExpiresAt *time.Time           `json:"-"`
	AppPermissions        *appleAppPermissions `json:"-"`
}

type AppleOptions struct {
	Now               func() time.Time
	Random            io.Reader
	PublicOrigin      origin.Origin
	SourceStateDir    string
	EnterpriseEnabled bool
}

type appleRandom struct {
	mu     sync.Mutex
	reader io.Reader
}

func (r *appleRandom) fill(dst []byte) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, err := io.ReadFull(r.reader, dst)
	return err
}

type AppleApp struct {
	options  AppleOptions
	random   *appleRandom
	now      func() time.Time
	mu       sync.RWMutex
	release  appleRelease
	file     *os.File
	identity syscall.Stat_t
	tickets  *ticketStore
	sources  *sourceRegistry
	owned    atomic.Bool
}

func NewAppleApp(options AppleOptions) *AppleApp {
	now := options.Now
	if now == nil {
		now = time.Now
	}
	reader := options.Random
	if reader == nil {
		reader = rand.Reader
	}
	random := &appleRandom{reader: reader}
	return &AppleApp{
		options: options,
		random:  random,
		now:     now,
		tickets: newTicketStore(random, now),
		sources: newSourceRegistry(options.SourceStateDir, random, now),
	}
}

func (a *AppleApp) OwnSelections(kernel *api.Kernel) bool {
	if kernel == nil || !kernel.Standalone() {
		return false
	}
	if a.owned.CompareAndSwap(false, true) {
		kernel.OnSelectionChange(a.tickets.invalidate)
	}
	return true
}

func (a *AppleApp) otaAvailable() bool {
	return a.owned.Load()
}

func (a *AppleApp) Routes() []api.Route {
	var routes []api.Route
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		routes = append(routes, api.Route{Group: AppleAppGroup, Method: method, Path: "apple-app/release", Access: api.DeviceAccess, Handle: a.describe})
	}
	routes = append(routes, api.Route{Group: AppleAppGroup, Method: http.MethodPost, Path: "apple-app/install-ticket", Access: api.ProfileAccess, Tables: appleSessionTables, Handle: a.issueTicket})
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		routes = append(routes,
			api.Route{Group: AppleAppGroup, Method: method, Path: "apple-app/manifest/:manifest", Access: api.OpenAccess, Tables: appleSessionTables, Handle: a.manifest},
			api.Route{Group: AppleAppGroup, Method: method, Path: "apple-app/download/:ticket/:ipa", Access: api.OpenAccess, Tables: appleSessionTables, Handle: a.ticketDownload},
		)
	}
	routes = append(routes,
		api.Route{Group: AppleAppGroup, Method: http.MethodPost, Path: "apple-app/altstore-grants", Access: api.ProfileAccess, Tables: appleSessionTables, Handle: a.createSource},
		api.Route{Group: AppleAppGroup, Method: http.MethodGet, Path: "apple-app/altstore-grants", Access: api.ProfileAccess, Tables: appleSessionTables, Handle: a.listSources},
		api.Route{Group: AppleAppGroup, Method: http.MethodDelete, Path: "apple-app/altstore-grants/:id", Access: api.ProfileAccess, Tables: appleSessionTables, Handle: a.revokeSource},
	)
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		routes = append(routes,
			api.Route{Group: AppleAppGroup, Method: method, Path: "apple-app/altstore/download/:proof/:ipa", Access: api.OpenAccess, Tables: appleSessionTables, Handle: a.sourceDownload},
			api.Route{Group: AppleAppGroup, Method: method, Path: "apple-app/altstore/:source", Access: api.OpenAccess, Tables: appleSessionTables, Handle: a.sourceJSON},
		)
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		routes = append(routes, api.Route{Group: AppleAppGroup, Method: method, Path: "apple-app/:ipa", Except: appleReserved, Access: api.DeviceAccess, Handle: a.download})
	}
	for i := range routes {
		routes[i].NotReady = "Apple distribution is pending review"
	}
	return routes
}

func openAppleArtifact(dirfd int, name string) (*os.File, syscall.Stat_t, error) {
	fd, err := unix.Openat(dirfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, syscall.Stat_t{}, err
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		unix.Close(fd)
		return nil, info, err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG {
		unix.Close(fd)
		return nil, info, fmt.Errorf("%s must be a regular file", name)
	}
	return os.NewFile(uintptr(fd), name), info, nil
}

func (a *AppleApp) Load(directory string) error {
	if directory == "" {
		return nil
	}
	if !filepath.IsAbs(directory) {
		return errors.New("Apple release directory must be absolute")
	}
	dirfd, err := unix.Open(directory, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer unix.Close(dirfd)
	manifestFile, manifestInfo, err := openAppleArtifact(dirfd, "release.json")
	if err != nil {
		return err
	}
	defer manifestFile.Close()
	if manifestInfo.Size < 1 || manifestInfo.Size > appleReleaseBytes {
		return errors.New("invalid Apple release description size")
	}
	raw, err := io.ReadAll(io.LimitReader(manifestFile, appleReleaseBytes+1))
	if err != nil {
		return err
	}
	var verifiedManifest syscall.Stat_t
	if len(raw) < 1 || len(raw) > appleReleaseBytes || int64(len(raw)) != manifestInfo.Size ||
		syscall.Fstat(int(manifestFile.Fd()), &verifiedManifest) != nil || !sameReadIdentity(manifestInfo, verifiedManifest) ||
		manifestInfo.Ctim != verifiedManifest.Ctim {
		return errors.New("Apple release description could not be read consistently")
	}
	file, err := parseAppleReleaseFile(raw)
	if err != nil {
		return err
	}
	if !appleOriginValid(a.options.PublicOrigin) {
		return errors.New("Apple distribution requires a canonical HTTPS public origin")
	}
	if file.HomeServer != a.options.PublicOrigin.String() {
		return errors.New("Apple release home server does not match the configured public origin")
	}
	release, err := buildAppleRelease(file, a.options)
	if err != nil {
		return err
	}
	if release.ProvisioningExpiresAt != nil && !a.now().Before(*release.ProvisioningExpiresAt) {
		return errors.New("Apple release provisioning has expired")
	}
	ipa, info, err := openAppleArtifact(dirfd, "lantern.ipa")
	if err != nil {
		return err
	}
	keep := false
	defer func() {
		if !keep {
			ipa.Close()
		}
	}()
	if info.Size != release.SizeBytes {
		return errors.New("Apple package size does not match the release description")
	}
	if err := waitUntilLaterChangesGetNewTimestamps(info.Ctim); err != nil {
		return err
	}
	hash := sha256.New()
	n, err := io.Copy(hash, io.LimitReader(ipa, release.SizeBytes+1))
	if err != nil || n != release.SizeBytes || hex.EncodeToString(hash.Sum(nil)) != release.SHA256 {
		return errors.New("Apple package could not be verified against the release description")
	}
	if err := inspectAppleIPA(ipa, release.SizeBytes, release); err != nil {
		return err
	}
	var verified syscall.Stat_t
	if syscall.Fstat(int(ipa.Fd()), &verified) != nil || !sameReadIdentity(info, verified) || info.Ctim != verified.Ctim {
		return errors.New("Apple package could not be verified against the release description")
	}
	a.mu.Lock()
	previous := a.file
	a.release, a.file, a.identity = release, ipa, verified
	a.mu.Unlock()
	if previous != nil {
		previous.Close()
	}
	keep = true
	return nil
}

func (a *AppleApp) Close() {
	a.mu.Lock()
	file := a.file
	a.file = nil
	a.release = appleRelease{}
	a.identity = syscall.Stat_t{}
	a.mu.Unlock()
	if a.tickets != nil {
		a.tickets.clear()
	}
	if file != nil {
		file.Close()
	}
}

func (a *AppleApp) snapshot() (appleRelease, *os.File, syscall.Stat_t, bool) {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if a.file == nil || a.release.SchemaVersion == 0 {
		return appleRelease{}, nil, syscall.Stat_t{}, false
	}
	if a.release.ProvisioningExpiresAt != nil && !a.now().Before(*a.release.ProvisioningExpiresAt) {
		return appleRelease{}, nil, syscall.Stat_t{}, false
	}
	var present syscall.Stat_t
	if syscall.Fstat(int(a.file.Fd()), &present) != nil || !sameReadIdentity(a.identity, present) || a.identity.Ctim != present.Ctim {
		return appleRelease{}, nil, syscall.Stat_t{}, false
	}
	return a.release, a.file, a.identity, true
}

func (a *AppleApp) altstoreAvailable() bool {
	return a.sources != nil && a.sources.healthy()
}

func appleOriginValid(originValue origin.Origin) bool {
	if originValue.IsZero() || !originValue.Secure() || !origin.StrictAuthority(originValue.Host) {
		return false
	}
	canonical, err := origin.Canonical("https", originValue.Host)
	return err == nil && canonical == originValue
}

func appleHomeServerValid(value string) bool {
	if !strings.HasPrefix(value, "https://") || strings.ContainsAny(value, " \t\r\n\\") {
		return false
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme != "https" || parsed.User != nil || parsed.Path != "" ||
		parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || parsed.Host == "" {
		return false
	}
	canonical, err := origin.Canonical("https", parsed.Host)
	if err != nil || !origin.StrictAuthority(canonical.Host) {
		return false
	}
	return canonical.String() == value
}

func (a *AppleApp) validOrigin(r *api.Request) bool {
	if !appleOriginValid(a.options.PublicOrigin) {
		return false
	}
	return r.ExternalOrigin() == a.options.PublicOrigin
}

func appleExactPath(r *api.Request, expected string) bool {
	if expected == "" || !strings.HasPrefix(expected, "/") || r.HTTP.URL == nil {
		return false
	}
	for i := 0; i < len(expected); i++ {
		if expected[i] < 0x21 || expected[i] > 0x7e {
			return false
		}
	}
	url := r.HTTP.URL
	if url.EscapedPath() != expected || url.Path != expected || url.RawQuery != "" || url.Fragment != "" || url.Opaque != "" {
		return false
	}
	target := r.HTTP.RequestURI
	if target == "" {
		target = url.RequestURI()
	}
	return target == expected
}

func decodeAppleStrictJSON(raw []byte) (map[string]any, error) {
	if !utf8.Valid(raw) {
		return nil, errors.New("invalid UTF-8 JSON")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	value, err := readAppleJSONValue(decoder)
	if err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return nil, errors.New("trailing JSON value")
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("JSON value must be an object")
	}
	return object, nil
}

func readAppleJSONValue(decoder *json.Decoder) (any, error) {
	tok, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return tok, nil
	}
	switch delim {
	case '{':
		object := map[string]any{}
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return nil, err
			}
			key, ok := keyToken.(string)
			if !ok {
				return nil, errors.New("JSON object key must be a string")
			}
			if _, exists := object[key]; exists {
				return nil, errors.New("duplicate JSON object key")
			}
			value, err := readAppleJSONValue(decoder)
			if err != nil {
				return nil, err
			}
			object[key] = value
		}
		end, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		if end != json.Delim('}') {
			return nil, errors.New("unterminated JSON object")
		}
		return object, nil
	case '[':
		array := []any{}
		for decoder.More() {
			value, err := readAppleJSONValue(decoder)
			if err != nil {
				return nil, err
			}
			array = append(array, value)
		}
		end, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		if end != json.Delim(']') {
			return nil, errors.New("unterminated JSON array")
		}
		return array, nil
	}
	return nil, errors.New("unexpected JSON delimiter")
}

func appleDecimalValue(value any) (uint64, bool) {
	number, ok := value.(json.Number)
	if !ok {
		return 0, false
	}
	text := string(number)
	if text == "" || (len(text) > 1 && text[0] == '0') {
		return 0, false
	}
	for i := 0; i < len(text); i++ {
		if text[i] < '0' || text[i] > '9' {
			return 0, false
		}
	}
	parsed, err := strconv.ParseUint(text, 10, 64)
	if err != nil {
		return 0, false
	}
	return parsed, true
}

func appleIntField(object map[string]any, key string, minimum, maximum uint64) (uint64, bool) {
	value, ok := object[key]
	if !ok {
		return 0, false
	}
	parsed, ok := appleDecimalValue(value)
	if !ok || parsed < minimum || parsed > maximum {
		return 0, false
	}
	return parsed, true
}

func appleStringField(object map[string]any, key string) (string, bool) {
	value, ok := object[key]
	if !ok {
		return "", false
	}
	text, ok := value.(string)
	return text, ok
}

func parseAppleDate(text string) (time.Time, bool) {
	parsed, err := time.Parse(time.RFC3339, text)
	if err != nil {
		return time.Time{}, false
	}
	utc := parsed.UTC()
	if utc.Format("2006-01-02T15:04:05Z") != text {
		return time.Time{}, false
	}
	return utc, true
}

func parseApplePermissions(object map[string]any) (*appleAppPermissions, error) {
	if len(object) != 2 {
		return nil, errors.New("invalid Apple app permissions fields")
	}
	entitlementsValue, hasEntitlements := object["entitlements"]
	privacyValue, hasPrivacy := object["privacy"]
	if !hasEntitlements || !hasPrivacy {
		return nil, errors.New("missing Apple app permissions fields")
	}
	rawEntitlements, ok := entitlementsValue.([]any)
	if !ok {
		return nil, errors.New("Apple entitlements must be an array")
	}
	entitlements := make([]string, 0, len(rawEntitlements))
	seenEntitlements := map[string]bool{}
	for _, raw := range rawEntitlements {
		item, ok := raw.(string)
		if !ok || item == "" || strings.ContainsRune(item, 0) {
			return nil, errors.New("invalid Apple entitlement")
		}
		if _, allowed := appleAllowedEntitlem[item]; !allowed || seenEntitlements[item] {
			return nil, errors.New("unapproved Apple entitlement")
		}
		seenEntitlements[item] = true
		entitlements = append(entitlements, item)
	}
	rawPrivacy, ok := privacyValue.(map[string]any)
	if !ok {
		return nil, errors.New("Apple privacy permissions must be an object")
	}
	privacy := make(map[string]string, len(rawPrivacy))
	for key, raw := range rawPrivacy {
		if _, allowed := appleAllowedPrivacy[key]; !allowed {
			return nil, errors.New("invalid Apple privacy permission key")
		}
		text, ok := raw.(string)
		if !ok || strings.TrimSpace(text) == "" || strings.ContainsRune(text, 0) {
			return nil, errors.New("invalid Apple privacy permission description")
		}
		privacy[key] = text
	}
	return &appleAppPermissions{Entitlements: entitlements, Privacy: privacy}, nil
}

func parseAppleReleaseFile(raw []byte) (appleReleaseFile, error) {
	var file appleReleaseFile
	object, err := decodeAppleStrictJSON(raw)
	if err != nil {
		return file, err
	}
	allowed := map[string]bool{
		"schemaVersion": true, "bundleId": true, "buildNumber": true, "versionName": true, "sha256": true,
		"sizeBytes": true, "minOSVersion": true, "homeServer": true, "distributionKind": true,
		"publishedAt": true, "provisioningExpiresAt": true, "appPermissions": true,
	}
	for key := range object {
		if !allowed[key] {
			return file, errors.New("unknown Apple release field")
		}
	}
	for _, key := range []string{"schemaVersion", "bundleId", "buildNumber", "versionName", "sha256", "sizeBytes", "minOSVersion", "homeServer", "distributionKind", "publishedAt", "provisioningExpiresAt"} {
		if _, ok := object[key]; !ok {
			return file, errors.New("missing Apple release field")
		}
	}
	schema, ok := appleIntField(object, "schemaVersion", 1, 1)
	if !ok {
		return file, errors.New("invalid Apple release schema")
	}
	file.SchemaVersion = int(schema)
	bundleID, ok := appleStringField(object, "bundleId")
	if !ok || bundleID != appleBundleID {
		return file, errors.New("invalid Apple bundle identifier")
	}
	file.BundleID = bundleID
	build, ok := appleIntField(object, "buildNumber", 1, 9999)
	if !ok {
		return file, errors.New("invalid Apple build number")
	}
	file.BuildNumber = int(build)
	versionName, ok := appleStringField(object, "versionName")
	if !ok || !appleVersionName.MatchString(versionName) {
		return file, errors.New("invalid Apple version name")
	}
	file.VersionName = versionName
	digest, ok := appleStringField(object, "sha256")
	if !ok || !appleSHA256.MatchString(digest) {
		return file, errors.New("invalid Apple package digest")
	}
	file.SHA256 = digest
	size, ok := appleIntField(object, "sizeBytes", 1, appleIPALimit)
	if !ok {
		return file, errors.New("invalid Apple package size")
	}
	file.SizeBytes = int64(size)
	minOS, ok := appleStringField(object, "minOSVersion")
	if !ok || !appleMinOS.MatchString(minOS) {
		return file, errors.New("invalid Apple minimum OS version")
	}
	file.MinOSVersion = minOS
	homeServer, ok := appleStringField(object, "homeServer")
	if !ok || !appleHomeServerValid(homeServer) {
		return file, errors.New("invalid Apple home server")
	}
	file.HomeServer = homeServer
	kind, ok := appleStringField(object, "distributionKind")
	if !ok || (kind != "adhoc" && kind != "enterprise" && kind != "sideload") {
		return file, errors.New("invalid Apple distribution kind")
	}
	file.DistributionKind = kind
	publishedAt, ok := appleStringField(object, "publishedAt")
	if !ok {
		return file, errors.New("invalid Apple publication time")
	}
	if _, ok := parseAppleDate(publishedAt); !ok {
		return file, errors.New("invalid Apple publication time")
	}
	file.PublishedAt = publishedAt
	if kind == "sideload" {
		provisioning, exists := object["provisioningExpiresAt"]
		if !exists || provisioning != nil {
			return file, errors.New("a sideload release cannot have a provisioning expiry")
		}
		rawPermissions, ok := object["appPermissions"].(map[string]any)
		if !ok {
			return file, errors.New("a sideload release requires app permissions")
		}
		permissions, err := parseApplePermissions(rawPermissions)
		if err != nil {
			return file, err
		}
		file.AppPermissions = permissions
	} else {
		if _, exists := object["appPermissions"]; exists {
			return file, errors.New("only a sideload release can have app permissions")
		}
		provisioning, ok := appleStringField(object, "provisioningExpiresAt")
		if !ok {
			return file, errors.New("a signed release requires a provisioning expiry")
		}
		if _, ok := parseAppleDate(provisioning); !ok {
			return file, errors.New("invalid Apple provisioning expiry")
		}
		file.ProvisioningExpiresAt = &provisioning
	}
	return file, nil
}

func buildAppleRelease(file appleReleaseFile, options AppleOptions) (appleRelease, error) {
	var release appleRelease
	if !appleOriginValid(options.PublicOrigin) {
		return release, errors.New("Apple distribution requires a canonical HTTPS public origin")
	}
	if !appleHomeServerValid(file.HomeServer) || file.HomeServer != options.PublicOrigin.String() {
		return release, errors.New("Apple release home server does not match the configured public origin")
	}
	if file.DistributionKind == "enterprise" && !options.EnterpriseEnabled {
		return release, errors.New("enterprise Apple distribution is not enabled")
	}
	if file.DistributionKind == "sideload" && file.AppPermissions == nil {
		return release, errors.New("a sideload release requires app permissions")
	}
	if file.DistributionKind != "sideload" && file.AppPermissions != nil {
		return release, errors.New("only a sideload release can have app permissions")
	}
	publishedAt, ok := parseAppleDate(file.PublishedAt)
	if !ok {
		return release, errors.New("invalid Apple publication time")
	}
	var provisioningExpiresAt *time.Time
	if file.ProvisioningExpiresAt != nil {
		parsed, ok := parseAppleDate(*file.ProvisioningExpiresAt)
		if !ok {
			return release, errors.New("invalid Apple provisioning expiry")
		}
		if !publishedAt.Before(parsed) {
			return release, errors.New("Apple publication must precede provisioning expiry")
		}
		provisioningExpiresAt = &parsed
	}
	if file.DistributionKind != "sideload" && provisioningExpiresAt == nil {
		return release, errors.New("a signed release requires a provisioning expiry")
	}
	if file.DistributionKind == "sideload" && provisioningExpiresAt != nil {
		return release, errors.New("a sideload release cannot have a provisioning expiry")
	}
	release = appleRelease{
		SchemaVersion:         file.SchemaVersion,
		BundleID:              file.BundleID,
		BuildNumber:           file.BuildNumber,
		VersionName:           file.VersionName,
		SHA256:                file.SHA256,
		SizeBytes:             file.SizeBytes,
		MinOSVersion:          file.MinOSVersion,
		IPAPath:               fmt.Sprintf("%s%d-%s.ipa", appleAppPath, file.BuildNumber, file.SHA256),
		HomeServer:            file.HomeServer,
		DistributionKind:      file.DistributionKind,
		PublishedAt:           publishedAt,
		ProvisioningExpiresAt: provisioningExpiresAt,
		AppPermissions:        file.AppPermissions,
	}
	return release, nil
}

func unavailableApplePackage() error {
	return &api.Error{Status: http.StatusNotFound, Code: "apple-package-unavailable", Message: "This Apple package is unavailable."}
}

func appleNotFound() error {
	return api.Fail(http.StatusNotFound, "Not found.")
}

func appleReleaseChanged() error {
	return &api.Error{Status: http.StatusConflict, Code: "apple-release-changed", Message: "This Lantern build changed. Refresh and try again."}
}

func appleBusy() error {
	return api.Fail(http.StatusServiceUnavailable, api.MessageBusy)
}

func (a *AppleApp) appleDeviceAllowed(r *api.Request) error {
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
		if err != nil {
			return err
		}
		values := r.HTTP.Header.Values("X-Lantern-Profile")
		if len(values) > 0 {
			profile, err := s.ActiveProfile(s.Device)
			if err != nil {
				return err
			}
			if len(values) != 1 || values[0] == "" || values[0] != profile.ID {
				return api.Fail(http.StatusConflict, api.MessageProfileChanged)
			}
			if profile.AccountID == api.DemoHousehold {
				return api.Fail(http.StatusForbidden, "Demo profiles cannot install Lantern apps.")
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if _, _, _, ok := a.snapshot(); !ok {
		return unavailableApplePackage()
	}
	return nil
}

func (a *AppleApp) describe(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) || !appleExactPath(r, "/api/apple-app/release") {
		return api.Response{}, unavailableApplePackage()
	}
	if err := a.appleDeviceAllowed(r); err != nil {
		return api.Response{}, err
	}
	release, _, _, ok := a.snapshot()
	if !ok {
		return api.Response{}, unavailableApplePackage()
	}
	dto := release
	if dto.DistributionKind == "sideload" {
		dto.ManifestPath = nil
		if a.altstoreAvailable() {
			template := appleAltstoreTemplate
			dto.AltstoreSourcePath = &template
		} else {
			dto.AltstoreSourcePath = nil
		}
	} else {
		dto.ManifestPath = nil
		if a.otaAvailable() {
			template := appleManifestTemplate
			dto.ManifestPath = &template
		}
		dto.AltstoreSourcePath = nil
	}
	response := api.JSON(dto)
	response.CacheControl = appleAppCache
	return response, nil
}

func (a *AppleApp) download(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) {
		return api.Response{}, unavailableApplePackage()
	}
	if err := a.appleDeviceAllowed(r); err != nil {
		return api.Response{}, err
	}
	release, file, identity, ok := a.snapshot()
	if !ok {
		return api.Response{}, unavailableApplePackage()
	}
	expected := release.IPAPath
	if r.Param("ipa") != strings.TrimPrefix(expected, appleAppPath) || !appleExactPath(r, expected) {
		return api.Response{}, unavailableApplePackage()
	}
	return a.serveIPA(r, release, file, identity, appleIPAType, `attachment; filename="lantern-`+release.VersionName+`.ipa"`)
}

func (a *AppleApp) serveIPA(r *api.Request, release appleRelease, file *os.File, identity syscall.Stat_t, contentType, disposition string) (api.Response, error) {
	etag := `"` + release.SHA256 + `"`
	for tag := range strings.SplitSeq(strings.Join(r.HTTP.Header.Values("If-None-Match"), ","), ",") {
		if tag = strings.TrimSpace(tag); tag == "*" || strings.TrimPrefix(tag, "W/") == etag {
			return api.Response{Status: http.StatusNotModified, CacheControl: appleAppCache, Stream: func(w http.ResponseWriter, status int) {
				w.Header().Del("Content-Type")
				w.Header().Set("ETag", etag)
				w.WriteHeader(status)
			}}, nil
		}
	}
	size := release.SizeBytes
	var span *byteRange
	if conditional := r.HTTP.Header.Get("If-Range"); r.HTTP.Method == http.MethodGet && (conditional == "" || conditional == etag) {
		var valid bool
		span, valid = parseRange(r.HTTP.Header.Values("Range"), size)
		if !valid {
			return api.Response{Status: http.StatusRequestedRangeNotSatisfiable, CacheControl: appleAppCache, Stream: func(w http.ResponseWriter, status int) {
				w.Header().Del("Content-Type")
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
				w.Header().Set("Accept-Ranges", "bytes")
				w.WriteHeader(status)
			}}, nil
		}
	}
	body := &fileBody{file: file, identity: identity, requireChangeTime: true, end: size}
	status := http.StatusOK
	if span != nil {
		status = http.StatusPartialContent
		body.position, body.end = span.start, span.end+1
	}
	return api.Response{Status: status, CacheControl: appleAppCache, ContentType: contentType, Stream: func(w http.ResponseWriter, status int) {
		h := w.Header()
		h.Set("ETag", etag)
		h.Set("Accept-Ranges", "bytes")
		if disposition != "" {
			h.Set("Content-Disposition", disposition)
		}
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

func decodeAppleCapability(token string) ([]byte, bool) {
	if len(token) != 43 {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) != 32 || base64.RawURLEncoding.EncodeToString(raw) != token {
		return nil, false
	}
	return raw, true
}
