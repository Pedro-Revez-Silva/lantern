package routes

import (
	"database/sql"
	"errors"
	"net/http"
	"reflect"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsunicode"
	"lantern/internal/store"
)

const (
	messagePasswordIncorrect = "The household password is incorrect."
	messageDemoAccess        = "Access management is unavailable for the public demo household."
	messageTryAgain          = "Household access changed. Try again."
	messageProfileUnknown    = "Profile unavailable."
	messageAboveCeiling      = "A profile cannot exceed the household age limit."
	messageRequestsOff       = "Requests are disabled for this household."
	messageRecordingOff      = "Recording is disabled for this household."
	messageTwelveProfiles    = "This household already has 12 profiles."
	messageTwelveEnabled     = "This household already has 12 enabled profiles."
	messageOwnerEnabled      = "The household owner profile must remain enabled."
	messageSignInUnavailable = "This household sign-in is unavailable."
	messageLastAdmin         = "Keep at least one enabled native administrator."
	messageScopedAdmin       = "Remove this household’s library limits before making it an administrator."
	messageHouseholdGone     = "Household unavailable."
	messageOwnPassword       = "Use Change password for your own household."
	profileLimit             = 12
)

var managementTables = append(append([]store.Table{}, identityTables...), store.Table{Name: "request_policies", Columns: []string{"account_id", "requires_approval"}})

var (
	avatars      = api.OneOf("amber", "sage", "blue", "rose", "violet")
	ageLimit     = api.Nullable(api.Integer(0, 21))
	pinShape     = regexp.MustCompile(`^\d{4,8}$`)
	householdKey = regexp.MustCompile(`^manage/accounts/[a-f0-9]{32}$`)
	resetKey     = regexp.MustCompile(`^manage/accounts/[a-f0-9]{32}/password$`)
	secret       = api.Text(api.Length(1, 256))
	newSecret    = api.Text(api.Length(8, 256))
)

var createFields = []api.Field{
	{Name: "accountId", Check: api.Text()},
	{Name: "password", Check: secret},
	{Name: "name", Check: api.Text(api.Trim, api.Length(1, 40))},
	{Name: "avatar", Check: avatars},
	{Name: "ageLimit", Check: ageLimit},
	{Name: "canRequest", Check: api.Boolean()},
	{Name: "canRecord", Check: api.Boolean(), Optional: true},
	{Name: "pin", Check: api.Text(api.Matches(pinShape)), Optional: true},
}

var protectFields = []api.Field{
	{Name: "profileId", Check: api.Text()},
	{Name: "password", Check: secret},
	{Name: "pin", Check: api.Nullable(api.Text(api.Matches(pinShape)))},
}

var editFields = []api.Field{
	{Name: "accountId", Check: api.Text()},
	{Name: "profileId", Check: api.Text()},
	{Name: "password", Check: secret},
	{Name: "name", Check: api.Text(api.Trim, api.Length(1, 40))},
	{Name: "avatar", Check: avatars},
	{Name: "ageLimit", Check: ageLimit},
	{Name: "canRequest", Check: api.Boolean()},
	{Name: "canRecord", Check: api.Boolean(), Optional: true},
	{Name: "disabled", Check: api.Boolean()},
	{Name: "pin", Check: api.Nullable(api.Text(api.Matches(pinShape))), Optional: true},
}

var passwordFields = []api.Field{{Name: "password", Check: secret}, {Name: "newPassword", Check: newSecret}}

var policyFields = []api.Field{
	{Name: "name", Check: api.Text(api.Trim, api.Length(1, 60))},
	{Name: "canRequest", Check: api.Boolean()},
	{Name: "canRecord", Check: api.Boolean(), Optional: true},
	{Name: "ageLimit", Check: ageLimit},
	{Name: "isAdmin", Check: api.Boolean()},
	{Name: "disabled", Check: api.Boolean()},
	{Name: "requestLimit", Check: api.Integer(0, 10000)},
	{Name: "requiresApproval", Check: api.Boolean()},
}

var newHouseholdFields = append(append([]api.Field{}, policyFields...),
	api.Field{Name: "username", Check: api.Text(api.Trim, api.Length(3, 100))},
	api.Field{Name: "password", Check: secret},
	api.Field{Name: "newPassword", Check: newSecret},
)

