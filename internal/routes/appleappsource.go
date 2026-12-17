package routes

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const (
	sourceRegistryVersion  = 1
	sourceKeyFile          = "derivation.key"
	sourceRegistryFile     = "registry.json"
	sourceKeyBytes         = 32
	sourceGrantTTL         = 90 * 24 * time.Hour
	sourceMaxPerProfile    = 2
	sourceMaxGlobal        = 64
	sourceCreateRate       = 4
	sourceRegistryLimit    = 1 << 20
	sourceScope            = "sideload"
	sourceIdentifierPrefix = "local.lantern.source."
	sourceDescription      = "Watch your household library, live TV and recordings."
)

var (
	errAppleSourceDisabled = errors.New("apple source state is not configured")
	errAppleSourceInvalid  = errors.New("apple source invalid")
	errAppleSourceNotFound = errors.New("apple source not found")
	appleSourceTemp        atomic.Uint64
)

type sourceGrant struct {
	ID         string
	SecretHash string
	Device     string
	AccountID  string
	ProfileID  string
	Native     bool
	SessionID  string
	Origin     string
	BundleID   string
	Scope      string
	CreatedAt  int64
	ExpiresAt  int64
}

func (g sourceGrant) binding() installBinding {
	return installBinding{
		Device:    g.Device,
		AccountID: g.AccountID,
		ProfileID: g.ProfileID,
		Native:    g.Native,
		SessionID: g.SessionID,
		Origin:    g.Origin,
		Mode:      g.Scope,
	}
}

type sourceGrantRecord struct {
	ID         string `json:"id"`
	SecretHash string `json:"secretHash"`
	Device     string `json:"device"`
	AccountID  string `json:"accountId"`
	ProfileID  string `json:"profileId"`
	SessionID  string `json:"sessionId"`
	Native     bool   `json:"native"`
	Origin     string `json:"origin"`
	BundleID   string `json:"bundleId"`
	Scope      string `json:"scope"`
	CreatedAt  int64  `json:"createdAt"`
	ExpiresAt  int64  `json:"expiresAt"`
}

type sourceRegistryFileData struct {
	Version int                 `json:"version"`
	Grants  []sourceGrantRecord `json:"grants"`
}

type sourceGrantView struct {
	ID        string `json:"id"`
	CreatedAt int64  `json:"createdAt"`
	ExpiresAt int64  `json:"expiresAt"`
}

type sourceGrantList struct {
	Items []sourceGrantView `json:"items"`
}

type sourceGrantCreateResponse struct {
	ID          string `json:"id"`
	SourcePath  string `json:"sourcePath"`
	ExpiresAt   int64  `json:"expiresAt"`
	BuildNumber int    `json:"buildNumber"`
	SHA256      string `json:"sha256"`
}

type sourceOKResponse struct {
	OK bool `json:"ok"`
}

type sourceFeed struct {
	Name       string          `json:"name"`
	Identifier string          `json:"identifier"`
	Apps       []sourceFeedApp `json:"apps"`
	News       []any           `json:"news"`
}

type sourceFeedApp struct {
	Name                 string              `json:"name"`
	BundleIdentifier     string              `json:"bundleIdentifier"`
	DeveloperName        string              `json:"developerName"`
	LocalizedDescription string              `json:"localizedDescription"`
	IconURL              string              `json:"iconURL"`
	TintColor            string              `json:"tintColor"`
	AppPermissions       *jsjson.Object      `json:"appPermissions"`
	Versions             []sourceFeedVersion `json:"versions"`
}

type sourceFeedVersion struct {
	Version      string `json:"version"`
	Date         string `json:"date"`
	Size         int64  `json:"size"`
	MinOSVersion string `json:"minOSVersion"`
	DownloadURL  string `json:"downloadURL"`
}

type sourceRegistry struct {
	dir    string
	random *appleRandom
	now    func() time.Time
	mu     sync.Mutex
	broken bool
	key    [sourceKeyBytes]byte
	grants map[string]sourceGrant
}

func newSourceRegistry(dir string, random *appleRandom, now func() time.Time) *sourceRegistry {
	return &sourceRegistry{dir: dir, random: random, now: now, grants: map[string]sourceGrant{}}
}

