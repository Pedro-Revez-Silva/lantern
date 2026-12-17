package routes

import (
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/store"
)

const (
	appleTicketTTL          = 5 * time.Minute
	appleTicketTokenBytes   = 32
	appleTicketMaxPerDevice = 4
	appleTicketMaxTotal     = 256
	appleInstallBodyLimit   = 512
	appleInstallRateLimit   = 6
)

var appleSessionTables = []store.Table{
	{Name: "account_sessions", Columns: []string{"id"}},
}

type installBinding struct {
	Device              string
	AccountID           string
	ProfileID           string
	Native              bool
	SessionID           string
	Origin              string
	Mode                string
	BuildNumber         int
	SHA256              string
	GrantExpiresAtMs    int64
	SelectionGeneration uint64
	CheckSelection      bool
}

type appleSelectionTracker struct {
	mu          sync.Mutex
	generations map[string]uint64
}

func newAppleSelectionTracker() *appleSelectionTracker {
	return &appleSelectionTracker{generations: map[string]uint64{}}
}

func (t *appleSelectionTracker) advance(device string) {
	if device == "" {
		return
	}
	t.mu.Lock()
	t.generations[device]++
	t.mu.Unlock()
}

func (t *appleSelectionTracker) current(device string) uint64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.generations[device]
}

var appleSelections = newAppleSelectionTracker()

func appleSelectionDevices(s *api.Session, query string, args ...any) ([]string, error) {
	rows, err := s.Query(query, args...)
	if err != nil {
		return nil, err
	}
	var devices []string
	for rows.Next() {
		var device string
		if err := rows.Scan(&device); err != nil {
			_ = rows.Close()
			return nil, err
		}
		devices = append(devices, device)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return nil, err
	}
	return devices, nil
}

func appleAdvanceSelections(devices ...string) {
	for _, device := range devices {
		appleSelections.advance(device)
	}
}

type appleInstallTicketResponse struct {
	BuildNumber  int    `json:"buildNumber"`
	SHA256       string `json:"sha256"`
	ManifestPath string `json:"manifestPath"`
	ExpiresAt    int64  `json:"expiresAt"`
}

type ticketEntry struct {
	binding          installBinding
	issued           time.Time
	grantExpiresAtMs int64
}

func (e ticketEntry) expired(now time.Time) bool {
	if e.grantExpiresAtMs <= 0 || now.UnixMilli() >= e.grantExpiresAtMs {
		return true
	}
	return now.Sub(e.issued) >= appleTicketTTL
}

type ticketStore struct {
	mu      sync.Mutex
	entries map[[32]byte]ticketEntry
	random  *appleRandom
	now     func() time.Time
}

func newTicketStore(random *appleRandom, now func() time.Time) *ticketStore {
	if now == nil {
		now = time.Now
	}
	return &ticketStore{entries: map[[32]byte]ticketEntry{}, random: random, now: now}
}

func (s *ticketStore) clear() {
	s.mu.Lock()
	s.entries = map[[32]byte]ticketEntry{}
	s.mu.Unlock()
}

func (s *ticketStore) pruneLocked(now time.Time) {
	for key, entry := range s.entries {
		if entry.expired(now) {
			delete(s.entries, key)
		}
	}
}

func (s *ticketStore) issue(binding installBinding) (string, int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if s.entries == nil {
		s.entries = map[[32]byte]ticketEntry{}
	}
	s.pruneLocked(now)
	deadlineMs := min(now.Add(appleTicketTTL).UnixMilli(), binding.GrantExpiresAtMs)
	if binding.GrantExpiresAtMs <= now.UnixMilli() || deadlineMs <= now.UnixMilli() {
		return "", 0, appleReleaseChanged()
	}
	perDevice := 0
	for _, entry := range s.entries {
		if entry.binding.Device == binding.Device {
			perDevice++
		}
	}
	if perDevice >= appleTicketMaxPerDevice || len(s.entries) >= appleTicketMaxTotal {
		return "", 0, api.Fail(http.StatusTooManyRequests, api.MessageTooManyAttempts)
	}
	var raw [appleTicketTokenBytes]byte
	if err := s.random.fill(raw[:]); err != nil {
		return "", 0, errors.New("Apple install ticket entropy unavailable")
	}
	token := base64.RawURLEncoding.EncodeToString(raw[:])
	digest := sha256.Sum256([]byte(token))
	if _, exists := s.entries[digest]; exists {
		return "", 0, errors.New("Apple install ticket collision")
	}
	s.entries[digest] = ticketEntry{
		binding:          binding,
		issued:           now,
		grantExpiresAtMs: binding.GrantExpiresAtMs,
	}
	return token, deadlineMs, nil
}