var editHouseholdFields = append(append([]api.Field{}, policyFields...), api.Field{Name: "password", Check: secret})

type fields struct{ *jsjson.Object }

func (f fields) text(name string) string {
	value, _ := f.Get(name)
	text, _ := value.(string)
	return text
}

func (f fields) flag(name string) bool {
	value, _ := f.Get(name)
	on, _ := value.(bool)
	return on
}

func (f fields) optionalFlag(name string) *bool {
	value, present := f.Get(name)
	on, ok := value.(bool)
	if !present || !ok {
		return nil
	}
	return &on
}

func (f fields) value(name string) any {
	value, _ := f.Get(name)
	return value
}

func (f fields) present(name string) bool {
	_, present := f.Get(name)
	return present
}

func shaped(r *api.Request, strict bool, spec []api.Field) (fields, error) {
	body, err := r.ReadJSON()
	if err != nil {
		return fields{}, err
	}
	shape := api.Shape
	if strict {
		shape = api.StrictShape
	}
	input, err := shape(body, spec...)
	return fields{input}, err
}

type householdRow struct {
	id, password                    string
	ageLimit, canRequest, canRecord store.Value
}

func (a householdRow) same(b householdRow) bool {
	return a.password == b.password && reflect.DeepEqual(a.ageLimit.JS(), b.ageLimit.JS()) &&
		reflect.DeepEqual(a.canRequest.JS(), b.canRequest.JS()) && reflect.DeepEqual(a.canRecord.JS(), b.canRecord.JS())
}

func attachedHousehold(s *api.Session, device, accountID string) (householdRow, error) {
	now := s.Now()
	var row householdRow
	var id, password store.Value
	err := s.QueryRow(`SELECT a.id,a.password,a.age_limit,a.can_request,a.can_record FROM accounts a JOIN account_sessions s ON s.account_id=a.id JOIN devices d ON d.token=s.device_token
    WHERE s.device_token=? AND a.id=? AND a.disabled=0 AND s.expires_at>? AND d.expires_at>? AND (?=1 OR a.id<>'demo-household')`,
		device, accountID, now, now, flag(s.Demo())).Scan(&id, &password, &row.ageLimit, &row.canRequest, &row.canRecord)
	if errors.Is(err, sql.ErrNoRows) {
		return householdRow{}, api.Fail(403, api.MessageSignInHousehold)
	}
	if err != nil {
		return householdRow{}, err
	}
	row.id, _ = id.Text()
	row.password, _ = password.Text()
	return row, nil
}

func requireManager(s *api.Session, profile api.Profile, admin bool) (string, error) {
	var id, isAdmin, isManager store.Value
	err := s.QueryRow("SELECT a.id,a.is_admin,p.is_manager FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE a.id=? AND p.id=? AND a.disabled=0 AND p.disabled=0",
		profile.AccountID, profile.ID).Scan(&id, &isAdmin, &isManager)
	if errors.Is(err, sql.ErrNoRows) {
		return "", api.Fail(403, api.MessageOwnerOnly)
	}
	if err != nil {
		return "", err
	}
	if !isManager.Truthy() || (admin && !isAdmin.Truthy()) {
		return "", api.Fail(403, api.MessageOwnerOnly)
	}
	key, _ := id.Text()
	if admin && key == api.DemoHousehold && !s.AllowDemoAdministration() {
		return "", api.Fail(403, api.MessageDemoAdmin)
	}
	return key, nil
}

func realAdmin(s *api.Session, profile api.Profile) error {
	key, err := requireManager(s, profile, true)
	if err == nil && key == api.DemoHousehold {
		return api.Fail(403, api.MessageNativeAdmin)
	}
	return err
}

type proof func(*api.Session) (householdRow, error)

