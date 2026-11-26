package routes

import (
	"database/sql"
	"errors"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const (
	messageTVSignIn      = "Manage TV sign-ins from household settings."
	messageProfileGone   = "This profile is not available on this device."
	messageProfilePIN    = "Enter the correct profile PIN."
	messageProfileMoved  = "This profile changed. Choose it again."
	messageAccessChanged = "Household access changed. Sign in again."
	profileAttempts      = 10
)

var profileSelectFields = []api.Field{
	{Name: "profileId", Check: api.Text()},
	{Name: "pin", Check: api.Text(api.Length(0, 20)), Optional: true},
}

var logoutFields = []api.Field{{Name: "accountId", Check: api.Text()}}

type sessions struct {
	env nodeenv.Options
}

func (h sessions) bootstrap(r *api.Request) (api.Response, error) {
	var body bootstrapBody
	err := r.ReadSession(func(s *api.Session) (err error) {
		body, err = bootstrapOf(s, h.env, r.Device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(body), nil
}

func (h sessions) selectProfile(r *api.Request) (api.Response, error) {
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(body, profileSelectFields...)
	if err != nil {
		return api.Response{}, err
	}
	value, _ := input.Get("profileId")
	profileID := value.(string)
	pinValue, _ := input.Get("pin")
	pin, _ := pinValue.(string)
	if err := r.RateLimit("profile:"+r.Device+":"+profileID, profileAttempts); err != nil {
		return api.Response{}, err
	}
	var stored store.Value
	err = r.ReadSession(func(s *api.Session) error {
		visible, err := profileVisible(s, r.Device, profileID)
		if err != nil {
			return err
		}
		if !visible {
			return api.Fail(403, messageProfileGone)
		}
		return s.QueryRow("SELECT pin FROM profiles WHERE id=?", profileID).Scan(&stored)
	})
	if err != nil {
		return api.Response{}, err
	}
	if stored.Truthy() {
		encoded, _ := stored.Text()
		matched := false
		if pin != "" {
			if matched, err = r.VerifySecret(pin, encoded); err != nil {
				return api.Response{}, err
			}
		}
		if !matched {
			return api.Response{}, api.Fail(403, messageProfilePIN)
		}
	}
	var answer bootstrapBody
	err = r.WriteSession(func(s *api.Session) error {
		visible, err := profileVisible(s, r.Device, profileID)
		if err != nil {
			return err
		}
		var live store.Value
		err = s.QueryRow("SELECT pin FROM profiles WHERE id=?", profileID).Scan(&live)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if !visible || errors.Is(err, sql.ErrNoRows) || !sameValue(live, stored) {
			return api.Fail(403, messageProfileMoved)
		}
		if _, err := s.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", profileID, r.Device); err != nil {
			return err
		}
		answer, err = bootstrapOf(s, h.env, r.Device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(answer), nil
}

func sameValue(a, b store.Value) bool {
	left, leftText := a.Text()
	right, rightText := b.Text()
	if leftText || rightText {
		return leftText && rightText && left == right
	}
	return a.IsNull() && b.IsNull()
}

func profileVisible(s *api.Session, device, profileID string) (bool, error) {
	available, err := s.Profiles(device)
	if err != nil {
		return false, err
	}
	for _, profile := range available {
		if profile.ID == profileID {
			return true, nil
		}
	}
	return false, nil
}

func (h sessions) clearProfile(r *api.Request) (api.Response, error) {
	var answer bootstrapBody
	err := r.WriteSession(func(s *api.Session) error {
		if s.Device != r.Device {
			return api.Fail(401, api.MessageSignIn)
		}
		if _, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE token=?", r.Device); err != nil {
			return err
		}
		var err error
		answer, err = bootstrapOf(s, h.env, r.Device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(answer), nil
}

func (h sessions) logout(r *api.Request) (api.Response, error) {
	if r.LanternDeviceHeader() {
		return api.Response{}, api.Fail(403, messageTVSignIn)
	}
	if r.Device == "" {
		return api.Response{}, api.Fail(401, api.MessageSignIn)
	}
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(body, logoutFields...)
	if err != nil {
		return api.Response{}, err
	}
	value, _ := input.Get("accountId")
	accountID := value.(string)
	var answer bootstrapBody
	err = r.WriteSession(func(s *api.Session) error {
		var granted any
		err := s.QueryRow("SELECT account_id FROM device_accounts WHERE device_token=? AND account_id=?", r.Device, accountID).Scan(&granted)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil {
			if _, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE token=? AND active_profile_id IN (SELECT id FROM profiles WHERE account_id=?)", r.Device, accountID); err != nil {
				return err
			}
			if _, err := s.Exec("DELETE FROM device_accounts WHERE device_token=? AND account_id=?", r.Device, accountID); err != nil {
				return err
			}
			if err := identityEvent(s, accountID, nil, "signed-out", nil, emptyDetail{}); err != nil {
				return err
			}
		}
		answer, err = bootstrapOf(s, h.env, r.Device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(answer), nil
}

func (h sessions) demo(r *api.Request) (api.Response, error) {
	if r.LanternDeviceHeader() {
		return api.Response{}, api.Fail(403, messageTVSignIn)
	}
	if !h.env.Demo {
		return api.Response{}, api.Fail(404, "Demo access is disabled.")
	}
	raw := randomHex(16) + randomHex(16)
	device := api.Digest(raw)
	var answer bootstrapBody
	err := r.WriteSession(func(s *api.Session) error {
		var password, disabled store.Value
		err := s.QueryRow("SELECT password,disabled FROM accounts WHERE id=?", api.DemoHousehold).Scan(&password, &disabled)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && disabled.Truthy()) {
			return api.Fail(401, messageAccessChanged)
		}
		if err != nil {
			return err
		}
		if err := rotateDevice(s, s.Device, device); err != nil {
			return err
		}
		if err := attachAccount(s, s, device, api.DemoHousehold); err != nil {
			return err
		}
		if err := identityEvent(s, api.DemoHousehold, nil, "signed-in", nil, emptyDetail{}); err != nil {
			return err
		}
		answer, err = bootstrapOf(s, h.env, device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: http.StatusOK, Body: answer, SetCookie: r.SessionCookie(raw)}, nil
}