func (r *sourceRegistry) healthy() bool {
	if r == nil || r.dir == "" {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	dirfd, err := r.openVerifiedLocked()
	if err != nil {
		return false
	}
	_ = unix.Close(dirfd)
	return true
}

func openSourceDirectory(dir string) (int, error) {
	if dir == "" {
		return -1, errAppleSourceDisabled
	}
	if !filepath.IsAbs(dir) {
		return -1, errors.New("apple source state directory must be absolute")
	}
	created := false
	if info, err := os.Lstat(dir); err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return -1, err
		}
		if err := os.MkdirAll(dir, 0700); err != nil {
			return -1, err
		}
		created = true
	} else if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return -1, errors.New("apple source state path must be a directory")
	}
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, err
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		unix.Close(fd)
		return -1, err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFDIR || int(info.Uid) != os.Geteuid() {
		unix.Close(fd)
		return -1, errors.New("apple source state directory must be owned by the service user")
	}
	if created {
		if err := unix.Fchmod(fd, 0700); err != nil {
			unix.Close(fd)
			return -1, err
		}
	} else if info.Mode&0o077 != 0 {
		unix.Close(fd)
		return -1, errors.New("apple source state directory must be private")
	}
	return fd, nil
}

func readSourceFileAt(dirfd int, name string, maximum int64) ([]byte, bool, error) {
	fd, err := unix.Openat(dirfd, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		unix.Close(fd)
		return nil, false, err
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG {
		unix.Close(fd)
		return nil, false, fmt.Errorf("%s must be a regular file", name)
	}
	if int(info.Uid) != os.Geteuid() || info.Mode&0o077 != 0 {
		unix.Close(fd)
		return nil, false, fmt.Errorf("%s must be owned by the service user with private permissions", name)
	}
	if info.Size < 0 || info.Size > maximum {
		unix.Close(fd)
		return nil, false, fmt.Errorf("%s is too large", name)
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, maximum+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(raw)) != info.Size || int64(len(raw)) > maximum {
		return nil, false, fmt.Errorf("%s changed while reading", name)
	}
	return raw, true, nil
}

func readSourceKeyAt(dirfd int) ([sourceKeyBytes]byte, bool, error) {
	var key [sourceKeyBytes]byte
	raw, exists, err := readSourceFileAt(dirfd, sourceKeyFile, sourceKeyBytes*2)
	if err != nil || !exists {
		return key, exists, err
	}
	if len(raw) != sourceKeyBytes*2 || !appleSHA256.MatchString(string(raw)) {
		return key, true, errors.New("apple source derivation key is malformed")
	}
	decoded, err := hex.DecodeString(string(raw))
	if err != nil || len(decoded) != sourceKeyBytes {
		return key, true, errors.New("apple source derivation key is malformed")
	}
	copy(key[:], decoded)
	return key, true, nil
}

func sourceTempName(prefix string) string {
	return fmt.Sprintf(".%s-%d-%d", prefix, os.Getpid(), appleSourceTemp.Add(1))
}

func writeSourceTempFileAt(dirfd int, prefix string, contents []byte) (string, error) {
	for range 16 {
		name := sourceTempName(prefix)
		fd, err := unix.Openat(dirfd, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0600)
		if errors.Is(err, unix.EEXIST) {
			continue
		}
		if err != nil {
			return "", err
		}
		file := os.NewFile(uintptr(fd), name)
		_, writeErr := file.Write(contents)
		if writeErr == nil {
			writeErr = file.Sync()
		}
		closeErr := file.Close()
		if writeErr == nil {
			writeErr = closeErr
		}
		if writeErr != nil {
			_ = unix.Unlinkat(dirfd, name, 0)
			return "", writeErr
		}
		return name, nil
	}
	return "", errors.New("could not allocate an Apple source state temporary file")
}

func (r *sourceRegistry) createKeyAt(dirfd int) ([sourceKeyBytes]byte, error) {
	var key [sourceKeyBytes]byte
	if err := r.random.fill(key[:]); err != nil {
		return key, errors.New("Apple source derivation key entropy unavailable")
	}
	temp, err := writeSourceTempFileAt(dirfd, "key", []byte(hex.EncodeToString(key[:])))
	if err != nil {
		return key, err
	}
	if err := unix.Linkat(dirfd, temp, dirfd, sourceKeyFile, 0); err != nil {
		_ = unix.Unlinkat(dirfd, temp, 0)
		if errors.Is(err, unix.EEXIST) {
			existing, exists, readErr := readSourceKeyAt(dirfd)
			if readErr != nil {
				return key, readErr
			}
			if !exists {
				return key, errors.New("apple source derivation key is missing")
			}
			return existing, nil
		}
		return key, err
	}
	if err := unix.Unlinkat(dirfd, temp, 0); err != nil {
		return key, err
	}
	if err := unix.Fsync(dirfd); err != nil {
		return key, err
	}
	return key, nil
}

func parseSourceGrantRecord(value any) (sourceGrant, error) {
	var grant sourceGrant
	object, ok := value.(map[string]any)
	if !ok {
		return grant, errors.New("invalid Apple source grant record")
	}
	required := []string{"id", "secretHash", "device", "accountId", "profileId", "sessionId", "native", "origin", "bundleId", "scope", "createdAt", "expiresAt"}
	if len(object) != len(required) {
		return grant, errors.New("invalid Apple source grant record fields")
	}
	for _, key := range required {
		if _, exists := object[key]; !exists {
			return grant, errors.New("missing Apple source grant record field")
		}
	}
	id, ok := object["id"].(string)
	if !ok || !appleGrantID.MatchString(id) {
		return grant, errors.New("invalid Apple source grant id")
	}
	secretHash, ok := object["secretHash"].(string)
	if !ok || !appleSHA256.MatchString(secretHash) {
		return grant, errors.New("invalid Apple source grant secret hash")
	}
	device, ok := object["device"].(string)
	if !ok || !appleSHA256.MatchString(device) {
		return grant, errors.New("invalid Apple source grant device")
	}
	textField := func(key string) (string, error) {
		text, ok := object[key].(string)
		if !ok || text == "" || len(text) > 256 || strings.ContainsRune(text, 0) {
			return "", errors.New("invalid Apple source grant field")
		}
		return text, nil
	}
	accountID, err := textField("accountId")
	if err != nil {
		return grant, err
	}
	profileID, err := textField("profileId")
	if err != nil {
		return grant, err
	}
	sessionID, err := textField("sessionId")
	if err != nil {
		return grant, err
	}
	native, ok := object["native"].(bool)
	if !ok {
		return grant, errors.New("invalid Apple source grant native flag")
	}
	origin, ok := object["origin"].(string)
	if !ok || !strings.HasPrefix(origin, "https://") || len(origin) > 512 || strings.ContainsAny(origin, " \t\r\n\\") {
		return grant, errors.New("invalid Apple source grant origin")
	}
	bundleID, ok := object["bundleId"].(string)
	if !ok || bundleID != appleBundleID {
		return grant, errors.New("invalid Apple source grant bundle")
	}
	scope, ok := object["scope"].(string)
	if !ok || scope != sourceScope {
		return grant, errors.New("invalid Apple source grant scope")
	}
	createdAt, ok := appleIntField(object, "createdAt", 1, (1<<53)-1)
	if !ok {
		return grant, errors.New("invalid Apple source grant creation time")
	}
	expiresAt, ok := appleIntField(object, "expiresAt", 1, (1<<53)-1)
	if !ok || expiresAt <= createdAt {
		return grant, errors.New("invalid Apple source grant expiry")
	}
	return sourceGrant{
		ID: id, SecretHash: secretHash, Device: device, AccountID: accountID, ProfileID: profileID,
		Native: native, SessionID: sessionID, Origin: origin, BundleID: bundleID, Scope: scope,
		CreatedAt: int64(createdAt), ExpiresAt: int64(expiresAt),
	}, nil
}

func readSourceRegistryAt(dirfd int) (map[string]sourceGrant, error) {
	raw, exists, err := readSourceFileAt(dirfd, sourceRegistryFile, sourceRegistryLimit)
	if err != nil {
		return nil, err
	}
	grants := map[string]sourceGrant{}
	if !exists {
		return grants, nil
	}
	object, err := decodeAppleStrictJSON(raw)
	if err != nil || len(object) != 2 {
		return nil, errors.New("invalid Apple source registry")
	}
	version, ok := appleIntField(object, "version", sourceRegistryVersion, sourceRegistryVersion)
	if !ok || version != sourceRegistryVersion {
		return nil, errors.New("invalid Apple source registry version")
	}
	rawGrants, ok := object["grants"].([]any)
	if !ok || len(rawGrants) > sourceMaxGlobal {
		return nil, errors.New("invalid Apple source registry grants")
	}
	for _, rawGrant := range rawGrants {
		grant, err := parseSourceGrantRecord(rawGrant)
		if err != nil {
			return nil, err
		}
		if _, duplicate := grants[grant.ID]; duplicate {
			return nil, errors.New("duplicate Apple source grant id")
		}
		grants[grant.ID] = grant
	}
	return grants, nil
}

func (r *sourceRegistry) ensureAtLocked(dirfd int) error {
	if r == nil || r.dir == "" {
		return errAppleSourceDisabled
	}
	if r.broken {
		return errors.New("apple source state is unavailable")
	}
	grants, err := readSourceRegistryAt(dirfd)
	if err != nil {
		return err
	}
	key, keyExists, err := readSourceKeyAt(dirfd)
	if err != nil {
		return err
	}
	if !keyExists {
		if len(grants) > 0 {
			return errors.New("apple source derivation key is missing")
		}
		key, err = r.createKeyAt(dirfd)
		if err != nil {
			return err
		}
	}
	r.key = key
	r.grants = grants
	return nil
}

func (r *sourceRegistry) openVerifiedLocked() (int, error) {
	if r == nil || r.dir == "" {
		return -1, errAppleSourceDisabled
	}
	if r.broken {
		return -1, errors.New("apple source state is unavailable")
	}
	dirfd, err := openSourceDirectory(r.dir)
	if err != nil {
		return -1, err
	}
	if err := r.ensureAtLocked(dirfd); err != nil {
		unix.Close(dirfd)
		return -1, err
	}
	return dirfd, nil
}

func (r *sourceRegistry) persistAtLocked(dirfd int, grants map[string]sourceGrant) error {
	records := make([]sourceGrantRecord, 0, len(grants))
	for _, grant := range grants {
		records = append(records, sourceGrantRecord{
			ID: grant.ID, SecretHash: grant.SecretHash, Device: grant.Device, AccountID: grant.AccountID,
			ProfileID: grant.ProfileID, SessionID: grant.SessionID, Native: grant.Native, Origin: grant.Origin,
			BundleID: grant.BundleID, Scope: grant.Scope, CreatedAt: grant.CreatedAt, ExpiresAt: grant.ExpiresAt,
		})
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].CreatedAt != records[j].CreatedAt {
			return records[i].CreatedAt < records[j].CreatedAt
		}
		return records[i].ID < records[j].ID
	})
	raw, err := json.Marshal(sourceRegistryFileData{Version: sourceRegistryVersion, Grants: records})
	if err != nil {
		return err
	}
	temp, err := writeSourceTempFileAt(dirfd, "registry", raw)
	if err != nil {
		return err
	}
	if err := unix.Renameat(dirfd, temp, dirfd, sourceRegistryFile); err != nil {
		_ = unix.Unlinkat(dirfd, temp, 0)
		return err
	}
	if err := unix.Fsync(dirfd); err != nil {
		r.broken = true
		return err
	}
	return nil
}