func ownerProof(r *api.Request, accountID, password string) (proof, error) {
	var account householdRow
	err := r.ReadSession(func(s *api.Session) (err error) {
		account, err = attachedHousehold(s, r.Device, accountID)
		return err
	})
	if err != nil {
		return nil, err
	}
	if account.id == api.DemoHousehold {
		return nil, api.Fail(403, messageDemoAccess)
	}
	matched, err := r.VerifySecret(password, account.password)
	if err != nil {
		return nil, err
	}
	if !matched {
		return nil, api.Fail(403, messagePasswordIncorrect)
	}
	return func(s *api.Session) (householdRow, error) {
		live, err := attachedHousehold(s, r.Device, accountID)
		if err != nil {
			return householdRow{}, err
		}
		if live.password != account.password {
			return householdRow{}, api.Fail(409, messageAccessChanged)
		}
		return live, nil
	}, nil
}

func adminProof(r *api.Request, password string) (proof, error) {
	if err := r.ReadSession(func(s *api.Session) error { return realAdmin(s, r.Profile) }); err != nil {
		return nil, err
	}
	owner, err := ownerProof(r, r.Profile.AccountID, password)
	if err != nil {
		return nil, err
	}
	return func(s *api.Session) (householdRow, error) {
		live, err := owner(s)
		if err != nil {
			return householdRow{}, err
		}
		return live, realAdmin(s, r.Profile)
	}, nil
}

func stillSelected(s *api.Session, r *api.Request) error {
	active, err := activeProfileOf(s, r.Device)
	if err != nil {
		return err
	}
	if active != any(r.Profile.ID) {
		return api.Fail(409, api.MessageProfileSwitched)
	}
	return nil
}

func activeProfileOf(s *api.Session, device string) (any, error) {
	var active store.Value
	err := s.QueryRow("SELECT active_profile_id FROM devices WHERE token=?", device).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return active.JS(), err
}

func enabledProfiles(s *api.Session, accountID string) (int64, error) {
	var count int64
	err := s.QueryRow("SELECT COUNT(*) count FROM profiles WHERE account_id=? AND disabled=0", accountID).Scan(&count)
	return count, err
}

func exceedsCeiling(account householdRow, requested any) bool {
	ceiling, hasCeiling := jsNumber(account.ageLimit.JS()).(float64)
	wanted, hasWanted := requested.(float64)
	return hasCeiling && hasWanted && wanted > ceiling
}

func detachGrant(s executor, device, accountID string) error {
	result, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE token=? AND active_profile_id IN (SELECT id FROM profiles WHERE account_id=?)", device, accountID)
	if err != nil {
		return err
	}
	if affected, err := result.RowsAffected(); err == nil && affected > 0 {
		appleSelections.advance(device)
	}
	_, err = s.Exec("DELETE FROM device_accounts WHERE device_token=? AND account_id=?", device, accountID)
	return err
}

type grantWriter interface {
	executor
	Query(string, ...any) (*sql.Rows, error)
}

func revokeHousehold(s grantWriter, accountID string, except any) error {
	rows, err := s.Query("SELECT device_token FROM device_accounts WHERE account_id=? AND (? IS NULL OR device_token<>?)", accountID, except, except)
	if err != nil {
		return err
	}
	var devices []string
	for rows.Next() {
		var token string
		if err := rows.Scan(&token); err != nil {
			rows.Close()
			return err
		}
		devices = append(devices, token)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return err
	}
	for _, device := range devices {
		if err := detachGrant(s, device, accountID); err != nil {
			return err
		}
	}
	return nil
}

func clearHousehold(s *api.Session, accountID string) error {
	devices, err := appleSelectionDevices(s, "SELECT token FROM devices WHERE active_profile_id IN (SELECT id FROM profiles WHERE account_id=?)", accountID)
	if err != nil {
		return err
	}
	if _, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE active_profile_id IN (SELECT id FROM profiles WHERE account_id=?)", accountID); err != nil {
		return err
	}
	appleAdvanceSelections(devices...)
	return nil
}

type profileCreated struct {
	Name string `json:"name"`
}

func profileCreationInput(r *api.Request) (fields, householdRow, error) {
	input, err := shaped(r, false, createFields)
	if err != nil {
		return fields{}, householdRow{}, err
	}
	accountID := input.text("accountId")
	var account householdRow
	if err := r.ReadSession(func(s *api.Session) (err error) {
		account, err = attachedHousehold(s, r.Device, accountID)
		return err
	}); err != nil {
		return fields{}, householdRow{}, err
	}
	return input, account, nil
}