func (s *ticketStore) lookup(token string) (ticketEntry, bool) {
	if _, ok := decodeAppleCapability(token); !ok {
		return ticketEntry{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	s.pruneLocked(now)
	digest := sha256.Sum256([]byte(token))
	entry, ok := s.entries[digest]
	if !ok || entry.expired(now) {
		return ticketEntry{}, false
	}
	return entry, true
}

type appleDistributionRequest struct {
	BuildNumber int
	SHA256      string
}

func appleJSONContentType(r *api.Request) bool {
	values := r.HTTP.Header.Values("Content-Type")
	if len(values) != 1 {
		return false
	}
	mediaType, _, err := mime.ParseMediaType(values[0])
	return err == nil && strings.EqualFold(mediaType, "application/json")
}

func readAppleDistributionBody(r *api.Request) (appleDistributionRequest, error) {
	var request appleDistributionRequest
	if r.HTTP.ContentLength > appleInstallBodyLimit {
		return request, api.Fail(http.StatusRequestEntityTooLarge, api.MessageTooLarge)
	}
	raw, err := io.ReadAll(io.LimitReader(r.HTTP.Body, appleInstallBodyLimit+1))
	if err != nil {
		return request, err
	}
	if len(raw) > appleInstallBodyLimit {
		return request, api.Fail(http.StatusRequestEntityTooLarge, api.MessageTooLarge)
	}
	if !appleJSONContentType(r) {
		return request, api.Fail(http.StatusBadRequest, api.MessageInvalidFields)
	}
	if !utf8.Valid(raw) {
		return request, api.Fail(http.StatusBadRequest, api.MessageInvalidFields)
	}
	object, err := decodeAppleStrictJSON(raw)
	if err != nil || len(object) != 2 {
		return request, api.Fail(http.StatusBadRequest, api.MessageInvalidFields)
	}
	buildValue, hasBuild := object["buildNumber"]
	shaValue, hasSHA := object["sha256"]
	if !hasBuild || !hasSHA {
		return request, api.Fail(http.StatusBadRequest, api.MessageInvalidFields)
	}
	build, ok := appleDecimalValue(buildValue)
	if !ok || build < 1 || build > 9999 {
		return request, api.Fail(http.StatusBadRequest, api.MessageInvalidFields)
	}
	sha, ok := shaValue.(string)
	if !ok || !appleSHA256.MatchString(sha) {
		return request, api.Fail(http.StatusBadRequest, api.MessageInvalidFields)
	}
	request.BuildNumber = int(build)
	request.SHA256 = sha
	return request, nil
}

func appleRequiredProfileHeader(r *api.Request) (string, error) {
	values := r.HTTP.Header.Values("X-Lantern-Profile")
	if len(values) != 1 || values[0] == "" {
		return "", api.Fail(http.StatusBadRequest, api.MessageInvalidFields)
	}
	if values[0] != r.Profile.ID {
		return "", api.Fail(http.StatusConflict, api.MessageProfileChanged)
	}
	return values[0], nil
}

type appleIssuer struct {
	Device           string
	AccountID        string
	ProfileID        string
	SessionID        string
	Native           bool
	SessionExpiresAt int64
	DeviceExpiresAt  int64
}

func readAppleIssuer(r *api.Request, headerProfile string) (appleIssuer, error) {
	var issuer appleIssuer
	err := r.Read(func(s *api.Scope) error {
		if s.Device == "" || r.Device == "" || s.Device != r.Device {
			return api.Fail(http.StatusUnauthorized, api.MessageSignIn)
		}
		if r.Profile.ID != headerProfile || s.Profile.ID != headerProfile || s.Profile.AccountID != r.Profile.AccountID {
			return api.Fail(http.StatusConflict, api.MessageProfileChanged)
		}
		if s.Profile.AccountID == api.DemoHousehold || r.Profile.AccountID == api.DemoHousehold {
			return api.Fail(http.StatusForbidden, "Demo profiles cannot install Lantern apps.")
		}
		native := r.LanternDeviceHeader()
		if native {
			var found int
			err := s.QueryRow("SELECT 1 FROM native_devices WHERE device_token=?", s.Device).Scan(&found)
			if errors.Is(err, sql.ErrNoRows) {
				return api.Fail(http.StatusUnauthorized, api.MessageSignIn)
			}
			if err != nil {
				return err
			}
		}
		var sessionID string
		var sessionExpires, deviceExpires int64
		err := s.QueryRow(`SELECT s.id,s.expires_at,d.expires_at FROM account_sessions s
			JOIN accounts a ON a.id=s.account_id JOIN devices d ON d.token=s.device_token
			WHERE s.device_token=? AND s.account_id=? AND s.expires_at>? AND d.expires_at>? AND a.disabled=0 AND a.id<>? LIMIT 1`,
			s.Device, s.Profile.AccountID, s.Now(), s.Now(), api.DemoHousehold).Scan(&sessionID, &sessionExpires, &deviceExpires)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(http.StatusUnauthorized, api.MessageSignIn)
		}
		if err != nil {
			return err
		}
		issuer = appleIssuer{
			Device:           s.Device,
			AccountID:        s.Profile.AccountID,
			ProfileID:        s.Profile.ID,
			SessionID:        sessionID,
			Native:           native,
			SessionExpiresAt: sessionExpires,
			DeviceExpiresAt:  deviceExpires,
		}
		return nil
	})
	return issuer, err
}

func (a *AppleApp) issueTicket(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) || !appleExactPath(r, "/api/apple-app/install-ticket") {
		return api.Response{}, appleNotFound()
	}
	if err := r.RateLimit("apple-install-ticket:"+r.Device, appleInstallRateLimit); err != nil {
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
	if !ok || (release.DistributionKind != "adhoc" && release.DistributionKind != "enterprise") ||
		release.BuildNumber != input.BuildNumber || release.SHA256 != input.SHA256 || release.ProvisioningExpiresAt == nil {
		return api.Response{}, appleReleaseChanged()
	}
	now := a.now()
	grantExpires := min(issuer.SessionExpiresAt, issuer.DeviceExpiresAt, release.ProvisioningExpiresAt.UnixMilli())
	if grantExpires <= now.UnixMilli() {
		return api.Response{}, appleReleaseChanged()
	}
	binding := installBinding{
		Device:              issuer.Device,
		AccountID:           issuer.AccountID,
		ProfileID:           issuer.ProfileID,
		Native:              issuer.Native,
		SessionID:           issuer.SessionID,
		Origin:              a.options.PublicOrigin.String(),
		Mode:                release.DistributionKind,
		BuildNumber:         release.BuildNumber,
		SHA256:              release.SHA256,
		GrantExpiresAtMs:    grantExpires,
		SelectionGeneration: appleSelections.current(issuer.Device),
		CheckSelection:      true,
	}
	token, expiresAt, err := a.tickets.issue(binding)
	if err != nil {
		var known *api.Error
		if errors.As(err, &known) {
			return api.Response{}, err
		}
		return api.Response{}, appleBusy()
	}
	response := api.Response{
		Status:       http.StatusOK,
		Body:         appleInstallTicketResponse{BuildNumber: release.BuildNumber, SHA256: release.SHA256, ManifestPath: appleAppPath + "manifest/" + token + ".plist", ExpiresAt: expiresAt},
		CacheControl: appleAppCache,
	}
	return response, nil
}

var errAppleBindingInvalid = errors.New("apple binding invalid")

func (a *AppleApp) checkAppleBinding(s *api.Session, binding installBinding, requireActive bool) error {
	if !appleOriginValid(a.options.PublicOrigin) || binding.Origin != a.options.PublicOrigin.String() {
		return errAppleBindingInvalid
	}
	if binding.CheckSelection && appleSelections.current(binding.Device) != binding.SelectionGeneration {
		return errAppleBindingInvalid
	}
	var sessionExpires, deviceExpires int64
	err := s.QueryRow(`SELECT s.expires_at,d.expires_at FROM account_sessions s
		JOIN accounts a ON a.id=s.account_id JOIN devices d ON d.token=s.device_token
		WHERE s.id=? AND s.device_token=? AND s.account_id=? AND s.expires_at>? AND d.expires_at>? AND a.disabled=0 AND a.id<>? LIMIT 1`,
		binding.SessionID, binding.Device, binding.AccountID, s.Now(), s.Now(), api.DemoHousehold).Scan(&sessionExpires, &deviceExpires)
	if errors.Is(err, sql.ErrNoRows) {
		return errAppleBindingInvalid
	}
	if err != nil {
		return err
	}
	if binding.Native {
		var found int
		err := s.QueryRow("SELECT 1 FROM native_devices WHERE device_token=?", binding.Device).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return errAppleBindingInvalid
		}
		if err != nil {
			return err
		}
	}
	if requireActive {
		profile, err := s.ActiveProfile(binding.Device)
		if err != nil {
			var known *api.Error
			if errors.As(err, &known) {
				return errAppleBindingInvalid
			}
			return err
		}
		if profile.ID != binding.ProfileID || profile.AccountID != binding.AccountID || profile.AccountID == api.DemoHousehold {
			return errAppleBindingInvalid
		}
		return nil
	}
	profiles, err := s.Profiles(binding.Device)
	if err != nil {
		return err
	}
	for _, profile := range profiles {
		if profile.ID == binding.ProfileID && profile.AccountID == binding.AccountID && profile.AccountID != api.DemoHousehold {
			return nil
		}
	}
	return errAppleBindingInvalid
}