func (r *sourceRegistry) liveLocked(nowMs int64) map[string]sourceGrant {
	live := make(map[string]sourceGrant, len(r.grants))
	for id, grant := range r.grants {
		if grant.ExpiresAt > nowMs {
			live[id] = grant
		}
	}
	return live
}

func (r *sourceRegistry) create(issuer appleIssuer, origin string, expiresAt int64) (sourceGrant, string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	dirfd, err := r.openVerifiedLocked()
	if err != nil {
		return sourceGrant{}, "", err
	}
	defer unix.Close(dirfd)
	nowMs := r.now().UnixMilli()
	if expiresAt <= nowMs {
		return sourceGrant{}, "", appleReleaseChanged()
	}
	live := r.liveLocked(nowMs)
	perProfile := 0
	for _, grant := range live {
		if grant.ProfileID == issuer.ProfileID {
			perProfile++
		}
	}
	if perProfile >= sourceMaxPerProfile || len(live) >= sourceMaxGlobal {
		return sourceGrant{}, "", api.Fail(http.StatusTooManyRequests, api.MessageTooManyAttempts)
	}
	var idBytes [16]byte
	if err := r.random.fill(idBytes[:]); err != nil {
		return sourceGrant{}, "", errors.New("Apple source grant entropy unavailable")
	}
	id := hex.EncodeToString(idBytes[:])
	if _, exists := live[id]; exists {
		return sourceGrant{}, "", errors.New("Apple source grant id collision")
	}
	var secretBytes [32]byte
	if err := r.random.fill(secretBytes[:]); err != nil {
		return sourceGrant{}, "", errors.New("Apple source grant entropy unavailable")
	}
	secret := base64.RawURLEncoding.EncodeToString(secretBytes[:])
	secretHash := sha256.Sum256([]byte(secret))
	grant := sourceGrant{
		ID: id, SecretHash: hex.EncodeToString(secretHash[:]), Device: issuer.Device, AccountID: issuer.AccountID,
		ProfileID: issuer.ProfileID, Native: issuer.Native, SessionID: issuer.SessionID, Origin: origin,
		BundleID: appleBundleID, Scope: sourceScope, CreatedAt: nowMs, ExpiresAt: expiresAt,
	}
	live[id] = grant
	if err := r.persistAtLocked(dirfd, live); err != nil {
		return sourceGrant{}, "", err
	}
	r.grants = live
	return grant, secret, nil
}