func (h sessions) createProfile(r *api.Request) (api.Response, error) {
	input, account, err := profileCreationInput(r)
	if err != nil {
		return api.Response{}, err
	}
	accountID := input.text("accountId")
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	matched, err := r.VerifySecret(input.text("password"), account.password)
	if err != nil {
		return api.Response{}, err
	}
	if !matched {
		return api.Response{}, api.Fail(403, messagePasswordIncorrect)
	}
	canRecord := input.optionalFlag("canRecord")
	if exceedsCeiling(account, input.value("ageLimit")) {
		return api.Response{}, api.Fail(403, messageAboveCeiling)
	}
	if input.flag("canRequest") && !account.canRequest.Truthy() {
		return api.Response{}, api.Fail(403, messageRequestsOff)
	}
	if canRecord != nil && *canRecord && !account.canRecord.Truthy() {
		return api.Response{}, api.Fail(403, messageRecordingOff)
	}
	var full bool
	if err := r.ReadSession(func(s *api.Session) error {
		count, err := enabledProfiles(s, account.id)
		full = count >= profileLimit
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if full {
		return api.Response{}, api.Fail(400, messageTwelveProfiles)
	}
	profileID := randomHex(16)
	var pin any
	if input.present("pin") && input.text("pin") != "" {
		encoded, err := r.HashSecret(input.text("pin"))
		if err != nil {
			return api.Response{}, err
		}
		pin = encoded
	}
	record := input.flag("canRequest") && account.canRecord.Truthy()
	if canRecord != nil {
		record = *canRecord
	}
	return h.answerBootstrap(r, http.StatusCreated, r.Device, func(s *api.Session) error {
		live, err := attachedHousehold(s, r.Device, accountID)
		if err != nil {
			return err
		}
		if !live.same(account) {
			return api.Fail(409, messageTryAgain)
		}
		count, err := enabledProfiles(s, account.id)
		if err != nil {
			return err
		}
		if count >= profileLimit {
			return api.Fail(409, messageTwelveEnabled)
		}
		if _, err := s.Exec("INSERT INTO profiles (id,account_id,name,avatar,age_limit,can_request,can_record,pin) VALUES (?,?,?,?,?,?,?,?)",
			profileID, account.id, input.text("name"), input.text("avatar"), input.value("ageLimit"), flag(input.flag("canRequest")), flag(record), pin); err != nil {
			return err
		}
		actor, err := activeProfileOf(s, r.Device)
		if err != nil {
			return err
		}
		return identityEvent(s, account.id, actor, "profile-created", profileID, profileCreated{Name: input.text("name")})
	})
}

func protectedProfileInput(r *api.Request) (fields, api.Profile, string, error) {
	input, err := shaped(r, false, protectFields)
	if err != nil {
		return fields{}, api.Profile{}, "", err
	}
	profileID := input.text("profileId")
	var target api.Profile
	var password string
	err = r.ReadSession(func(s *api.Session) error {
		visible, err := s.Profiles(r.Device)
		if err != nil {
			return err
		}
		found := false
		for _, profile := range visible {
			if profile.ID == profileID {
				target, found = profile, true
				break
			}
		}
		if !found {
			return api.Fail(403, messageProfileUnknown)
		}
		var stored store.Value
		if err := s.QueryRow("SELECT password FROM accounts WHERE id=?", target.AccountID).Scan(&stored); err != nil {
			return err
		}
		password, _ = stored.Text()
		return nil
	})
	if err != nil {
		return fields{}, api.Profile{}, "", err
	}
	return input, target, password, nil
}

func (h sessions) protectProfile(r *api.Request) (api.Response, error) {
	input, target, password, err := protectedProfileInput(r)
	if err != nil {
		return api.Response{}, err
	}
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	matched, err := r.VerifySecret(input.text("password"), password)
	if err != nil {
		return api.Response{}, err
	}
	if !matched {
		return api.Response{}, api.Fail(403, messagePasswordIncorrect)
	}
	var encoded any
	if pin := input.text("pin"); pin != "" {
		hashed, err := r.HashSecret(pin)
		if err != nil {
			return api.Response{}, err
		}
		encoded = hashed
	}
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
		live, err := attachedHousehold(s, r.Device, target.AccountID)
		if err != nil {
			return err
		}
		visible, err := profileVisible(s, r.Device, target.ID)
		if err != nil {
			return err
		}
		if live.password != password || !visible {
			return api.Fail(409, messageTryAgain)
		}
		actor, err := activeProfileOf(s, r.Device)
		if err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE profiles SET pin=? WHERE id=?", encoded, target.ID); err != nil {
			return err
		}
		devices, err := appleSelectionDevices(s, "SELECT token FROM devices WHERE active_profile_id=?", target.ID)
		if err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE active_profile_id=?", target.ID); err != nil {
			return err
		}
		appleAdvanceSelections(devices...)
		return identityEvent(s, target.AccountID, actor, "profile-pin-changed", target.ID, emptyDetail{})
	})
}

