package routes

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"net/http"
	"regexp"

	"lantern/internal/api"
	"lantern/internal/store"
)

const (
	pairingAlphabet  = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	pairingLifetime  = 5 * 60000
	pairingCreations = 10
	pairingApprovals = 10
	pendingPairings  = 100
)

var (
	pairingToken     = regexp.MustCompile(`^LanternPair ([a-f0-9]{64})$`)
	pairingCodeShape = regexp.MustCompile(`^[A-Z2-9]{8}$`)
)

var tvPairingTables = []store.Table{
	{Name: "tv_pairing", Columns: []string{"token_hash", "code", "label", "expires_at", "approved_account_id"}},
	{Name: "native_devices", Columns: []string{"device_token", "created_at"}},
}

var pairingStartFields = []api.Field{{Name: "label", Check: api.Text(api.Trim, api.Length(1, 60))}}

var pairingApproveFields = []api.Field{
	{Name: "code", Check: api.Text(api.Matches(pairingCodeShape))},
	{Name: "password", Check: api.Text(api.Length(1, 256))},
}

type pairingStarted struct {
	Token     string `json:"token"`
	Code      string `json:"code"`
	ExpiresAt int64  `json:"expiresAt"`
}

type pairingPending struct {
	State string `json:"state"`
}

type pairingApproved struct {
	State     string `json:"state"`
	Household any    `json:"household"`
	ExpiresAt any    `json:"expiresAt"`
}

type pairingDone struct {
	OK    bool `json:"ok"`
	Label any  `json:"label"`
}

func pairingCodeText() string {
	raw := make([]byte, 8)
	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}
	code := make([]byte, 8)
	for i, b := range raw {
		code[i] = pairingAlphabet[b&31]
	}
	return string(code)
}