func (r *sourceRegistry) list(profileID string) ([]sourceGrantView, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	dirfd, err := r.openVerifiedLocked()
	if err != nil {
		return nil, err
	}
	_ = unix.Close(dirfd)
	nowMs := r.now().UnixMilli()
	items := make([]sourceGrantView, 0)
	for _, grant := range r.grants {
		if grant.ProfileID == profileID && grant.ExpiresAt > nowMs {
			items = append(items, sourceGrantView{ID: grant.ID, CreatedAt: grant.CreatedAt, ExpiresAt: grant.ExpiresAt})
		}
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].CreatedAt != items[j].CreatedAt {
			return items[i].CreatedAt < items[j].CreatedAt
		}
		return items[i].ID < items[j].ID
	})
	return items, nil
}

func (r *sourceRegistry) revoke(profileID, id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	dirfd, err := r.openVerifiedLocked()
	if err != nil {
		return err
	}
	defer unix.Close(dirfd)
	if !appleGrantID.MatchString(id) {
		return errAppleSourceNotFound
	}
	grant, exists := r.grants[id]
	if !exists || grant.ProfileID != profileID {
		return errAppleSourceNotFound
	}
	nowMs := r.now().UnixMilli()
	next := make(map[string]sourceGrant, len(r.grants))
	for grantID, current := range r.grants {
		if grantID != id && current.ExpiresAt > nowMs {
			next[grantID] = current
		}
	}
	if err := r.persistAtLocked(dirfd, next); err != nil {
		return err
	}
	r.grants = next
	return nil
}