type profileUpdated struct {
	Name       string `json:"name"`
	Disabled   bool   `json:"disabled"`
	AgeLimit   any    `json:"ageLimit"`
	CanRequest bool   `json:"canRequest"`
	CanRecord  bool   `json:"canRecord"`
	PinChanged bool   `json:"pinChanged"`
}

func (h sessions) editProfile(r *api.Request) (api.Response, error) {
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, editFields)
	if err != nil {
		return api.Response{}, err
	}
	check, err := ownerProof(r, input.text("accountId"), input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	pinChanged := input.present("pin")
	var pin any
	if pinChanged && input.value("pin") != nil {
		encoded, err := r.HashSecret(input.text("pin"))
		if err != nil {
			return api.Response{}, err
		}
		pin = encoded
	}
	canRecord := input.optionalFlag("canRecord")
	disabled := input.flag("disabled")
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
		account, err := check(s)
		if err != nil {
			return err
		}
		var row api.ProfileRow
		err = s.QueryRow("SELECT "+api.ProfileColumns+" FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND p.account_id=?", input.text("profileId"), account.id).Scan(row.Targets()...)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, messageProfileUnknown)
		}
		if err != nil {
			return err
		}
		actor, err := activeProfileOf(s, r.Device)
		if err != nil {
			return err
		}
		if row.IsManager.Truthy() && disabled {
			return api.Fail(409, messageOwnerEnabled)
		}
		if exceedsCeiling(account, input.value("ageLimit")) {
			return api.Fail(403, messageAboveCeiling)
		}
		if input.flag("canRequest") && !account.canRequest.Truthy() {
			return api.Fail(403, messageRequestsOff)
		}
		if canRecord != nil && *canRecord && !account.canRecord.Truthy() {
			return api.Fail(403, messageRecordingOff)
		}
		if row.Disabled.Truthy() && !disabled {
			count, err := enabledProfiles(s, account.id)
			if err != nil {
				return err
			}
			if count >= profileLimit {
				return api.Fail(409, messageTwelveEnabled)
			}
		}
		record := row.CanRecord.JS()
		recordAfter := row.CanRecord.Truthy()
		if canRecord != nil {
			record, recordAfter = flag(*canRecord), *canRecord
		}
		storedPin := row.Pin.JS()
		if pinChanged {
			storedPin = pin
		}
		id, _ := row.ID.Text()
		if _, err := s.Exec("UPDATE profiles SET name=?,avatar=?,age_limit=?,can_request=?,can_record=?,disabled=?,pin=? WHERE id=?",
			input.text("name"), input.text("avatar"), input.value("ageLimit"), flag(input.flag("canRequest")), record, flag(disabled), storedPin, id); err != nil {
			return err
		}
		ageChanged := !reflect.DeepEqual(jsNumber(row.AgeLimit.JS()), jsNumber(input.value("ageLimit")))
		if disabled || pinChanged || ageChanged || row.CanRequest.Truthy() != input.flag("canRequest") || (canRecord != nil && row.CanRecord.Truthy() != *canRecord) {
			devices, err := appleSelectionDevices(s, "SELECT token FROM devices WHERE active_profile_id=?", id)
			if err != nil {
				return err
			}
			if _, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE active_profile_id=?", id); err != nil {
				return err
			}
			appleAdvanceSelections(devices...)
		}
		return identityEvent(s, account.id, actor, "profile-updated", id, profileUpdated{
			Name: input.text("name"), Disabled: disabled, AgeLimit: input.value("ageLimit"), CanRequest: input.flag("canRequest"), CanRecord: recordAfter, PinChanged: pinChanged,
		})
	})
}

