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
)

var profileSelectFields = []api.Field{
	{Name: "profileId", Check: api.Text()},
	{Name: "pin", Check: api.Text(api.Length(0, 20)), Optional: true},
}

var logoutFields = []api.Field{{Name: "accountId", Check: api.Text()}}

type sessions struct {
	env         nodeenv.Options
	sourceLogin jellyfinSourceLogin
}

func (h sessions) bootstrap(r *api.Request) (api.Response, error) {
	return h.readBootstrap(r, http.StatusOK, r.Device)
}

func (h sessions) readBootstrap(r *api.Request, status int, device string) (api.Response, error) {
	var body bootstrapBody
	err := r.ReadOpen(func(s *api.Session) (err error) {
		body, err = bootstrapOf(s, h.env, device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: status, Body: body}, nil
}

func (h sessions) answerBootstrap(r *api.Request, status int, device string, work func(*api.Session) error) (api.Response, error) {
	if err := r.WriteSession(work); err != nil {
		return api.Response{}, err
	}
	return h.readBootstrap(r, status, device)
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
	if err := profileFamily.hit(r, r.Device+":"+profileID); err != nil {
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
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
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
		result, err := s.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", profileID, r.Device)
		if err != nil {
			return err
		}
		if affected, err := result.RowsAffected(); err == nil && affected > 0 {
			appleSelections.advance(r.Device)
		}
		return nil
	})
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
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
		if s.Device != r.Device {
			return api.Fail(401, api.MessageSignIn)
		}
		result, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE token=?", r.Device)
		if err != nil {
			return err
		}
		if affected, err := result.RowsAffected(); err == nil && affected > 0 {
			appleSelections.advance(r.Device)
		}
		return nil
	})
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
	return h.answerBootstrap(r, http.StatusOK, r.Device, func(s *api.Session) error {
		var granted any
		err := s.QueryRow("SELECT account_id FROM device_accounts WHERE device_token=? AND account_id=?", r.Device, accountID).Scan(&granted)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil {
			result, err := s.Exec("UPDATE devices SET active_profile_id=NULL WHERE token=? AND active_profile_id IN (SELECT id FROM profiles WHERE account_id=?)", r.Device, accountID)
			if err != nil {
				return err
			}
			if affected, err := result.RowsAffected(); err == nil && affected > 0 {
				appleSelections.advance(r.Device)
			}
			if _, err := s.Exec("DELETE FROM device_accounts WHERE device_token=? AND account_id=?", r.Device, accountID); err != nil {
				return err
			}
			return identityEvent(s, accountID, nil, "signed-out", nil, emptyDetail{})
		}
		return nil
	})
}

func (h sessions) demo(r *api.Request) (api.Response, error) {
	if r.LanternDeviceHeader() {
		return api.Response{}, api.Fail(403, messageTVSignIn)
	}
	if !h.env.Demo {
		return api.Response{}, api.Fail(404, "Demo access is disabled.")
	}
	return h.openSession(r, api.DemoHousehold, nil, nil)
}