func (r *sourceRegistry) lookupSecret(secret string, nowMs int64) (sourceGrant, bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	dirfd, err := r.openVerifiedLocked()
	if err != nil {
		return sourceGrant{}, false, err
	}
	_ = unix.Close(dirfd)
	digest := sha256.Sum256([]byte(secret))
	hash := hex.EncodeToString(digest[:])
	var found sourceGrant
	matched := 0
	for _, grant := range r.grants {
		if subtle.ConstantTimeCompare([]byte(hash), []byte(grant.SecretHash)) == 1 {
			found = grant
			matched = 1
		}
	}
	if matched == 0 || found.ExpiresAt <= nowMs {
		return sourceGrant{}, false, nil
	}
	return found, true, nil
}

func (r *sourceRegistry) lookupID(id string, nowMs int64) (sourceGrant, bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	dirfd, err := r.openVerifiedLocked()
	if err != nil {
		return sourceGrant{}, false, err
	}
	_ = unix.Close(dirfd)
	if !appleGrantID.MatchString(id) {
		return sourceGrant{}, false, nil
	}
	grant, exists := r.grants[id]
	if !exists || grant.ExpiresAt <= nowMs {
		return sourceGrant{}, false, nil
	}
	return grant, true, nil
}

func (r *sourceRegistry) keyCopy() ([sourceKeyBytes]byte, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	dirfd, err := r.openVerifiedLocked()
	if err != nil {
		return [sourceKeyBytes]byte{}, err
	}
	_ = unix.Close(dirfd)
	return r.key, nil
}