func jsNumber(value any) any {
	if whole, ok := value.(int64); ok {
		return float64(whole)
	}
	return value
}

func (h sessions) changePassword(r *api.Request) (api.Response, error) {
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, passwordFields)
	if err != nil {
		return api.Response{}, err
	}
	raw := randomHex(16) + randomHex(16)
	next := api.Digest(raw)
	if err := r.ReadSession(func(s *api.Session) error {
		_, err := requireManager(s, r.Profile, false)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	check, err := ownerProof(r, r.Profile.AccountID, input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	encoded, err := r.HashSecret(input.text("newPassword"))
	if err != nil {
		return api.Response{}, err
	}
	response, err := h.answerBootstrap(r, http.StatusOK, next, func(s *api.Session) error {
		if err := stillSelected(s, r); err != nil {
			return err
		}
		if _, err := check(s); err != nil {
			return err
		}
		if _, err := requireManager(s, r.Profile, false); err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE accounts SET password=? WHERE id=?", encoded, r.Profile.AccountID); err != nil {
			return err
		}
		if err := revokeHousehold(s, r.Profile.AccountID, r.Device); err != nil {
			return err
		}
		if err := rotateDevice(s, r.Device, next); err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE account_sessions SET last_seen_at=?,expires_at=(SELECT expires_at FROM devices WHERE token=?) WHERE account_id=? AND device_token=?", s.Now(), next, r.Profile.AccountID, next); err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", r.Profile.ID, next); err != nil {
			return err
		}
		appleSelections.advance(next)
		return identityEvent(s, r.Profile.AccountID, r.Profile.ID, "password-changed", nil, emptyDetail{})
	})
	if err != nil {
		return api.Response{}, err
	}
	response.SetCookie = r.SessionCookie(raw)
	return response, nil
}

type labelDetail struct {
	Label any `json:"label"`
}

func (h sessions) deviceAction(r *api.Request) (api.Response, error) {
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	object, ok := body.(*jsjson.Object)
	if !ok {
		return api.Response{}, api.Fail(400, api.MessageInvalidFields)
	}
	action, _ := object.Get("action")
	var spec []api.Field
	switch action {
	case "rename":
		spec = []api.Field{{Name: "action", Check: api.Text()}, {Name: "password", Check: secret}, {Name: "sessionId", Check: api.Text()}, {Name: "label", Check: api.Text(api.Trim, api.Length(1, 60))}}
	case "revoke":
		spec = []api.Field{{Name: "action", Check: api.Text()}, {Name: "password", Check: secret}, {Name: "sessionId", Check: api.Text()}}
	case "revoke-others":
		spec = []api.Field{{Name: "action", Check: api.Text()}, {Name: "password", Check: secret}}
	default:
		return api.Response{}, api.Fail(400, api.MessageInvalidFields)
	}
	shapedInput, err := api.StrictShape(body, spec...)
	if err != nil {
		return api.Response{}, err
	}
	input := fields{shapedInput}
	if err := r.ReadSession(func(s *api.Session) error {
		_, err := requireManager(s, r.Profile, false)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	check, err := ownerProof(r, r.Profile.AccountID, input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
		if err := stillSelected(s, r); err != nil {
			return err
		}
		if _, err := check(s); err != nil {
			return err
		}
		if _, err := requireManager(s, r.Profile, false); err != nil {
			return err
		}
		accountID := r.Profile.AccountID
		if action == "revoke-others" {
			if err := revokeHousehold(s, accountID, r.Device); err != nil {
				return err
			}
			return identityEvent(s, accountID, r.Profile.ID, "other-devices-revoked", nil, emptyDetail{})
		}
		var id, device, label store.Value
		err := s.QueryRow("SELECT id,device_token,label FROM account_sessions WHERE id=? AND account_id=?", input.text("sessionId"), accountID).Scan(&id, &device, &label)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, messageSignInUnavailable)
		}
		if err != nil {
			return err
		}
		if action == "rename" {
			if _, err := s.Exec("UPDATE account_sessions SET label=? WHERE id=?", input.text("label"), id.JS()); err != nil {
				return err
			}
			return identityEvent(s, accountID, r.Profile.ID, "device-renamed", id.JS(), labelDetail{Label: input.text("label")})
		}
		token, _ := device.Text()
		if err := detachGrant(s, token, accountID); err != nil {
			return err
		}
		return identityEvent(s, accountID, r.Profile.ID, "device-revoked", id.JS(), labelDetail{Label: label.JS()})
	})
}