func startPairing(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("tv-pairing", pairingCreations); err != nil {
		return api.Response{}, err
	}
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.StrictShape(body, pairingStartFields...)
	if err != nil {
		return api.Response{}, err
	}
	label, _ := input.Get("label")
	started := pairingStarted{Token: randomHex(16) + randomHex(16), Code: pairingCodeText()}
	err = r.WriteSession(func(s *api.Session) error {
		now := s.Now()
		if _, err := s.Exec("DELETE FROM tv_pairing WHERE expires_at<?", now); err != nil {
			return err
		}
		var pending int
		if err := s.QueryRow("SELECT COUNT(*) n FROM tv_pairing").Scan(&pending); err != nil {
			return err
		}
		if pending >= pendingPairings {
			return api.Fail(429, "Too many pending TV connections. Try again later.")
		}
		started.ExpiresAt = now + pairingLifetime
		_, err := s.Exec("INSERT INTO tv_pairing VALUES (?,?,?,?,NULL)", api.Digest(started.Token), started.Code, label, started.ExpiresAt)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: http.StatusCreated, Body: started}, nil
}

type pairingRow struct {
	approved store.Value
}

func lookupPairing(s *api.Session, hashed string) (pairingRow, error) {
	var row pairingRow
	err := s.QueryRow("SELECT approved_account_id FROM tv_pairing WHERE token_hash=? AND expires_at>?", hashed, s.Now()).Scan(&row.approved)
	if errors.Is(err, sql.ErrNoRows) {
		return row, api.Fail(401, "This TV connection code expired. Request a new code.")
	}
	return row, err
}

func pairingStatus(r *api.Request) (api.Response, error) {
	authorization, _ := r.Header("Authorization")
	match := pairingToken.FindStringSubmatch(authorization)
	if match == nil {
		return api.Response{}, api.Fail(401, "This TV connection code expired. Request a new code.")
	}
	hashed := api.Digest(match[1])
	var pending bool
	err := r.ReadSession(func(s *api.Session) error {
		row, err := lookupPairing(s, hashed)
		pending = err == nil && !row.approved.Truthy()
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if pending {
		return api.JSON(pairingPending{State: "pending"}), nil
	}
	var answer any
	err = r.WriteSession(func(s *api.Session) error {
		row, err := lookupPairing(s, hashed)
		if err != nil {
			return err
		}
		if !row.approved.Truthy() {
			answer = pairingPending{State: "pending"}
			return nil
		}
		accountID := api.JSString(row.approved.JS())
		now := s.Now()
		var name store.Value
		err = s.QueryRow(`SELECT a.name FROM accounts a JOIN account_sessions s ON s.account_id=a.id JOIN devices d ON d.token=s.device_token
    WHERE s.device_token=? AND a.id=? AND a.disabled=0 AND s.expires_at>? AND d.expires_at>? AND (?=1 OR a.id<>'demo-household')`,
			hashed, accountID, now, now, flag(s.Demo())).Scan(&name)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(403, api.MessageSignInHousehold)
		}
		if err != nil {
			return err
		}
		if _, err := s.Exec("DELETE FROM tv_pairing WHERE token_hash=?", hashed); err != nil {
			return err
		}
		var expires store.Value
		if err := s.QueryRow("SELECT MIN(d.expires_at,s.expires_at) expires_at FROM devices d JOIN account_sessions s ON s.device_token=d.token WHERE d.token=? AND s.account_id=?", hashed, accountID).Scan(&expires); err != nil {
			return err
		}
		answer = pairingApproved{State: "approved", Household: name.JS(), ExpiresAt: expires.JS()}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(answer), nil
}

func managerPassword(s *api.Scope) (string, store.Value, error) {
	account, err := s.RequireManager()
	if err != nil {
		return "", store.Value{}, err
	}
	var password store.Value
	if err := s.QueryRow("SELECT password FROM accounts WHERE id=?", account.Key()).Scan(&password); err != nil {
		return "", store.Value{}, err
	}
	return account.Key(), password, nil
}

func approvePairing(r *api.Request) (api.Response, error) {
	err := r.Read(func(s *api.Scope) error {
		_, err := s.RequireManager()
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := r.RateLimit("tv-approve:"+r.Profile.AccountID, pairingApprovals); err != nil {
		return api.Response{}, err
	}
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.StrictShape(body, pairingApproveFields...)
	if err != nil {
		return api.Response{}, err
	}
	codeValue, _ := input.Get("code")
	passwordValue, _ := input.Get("password")
	var manager string
	var stored store.Value
	err = r.Read(func(s *api.Scope) error {
		var err error
		if manager, stored, err = managerPassword(s); err != nil {
			return err
		}
		return s.RequireAttached(manager)
	})
	if err != nil {
		return api.Response{}, err
	}
	encoded, _ := stored.Text()
	matched, err := r.VerifySecret(passwordValue.(string), encoded)
	if err != nil {
		return api.Response{}, err
	}
	if !matched {
		return api.Response{}, api.Fail(403, "The household password is incorrect.")
	}
	var done pairingDone
	err = r.Write(func(w *api.Writing) error {
		account, live, err := managerPassword(&w.Scope)
		if err != nil {
			return err
		}
		if err := w.RequireAttached(manager); err != nil {
			return err
		}
		if account != manager || !sameValue(live, stored) {
			return api.Fail(403, messageAccessChanged)
		}
		var hashed, label store.Value
		err = w.QueryRow("SELECT token_hash,label FROM tv_pairing WHERE code=? AND expires_at>? AND approved_account_id IS NULL", codeValue, w.Now()).Scan(&hashed, &label)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, "No pending TV connection matches this code.")
		}
		if err != nil {
			return err
		}
		token := api.JSString(hashed.JS())
		now := w.Now()
		if _, err := w.Exec("INSERT INTO devices (token,expires_at) VALUES (?,?)", token, now+sessionDuration); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO native_devices VALUES (?,?)", token, now); err != nil {
			return err
		}
		if err := attachAccount(w, w, token, account); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE account_sessions SET label=? WHERE device_token=? AND account_id=?", label.JS(), token, account); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE tv_pairing SET approved_account_id=? WHERE token_hash=?", account, token); err != nil {
			return err
		}
		if err := identityEvent(w, account, w.Profile.ID, "tv-paired", nil, pairingLabel{Label: label.JS()}); err != nil {
			return err
		}
		done = pairingDone{OK: true, Label: label.JS()}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(done), nil
}

type pairingLabel struct {
	Label any `json:"label"`
}

func disconnectTV(r *api.Request) (api.Response, error) {
	err := r.WriteSession(func(s *api.Session) error {
		var native any
		err := s.QueryRow("SELECT device_token FROM native_devices WHERE device_token=?", r.Device).Scan(&native)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(403, "This is not a paired TV sign-in.")
		}
		if err != nil {
			return err
		}
		_, err = s.Exec("DELETE FROM devices WHERE token=?", r.Device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}