func appleSourceError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, errAppleSourceDisabled) || errors.Is(err, errAppleSourceInvalid) || errors.Is(err, errAppleSourceNotFound) {
		return appleNotFound()
	}
	var known *api.Error
	if errors.As(err, &known) {
		return err
	}
	return appleBusy()
}

func appleSourceManagementError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, errAppleSourceDisabled) {
		return appleBusy()
	}
	return appleSourceError(err)
}

func (a *AppleApp) checkSourceGrant(r *api.Request, grant sourceGrant) error {
	if !appleOriginValid(a.options.PublicOrigin) ||
		grant.Origin != a.options.PublicOrigin.String() || grant.BundleID != appleBundleID ||
		grant.Scope != sourceScope || grant.ExpiresAt <= a.now().UnixMilli() {
		return appleNotFound()
	}
	err := r.ReadOpen(func(s *api.Session) error {
		return a.checkAppleBinding(s, grant.binding(), false)
	})
	if err != nil {
		if errors.Is(err, errAppleBindingInvalid) {
			return appleNotFound()
		}
		return err
	}
	if grant.ExpiresAt <= a.now().UnixMilli() {
		return appleNotFound()
	}
	return nil
}

func (a *AppleApp) createSource(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) || !appleExactPath(r, "/api/apple-app/altstore-grants") {
		return api.Response{}, appleNotFound()
	}
	if err := r.RateLimit("apple-altstore-grant:"+r.Device, sourceCreateRate); err != nil {
		return api.Response{}, err
	}
	headerProfile, err := appleRequiredProfileHeader(r)
	if err != nil {
		return api.Response{}, err
	}
	if r.Profile.AccountID == api.DemoHousehold {
		return api.Response{}, api.Fail(http.StatusForbidden, "Demo profiles cannot install Lantern apps.")
	}
	input, err := readAppleDistributionBody(r)
	if err != nil {
		return api.Response{}, err
	}
	issuer, err := readAppleIssuer(r, headerProfile)
	if err != nil {
		return api.Response{}, err
	}
	release, _, _, ok := a.snapshot()
	if !ok || release.DistributionKind != "sideload" || release.BuildNumber != input.BuildNumber || release.SHA256 != input.SHA256 {
		return api.Response{}, appleReleaseChanged()
	}
	nowMs := a.now().UnixMilli()
	expiresAt := min(nowMs+sourceGrantTTL.Milliseconds(), issuer.SessionExpiresAt, issuer.DeviceExpiresAt)
	if expiresAt <= nowMs {
		return api.Response{}, appleReleaseChanged()
	}
	grant, secret, err := a.sources.create(issuer, a.options.PublicOrigin.String(), expiresAt)
	if err != nil {
		return api.Response{}, appleSourceManagementError(err)
	}
	return api.Response{
		Status: http.StatusCreated,
		Body: sourceGrantCreateResponse{
			ID: grant.ID, SourcePath: appleAppPath + "altstore/" + secret + ".json",
			ExpiresAt: grant.ExpiresAt, BuildNumber: release.BuildNumber, SHA256: release.SHA256,
		},
		CacheControl: appleAppCache,
	}, nil
}