func savePolicy(s *api.Session, accountID string, input fields, canRecord *bool) error {
	isAdmin, disabled := input.flag("isAdmin"), input.flag("disabled")
	if !isAdmin || disabled {
		var other any
		err := s.QueryRow("SELECT id FROM accounts WHERE id<>? AND id<>'demo-household' AND is_admin=1 AND disabled=0", accountID).Scan(&other)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(409, messageLastAdmin)
		}
		if err != nil {
			return err
		}
	}
	if isAdmin {
		scoped, err := libraryScoped(s, accountID)
		if err != nil {
			return err
		}
		if scoped {
			return api.Fail(409, messageScopedAdmin)
		}
	}
	var priorAge, priorRequest, priorRecord, priorAdmin store.Value
	if err := s.QueryRow("SELECT age_limit,can_request,can_record,is_admin FROM accounts WHERE id=?", accountID).Scan(&priorAge, &priorRequest, &priorRecord, &priorAdmin); err != nil {
		return err
	}
	record := priorRecord.JS()
	if canRecord != nil {
		record = flag(*canRecord)
	}
	if _, err := s.Exec("UPDATE accounts SET name=?,can_request=?,can_record=?,age_limit=?,is_admin=?,disabled=?,request_limit=? WHERE id=?",
		input.text("name"), flag(input.flag("canRequest")), record, input.value("ageLimit"), flag(isAdmin), flag(disabled), input.value("requestLimit"), accountID); err != nil {
		return err
	}
	if _, err := s.Exec("INSERT INTO request_policies (account_id,requires_approval) VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET requires_approval=excluded.requires_approval",
		accountID, flag(input.flag("requiresApproval"))); err != nil {
		return err
	}
	if disabled {
		return revokeHousehold(s, accountID, nil)
	}
	if !reflect.DeepEqual(jsNumber(priorAge.JS()), jsNumber(input.value("ageLimit"))) || priorRequest.Truthy() != input.flag("canRequest") ||
		(canRecord != nil && priorRecord.Truthy() != *canRecord) || priorAdmin.Truthy() != isAdmin {
		return clearHousehold(s, accountID)
	}
	return nil
}