func (a *AppleApp) validateAppleTicket(r *api.Request, token string) (installBinding, error) {
	entry, ok := a.tickets.lookup(token)
	if !ok {
		return installBinding{}, appleNotFound()
	}
	if err := r.ReadOpen(func(s *api.Session) error {
		return a.checkAppleBinding(s, entry.binding, true)
	}); err != nil {
		if errors.Is(err, errAppleBindingInvalid) {
			return installBinding{}, appleNotFound()
		}
		return installBinding{}, err
	}
	if _, ok := a.tickets.lookup(token); !ok {
		return installBinding{}, appleNotFound()
	}
	return entry.binding, nil
}

func (a *AppleApp) ticketRelease(binding installBinding) (appleRelease, *os.File, syscall.Stat_t, bool) {
	release, file, identity, ok := a.snapshot()
	if !ok || binding.Mode == "sideload" || (release.DistributionKind != "adhoc" && release.DistributionKind != "enterprise") ||
		release.DistributionKind != binding.Mode || release.BuildNumber != binding.BuildNumber || release.SHA256 != binding.SHA256 {
		return appleRelease{}, nil, syscall.Stat_t{}, false
	}
	return release, file, identity, true
}

func xmlEscape(text string) string {
	var builder strings.Builder
	_ = xml.EscapeText(&builder, []byte(text))
	return builder.String()
}