func (a *AppleApp) listSources(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) || !appleExactPath(r, "/api/apple-app/altstore-grants") {
		return api.Response{}, appleNotFound()
	}
	if _, err := appleRequiredProfileHeader(r); err != nil {
		return api.Response{}, err
	}
	if r.Profile.AccountID == api.DemoHousehold {
		return api.Response{}, api.Fail(http.StatusForbidden, "Demo profiles cannot install Lantern apps.")
	}
	items, err := a.sources.list(r.Profile.ID)
	if err != nil {
		return api.Response{}, appleSourceManagementError(err)
	}
	return api.Response{Status: http.StatusOK, Body: sourceGrantList{Items: items}, CacheControl: appleAppCache}, nil
}

func (a *AppleApp) revokeSource(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) {
		return api.Response{}, appleNotFound()
	}
	id := r.Param("id")
	if !appleGrantID.MatchString(id) || !appleExactPath(r, appleAppPath+"altstore-grants/"+id) {
		return api.Response{}, appleNotFound()
	}
	if _, err := appleRequiredProfileHeader(r); err != nil {
		return api.Response{}, err
	}
	if r.Profile.AccountID == api.DemoHousehold {
		return api.Response{}, api.Fail(http.StatusForbidden, "Demo profiles cannot install Lantern apps.")
	}
	if err := a.sources.revoke(r.Profile.ID, id); err != nil {
		return api.Response{}, appleSourceManagementError(err)
	}
	return api.Response{Status: http.StatusOK, Body: sourceOKResponse{OK: true}, CacheControl: appleAppCache}, nil
}

func sourceIdentifier(origin string) string {
	digest := sha256.Sum256([]byte(origin))
	return sourceIdentifierPrefix + hex.EncodeToString(digest[:8])
}

func sourceProofSignature(key [sourceKeyBytes]byte, id, origin string, release appleRelease) string {
	message := strings.Join([]string{"lantern-source-ipa-v1", id, origin, release.BundleID, strconv.Itoa(release.BuildNumber), release.SHA256}, "\n")
	mac := hmac.New(sha256.New, key[:])
	_, _ = mac.Write([]byte(message))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func applePermissionsObject(permissions *appleAppPermissions) *jsjson.Object {
	object := jsjson.NewObject()
	entitlements := []string{}
	if permissions != nil && permissions.Entitlements != nil {
		entitlements = permissions.Entitlements
	}
	object.Set("entitlements", entitlements)
	privacy := jsjson.NewObject()
	if permissions != nil {
		keys := make([]string, 0, len(permissions.Privacy))
		for key := range permissions.Privacy {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			privacy.Set(key, permissions.Privacy[key])
		}
	}
	object.Set("privacy", privacy)
	return object
}

func buildSourceFeed(origin string, release appleRelease, proof string) sourceFeed {
	downloadURL := origin + appleAppPath + "altstore/download/" + proof + "/" + strconv.Itoa(release.BuildNumber) + "-" + release.SHA256 + ".ipa"
	return sourceFeed{
		Name:       "Lantern",
		Identifier: sourceIdentifier(origin),
		Apps: []sourceFeedApp{{
			Name:                 "Lantern",
			BundleIdentifier:     release.BundleID,
			DeveloperName:        "Lantern",
			LocalizedDescription: sourceDescription,
			IconURL:              origin + "/lantern-app-icon.png",
			TintColor:            "EDBC75",
			AppPermissions:       applePermissionsObject(release.AppPermissions),
			Versions: []sourceFeedVersion{{
				Version:      release.VersionName,
				Date:         release.PublishedAt.UTC().Format("2006-01-02T15:04:05Z"),
				Size:         release.SizeBytes,
				MinOSVersion: release.MinOSVersion,
				DownloadURL:  downloadURL,
			}},
		}},
		News: []any{},
	}
}

func (a *AppleApp) sourceJSON(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) {
		return api.Response{}, appleNotFound()
	}
	secret, ok := strings.CutSuffix(r.Param("source"), ".json")
	if !ok {
		return api.Response{}, appleNotFound()
	}
	if _, ok := decodeAppleCapability(secret); !ok {
		return api.Response{}, appleNotFound()
	}
	expectedPath := appleAppPath + "altstore/" + secret + ".json"
	if !appleExactPath(r, expectedPath) {
		return api.Response{}, appleNotFound()
	}
	nowMs := a.now().UnixMilli()
	grant, found, err := a.sources.lookupSecret(secret, nowMs)
	if err != nil {
		return api.Response{}, appleSourceError(err)
	}
	if !found {
		return api.Response{}, appleNotFound()
	}
	if err := a.checkSourceGrant(r, grant); err != nil {
		if errors.Is(err, errAppleSourceInvalid) {
			return api.Response{}, appleNotFound()
		}
		var known *api.Error
		if errors.As(err, &known) {
			return api.Response{}, appleNotFound()
		}
		return api.Response{}, err
	}
	again, found, err := a.sources.lookupSecret(secret, a.now().UnixMilli())
	if err != nil {
		return api.Response{}, appleSourceError(err)
	}
	if !found || again.ID != grant.ID || again.SecretHash != grant.SecretHash {
		return api.Response{}, appleNotFound()
	}
	release, _, _, ok := a.snapshot()
	if !ok || release.DistributionKind != "sideload" || release.ProvisioningExpiresAt != nil || release.AppPermissions == nil || release.BundleID != grant.BundleID {
		return api.Response{}, appleNotFound()
	}
	key, err := a.sources.keyCopy()
	if err != nil {
		return api.Response{}, appleSourceError(err)
	}
	proof := grant.ID + "." + sourceProofSignature(key, grant.ID, a.options.PublicOrigin.String(), release)
	feed := buildSourceFeed(a.options.PublicOrigin.String(), release, proof)
	return api.Response{Status: http.StatusOK, Body: feed, CacheControl: appleAppCache}, nil
}