func libraryScoped(s *api.Session, accountID string) (bool, error) {
	var found any
	err := s.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_access_scopes'").Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	err = s.QueryRow(`SELECT 1 FROM library_access_scopes WHERE libraries IS NOT NULL
       AND ((subject='account' AND subject_id=?)
         OR (subject='profile' AND subject_id IN (SELECT id FROM profiles WHERE account_id=?)))`, accountID, accountID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (h sessions) inspectNewHousehold(r *api.Request) (bool, error) {
	if err := manageFamily.hit(r, r.Device); err != nil {
		return false, err
	}
	input, err := shaped(r, true, newHouseholdFields)
	if err != nil {
		return false, err
	}
	return r.HandBack(jsunicode.Deferred(input.text("username")), unprovenUsername())
}

type householdCreated struct {
	AccountID string `json:"accountId"`
}

func (h sessions) createHousehold(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, newHouseholdFields)
	if err != nil {
		return api.Response{}, err
	}
	check, err := adminProof(r, input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	encoded, err := r.HashSecret(input.text("newPassword"))
	if err != nil {
		return api.Response{}, err
	}
	username := jsunicode.UsernameKey(input.text("username"))
	accountID, ownerID := randomHex(16), randomHex(16)
	record := input.flag("canRequest")
	if explicit := input.optionalFlag("canRecord"); explicit != nil {
		record = *explicit
	}
	err = r.WriteSession(func(s *api.Session) error {
		if err := stillSelected(s, r); err != nil {
			return err
		}
		if _, err := check(s); err != nil {
			return err
		}
		var taken any
		err := s.QueryRow("SELECT id FROM accounts WHERE username=?", username).Scan(&taken)
		if err == nil {
			return api.Fail(409, messageUsernameTaken)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if _, err := s.Exec("INSERT INTO accounts (id,username,name,password) VALUES (?,?,?,?)", accountID, username, input.text("name"), encoded); err != nil {
			return err
		}
		if _, err := s.Exec("INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,'amber',1)", ownerID, accountID, input.text("name")); err != nil {
			return err
		}
		if err := savePolicy(s, accountID, input, &record); err != nil {
			return err
		}
		return identityEvent(s, accountID, r.Profile.ID, "account-created", accountID, profileCreated{Name: input.text("name")})
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: http.StatusCreated, Body: householdCreated{AccountID: accountID}}, nil
}

type householdUpdated struct {
	Name             string `json:"name"`
	CanRequest       bool   `json:"canRequest"`
	CanRecord        bool   `json:"canRecord"`
	AgeLimit         any    `json:"ageLimit"`
	IsAdmin          bool   `json:"isAdmin"`
	Disabled         bool   `json:"disabled"`
	RequestLimit     any    `json:"requestLimit"`
	RequiresApproval bool   `json:"requiresApproval"`
}

func householdExists(s *api.Session, accountID string) error {
	if accountID == api.DemoHousehold {
		return api.Fail(404, messageHouseholdGone)
	}
	var found any
	err := s.QueryRow("SELECT id FROM accounts WHERE id=?", accountID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return api.Fail(404, messageHouseholdGone)
	}
	return err
}

func (h sessions) editHousehold(r *api.Request) (api.Response, error) {
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, editHouseholdFields)
	if err != nil {
		return api.Response{}, err
	}
	accountID := r.Param("account")
	check, err := adminProof(r, input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
		if err := stillSelected(s, r); err != nil {
			return err
		}
		if _, err := check(s); err != nil {
			return err
		}
		if err := householdExists(s, accountID); err != nil {
			return err
		}
		if err := savePolicy(s, accountID, input, input.optionalFlag("canRecord")); err != nil {
			return err
		}
		record := input.optionalFlag("canRecord")
		recordAfter := false
		if record != nil {
			recordAfter = *record
		} else {
			var stored store.Value
			if err := s.QueryRow("SELECT can_record FROM accounts WHERE id=?", accountID).Scan(&stored); err != nil {
				return err
			}
			recordAfter = stored.Truthy()
		}
		return identityEvent(s, accountID, r.Profile.ID, "account-updated", accountID, householdUpdated{
			Name: input.text("name"), CanRequest: input.flag("canRequest"), CanRecord: recordAfter, AgeLimit: input.value("ageLimit"),
			IsAdmin: input.flag("isAdmin"), Disabled: input.flag("disabled"), RequestLimit: input.value("requestLimit"), RequiresApproval: input.flag("requiresApproval"),
		})
	})
}

func (h sessions) resetHouseholdPassword(r *api.Request) (api.Response, error) {
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, passwordFields)
	if err != nil {
		return api.Response{}, err
	}
	accountID := r.Param("account")
	check, err := adminProof(r, input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	encoded, err := r.HashSecret(input.text("newPassword"))
	if err != nil {
		return api.Response{}, err
	}
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
		if err := stillSelected(s, r); err != nil {
			return err
		}
		if _, err := check(s); err != nil {
			return err
		}
		if accountID == r.Profile.AccountID {
			return api.Fail(409, messageOwnPassword)
		}
		if err := householdExists(s, accountID); err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE accounts SET password=? WHERE id=?", encoded, accountID); err != nil {
			return err
		}
		if err := revokeHousehold(s, accountID, nil); err != nil {
			return err
		}
		return identityEvent(s, accountID, r.Profile.ID, "password-reset", accountID, emptyDetail{})
	})
}

func labelsCounted(path string) bool {
	return strings.HasPrefix(path, "media-versions/") && !strings.HasSuffix(path, "/playback") && strings.Contains(path, "/labels/")
}