func encodeManifest(origin, token string, release appleRelease) []byte {
	downloadURL := origin + appleAppPath + "download/" + token + "/" + strconv.Itoa(release.BuildNumber) + "-" + release.SHA256 + ".ipa"
	var builder strings.Builder
	builder.WriteString(`<?xml version="1.0" encoding="UTF-8"?>`)
	builder.WriteString("\n")
	builder.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`)
	builder.WriteString("\n")
	builder.WriteString(`<plist version="1.0"><dict><key>items</key><array><dict>`)
	builder.WriteString("\n<key>assets</key><array><dict>\n<key>kind</key><string>software-package</string>\n<key>url</key><string>")
	builder.WriteString(xmlEscape(downloadURL))
	builder.WriteString("</string>\n</dict></array>\n<key>metadata</key><dict>\n<key>bundle-identifier</key><string>")
	builder.WriteString(xmlEscape(release.BundleID))
	builder.WriteString("</string>\n<key>bundle-version</key><string>")
	builder.WriteString(xmlEscape(strconv.Itoa(release.BuildNumber)))
	builder.WriteString("</string>\n<key>kind</key><string>software</string>\n<key>title</key><string>Lantern</string>\n</dict>\n</dict></array></dict></plist>")
	return []byte(builder.String())
}

func (a *AppleApp) manifest(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) {
		return api.Response{}, appleNotFound()
	}
	token, ok := strings.CutSuffix(r.Param("manifest"), ".plist")
	if !ok {
		return api.Response{}, appleNotFound()
	}
	if _, ok := decodeAppleCapability(token); !ok {
		return api.Response{}, appleNotFound()
	}
	if !appleExactPath(r, appleAppPath+"manifest/"+token+".plist") {
		return api.Response{}, appleNotFound()
	}
	binding, err := a.validateAppleTicket(r, token)
	if err != nil {
		return api.Response{}, err
	}
	release, _, _, ok := a.ticketRelease(binding)
	if !ok {
		return api.Response{}, appleNotFound()
	}
	return api.Response{Status: http.StatusOK, Payload: encodeManifest(a.options.PublicOrigin.String(), token, release), ContentType: "text/xml", CacheControl: appleAppCache}, nil
}

func (a *AppleApp) ticketDownload(r *api.Request) (api.Response, error) {
	if !a.validOrigin(r) {
		return api.Response{}, appleNotFound()
	}
	token := r.Param("ticket")
	if _, ok := decodeAppleCapability(token); !ok {
		return api.Response{}, appleNotFound()
	}
	binding, err := a.validateAppleTicket(r, token)
	if err != nil {
		return api.Response{}, err
	}
	release, file, identity, ok := a.ticketRelease(binding)
	if !ok {
		return api.Response{}, appleNotFound()
	}
	expectedFile := fmt.Sprintf("%d-%s.ipa", release.BuildNumber, release.SHA256)
	if r.Param("ipa") != expectedFile || !appleExactPath(r, appleAppPath+"download/"+token+"/"+expectedFile) {
		return api.Response{}, appleNotFound()
	}
	return a.serveIPA(r, release, file, identity, appleIPAType, "inline")
}