func (a *AppleApp) sourceDownload(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) {
		return api.Response{}, appleNotFound()
	}
	proof := r.Param("proof")
	id, signature, found := strings.Cut(proof, ".")
	if !found || strings.Contains(signature, ".") || !appleGrantID.MatchString(id) {
		return api.Response{}, appleNotFound()
	}
	if _, ok := decodeAppleCapability(signature); !ok {
		return api.Response{}, appleNotFound()
	}
	nowMs := a.now().UnixMilli()
	grant, exists, err := a.sources.lookupID(id, nowMs)
	if err != nil {
		return api.Response{}, appleSourceError(err)
	}
	if !exists {
		return api.Response{}, appleNotFound()
	}
	if err := a.checkSourceGrant(r, grant); err != nil {
		if errors.Is(err, errAppleSourceInvalid) {
			return api.Response{}, appleNotFound()
		}
		var known *api.Error
		if errors.As(err, &known) {
			return api.Response{}, appleNotFound()
		}
		return api.Response{}, err
	}
	again, exists, err := a.sources.lookupID(id, a.now().UnixMilli())
	if err != nil {
		return api.Response{}, appleSourceError(err)
	}
	if !exists || again.SecretHash != grant.SecretHash {
		return api.Response{}, appleNotFound()
	}
	release, file, identity, ok := a.snapshot()
	if !ok || release.DistributionKind != "sideload" || release.ProvisioningExpiresAt != nil || release.AppPermissions == nil || release.BundleID != grant.BundleID {
		return api.Response{}, appleNotFound()
	}
	expectedFile := fmt.Sprintf("%d-%s.ipa", release.BuildNumber, release.SHA256)
	if r.Param("ipa") != expectedFile || !appleExactPath(r, appleAppPath+"altstore/download/"+proof+"/"+expectedFile) {
		return api.Response{}, appleNotFound()
	}
	key, err := a.sources.keyCopy()
	if err != nil {
		return api.Response{}, appleSourceError(err)
	}
	expectedSignature := sourceProofSignature(key, grant.ID, a.options.PublicOrigin.String(), release)
	if !hmac.Equal([]byte(signature), []byte(expectedSignature)) {
		return api.Response{}, appleNotFound()
	}
	return a.serveIPA(r, release, file, identity, appleIPAType, "inline")
}
