package routes

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/httpbody"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const (
	sourceLoginUnavailable = "The account migration service is unavailable."
	sourceClaimUnavailable = "This account moved from Jellyfin, and Lantern cannot check its Jellyfin password right now. Try again later."
	sourceAlreadyMoved     = "This Jellyfin account already moved to Lantern. Sign in with your Lantern username, or ask your Lantern administrator for a setup link."
	sourceAlreadyMigrated  = "This Jellyfin account was already migrated. Use its Lantern username."
	sourceUnconfirmed      = "Lantern cannot confirm which Jellyfin server this account belongs to. Ask your Lantern administrator."
)

var sourceClaimToken = regexp.MustCompile(`^[A-Za-z0-9._~-]{8,256}$`)

type jellyfinSourceLogin struct {
	legacyURL     string
	importOptions jellyfinMetadataOptions
	media         media.Options
}

func newJellyfinSourceLogin(env nodeenv.Options) jellyfinSourceLogin {
	if !env.Standalone {
		return jellyfinSourceLogin{}
	}
	return jellyfinSourceLogin{
		legacyURL:     env.JellyfinURL,
		importOptions: newJellyfinMetadataOptions(os.LookupEnv, metadataHTTPClient(os.LookupEnv)),
		media:         env.Media,
	}
}

type sourceCredentialClient struct {
	client        *http.Client
	base          *jellyfinBaseURL
	authorization string
}

func (c sourceCredentialClient) post(ctx context.Context, endpoint, body, accept, authorization string, timeout time.Duration) (int, any, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	target, err := c.base.resolve(endpoint)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target.String(), strings.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	req.URL = target
	if err := configureJellyfinProxyPath(req, c.client); err != nil {
		return 0, nil, err
	}
	metadataHeaders(req, authorization, accept)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	reply, err := c.client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer reply.Body.Close()
	switch reply.StatusCode {
	case 301, 302, 303, 307, 308:
		return 0, nil, errors.New("Jellyfin returned a redirect")
	}
	if body == "" || reply.StatusCode < 200 || reply.StatusCode >= 300 {
		return reply.StatusCode, nil, nil
	}
	data, err := httpbody.Read(reply, 1048576)
	if errors.Is(err, httpbody.ErrOversize) {
		return reply.StatusCode, nil, err
	}
	if err != nil {
		return 0, nil, err
	}
	value, err := jsjson.Parse(jsstring.DecodeStrippingBOM(data))
	return reply.StatusCode, value, err
}

func (c sourceCredentialClient) authenticate(ctx context.Context, username, password, accept string) (int, any, error) {
	body, err := jsjson.Marshal(struct {
		Username string `json:"Username"`
		Pw       string `json:"Pw"`
	}{username, password})
	if err != nil {
		return 0, nil, err
	}
	return c.post(ctx, "Users/AuthenticateByName", string(body), accept, c.authorization, 10*time.Second)
}

func (c sourceCredentialClient) logout(ctx context.Context, token string) {
	_, _, _ = c.post(ctx, "Sessions/Logout", "", "*/*", c.authorization+`, Token="`+token+`"`, 5*time.Second)
}

func credentialValueString(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case float64:
		if math.IsInf(v, 1) {
			return "Infinity"
		}
		if math.IsInf(v, -1) {
			return "-Infinity"
		}
		b, _ := jsjson.Marshal(v)
		return string(b)
	case bool:
		if v {
			return "true"
		}
		return "false"
	case []any:
		items := make([]string, len(v))
		for i, item := range v {
			if item != nil {
				items[i] = credentialValueString(item)
			}
		}
		return strings.Join(items, ",")
	case nil:
		return "null"
	default:
		return "[object Object]"
	}
}

func credentialTokenEscape(value string) string {
	const hex = "0123456789ABCDEF"
	var out strings.Builder
	for i := range len(value) {
		b := value[i]
		if b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' || strings.ContainsRune("-_.!~*'()", rune(b)) {
			out.WriteByte(b)
		} else {
			out.WriteByte('%')
			out.WriteByte(hex[b>>4])
			out.WriteByte(hex[b&15])
		}
	}
	return out.String()
}

type sourceAccountIdentity struct {
	server, user string
}

func legacySourceAccountIdentity(result, user any) sourceAccountIdentity {
	id := jellyfinMetadataGUID(metadataField(user, "Id"))
	var top, nested string
	var hasTop, hasNested bool
	if record, ok := result.(*jsjson.Object); ok {
		v, exists := record.Get("ServerId")
		top, hasTop = jellyfinMetadataGUID(v), exists
	}
	if record, ok := user.(*jsjson.Object); ok {
		v, exists := record.Get("ServerId")
		nested, hasNested = jellyfinMetadataGUID(v), exists
	}
	if id == "" || hasTop && hasNested && top != nested {
		return sourceAccountIdentity{}
	}
	if top == "" {
		top = nested
	}
	return sourceAccountIdentity{server: top, user: id}
}

func sourceRowExists(q interface {
	QueryRow(string, ...any) store.Row
}, query string, args ...any) (bool, error) {
	var v any
	err := q.QueryRow(query, args...).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func sourceTableExists(q interface {
	QueryRow(string, ...any) store.Row
}, name string) (bool, error) {
	return sourceRowExists(q, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
}

func legacySourceRefusal(s *api.Session, id sourceAccountIdentity) error {
	canonical := id.server != ""
	for _, ref := range []struct{ table, query string }{
		{"external_identities", "SELECT 1 FROM external_identities WHERE source='jellyfin' AND kind='user'"},
		{"jellyfin_migration_activations", "SELECT 1 FROM jellyfin_migration_activations WHERE 1=1"},
	} {
		exists, err := sourceTableExists(s, ref.table)
		if err != nil {
			return err
		}
		if !exists {
			continue
		}
		query := ref.query
		var args []any
		if canonical {
			field := "external_id"
			if ref.table == "jellyfin_migration_activations" {
				field = "source_user_id"
			}
			query += " AND server_id=? AND " + field + "=?"
			args = []any{id.server, id.user}
		}
		found, err := sourceRowExists(s, query+" LIMIT 1", args...)
		if err != nil {
			return err
		}
		if found {
			if canonical {
				return api.Fail(409, sourceAlreadyMoved)
			}
			return api.Fail(409, sourceUnconfirmed)
		}
	}
	return nil
}

func (h jellyfinSourceLogin) firstSignIn(r *api.Request, input credentials, username string) (storedAccount, error) {
	var account storedAccount
	base, err := canonicalServiceBase(h.legacyURL, false)
	if err != nil || base.suffix != "" {
		return account, api.Fail(502, sourceLoginUnavailable+" Try again later.")
	}
	client := sourceCredentialClient{
		client: h.importOptions.client, base: base,
		authorization: `MediaBrowser Client="Lantern migration", Device="Lantern", DeviceId="` + randomHex(16) + `", Version="0.1.0"`,
	}
	status, result, err := client.authenticate(r.Context(), input.username, input.password, "*/*")
	if err != nil {
		if status == 0 {
			return account, api.Fail(502, sourceLoginUnavailable+" Try again later.")
		}
		return account, api.Fail(500, api.MessageInternal)
	}
	switch {
	case status >= 500:
		return account, api.Fail(502, sourceLoginUnavailable)
	case status < 200 || status >= 300:
		return account, api.Fail(401, messageIncorrect)
	case result == nil:
		return account, api.Fail(500, api.MessageInternal)
	}
	user := metadataField(result, "User")
	upstreamID := metadataField(user, "Id")
	disabled := metadataField(metadataField(user, "Policy"), "IsDisabled")
	if !metadataTruthy(upstreamID) || metadataTruthy(disabled) {
		return account, api.Fail(401, "This account cannot sign in.")
	}
	if token := metadataField(result, "AccessToken"); metadataTruthy(token) {
		raw := credentialValueString(token)
		if jsstring.WellFormed(raw) != raw {
			return account, api.Fail(500, api.MessageInternal)
		}
		client.logout(r.Context(), credentialTokenEscape(raw))
	}
	marker := api.Digest(strings.TrimSuffix(h.legacyURL, "/")) + ":" + credentialValueString(upstreamID)
	identity := legacySourceAccountIdentity(result, user)
	checkMarker := func(s *api.Session) error {
		present, err := sourceRowExists(s, "SELECT 1 FROM accounts WHERE external_id=?", jsstring.WellFormed(marker))
		if err == nil && present {
			return api.Fail(409, sourceAlreadyMigrated)
		}
		return err
	}
	if err := r.ReadSession(func(s *api.Session) error {
		if err := checkMarker(s); err != nil {
			return err
		}
		if err := legacySourceRefusal(s, identity); err != nil {
			return err
		}
		taken, err := sourceRowExists(s, "SELECT 1 FROM accounts WHERE username=?", username)
		if err == nil && taken {
			return api.Fail(409, messageUsernameTaken)
		}
		return err
	}); err != nil {
		return account, err
	}
	credential, err := r.HashSecret(input.password)
	if err != nil {
		return account, err
	}
	var name any
	switch v := metadataFirst(metadataField(user, "Name"), input.username).(type) {
	case string:
		name = jsstring.WellFormed(v)
	case float64:
		name = v
	default:
		return account, api.Fail(500, api.MessageInternal)
	}
	accountID, profileID := randomHex(16), randomHex(16)
	err = r.WriteSession(func(s *api.Session) error {
		if err := legacySourceRefusal(s, identity); err != nil {
			return err
		}
		if err := checkMarker(s); err != nil {
			return err
		}
		if _, err := s.Exec("INSERT INTO accounts (id,username,name,password,is_admin,external_id) VALUES (?,?,?,?,0,?)", accountID, username, name, credential, jsstring.WellFormed(marker)); err != nil {
			return err
		}
		if _, err := s.Exec("INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,'amber',1)", profileID, accountID, name); err != nil {
			return err
		}
		if identity.server == "" {
			return nil
		}
		return bindMigrationExternalIdentity(s, h.media, "jellyfin", identity.server, "user", identity.user, profileID)
	})
	if err != nil {
		return account, err
	}
	matched, err := r.VerifySecretInConstantTime(input.password, credential)
	if err != nil {
		return account, err
	}
	if !matched {
		return account, api.Fail(401, messageAccessChanged)
	}
	return storedAccount{id: accountID, password: credential}, nil
}

type sourceActivation struct {
	sourceAccountIdentity
	name, sentinel string
}

func pendingSourceActivation(s *api.Session, account storedAccount) (sourceActivation, error) {
	var pending sourceActivation
	present, err := sourceTableExists(s, "jellyfin_migrations")
	if err != nil || !present {
		return pending, err
	}
	err = s.QueryRow(`SELECT server_id,source_user_id,source_name,sentinel FROM jellyfin_migration_activations
		WHERE account_id=? AND state='pending' AND sentinel=?`, account.id, account.password).
		Scan(&pending.server, &pending.user, &pending.name, &pending.sentinel)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return pending, err
}

func (h jellyfinSourceLogin) claim(r *api.Request, account storedAccount, password string) (storedAccount, bool, error) {
	var pending sourceActivation
	var config jellyfinMetadataConfig
	var configErr error
	err := r.ReadOpen(func(s *api.Session) error {
		var err error
		pending, err = pendingSourceActivation(s, account)
		if err == nil && pending.sentinel != "" {
			config, configErr = h.importOptions.configuration(s, h.media)
		}
		return err
	})
	if err != nil || pending.sentinel == "" {
		return account, false, err
	}
	if password == "" || jsstring.Length(password) > 256 {
		return account, false, api.Fail(401, messageIncorrect)
	}
	if configErr != nil {
		return account, false, api.Fail(502, sourceClaimUnavailable)
	}
	if err := verifyPendingSourceCredential(r.Context(), config, pending, password); err != nil {
		return account, false, err
	}
	credential, err := r.HashSecret(password)
	if err != nil {
		return account, false, err
	}
	err = r.WriteOpen(func(s *api.Session) error {
		valid, err := sourceRowExists(s, `SELECT 1 FROM accounts a JOIN jellyfin_migration_activations v ON v.account_id=a.id
			WHERE a.id=? AND NOT a.disabled AND v.state='pending' AND a.password=v.sentinel
			AND v.sentinel=? AND v.server_id=? AND v.source_user_id=? AND v.source_name=?`,
			account.id, pending.sentinel, pending.server, pending.user, pending.name)
		if err != nil {
			return err
		}
		if !valid {
			return api.Fail(401, messageIncorrect)
		}
		if _, err := s.Exec("UPDATE accounts SET password=? WHERE id=?", credential, account.id); err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE jellyfin_migration_activations SET state='claimed',claimed_at=? WHERE account_id=?", s.Now(), account.id); err != nil {
			return err
		}
		return identityEvent(s, account.id, nil, "migration-activation-claimed", account.id, struct {
			Source string `json:"source"`
		}{"jellyfin"})
	})
	if err != nil {
		return account, false, err
	}
	matched, err := r.VerifySecretInConstantTime(password, credential)
	if err != nil {
		return account, false, err
	}
	if !matched {
		return account, false, api.Fail(401, messageIncorrect)
	}
	account.password = credential
	return account, true, nil
}

func verifyPendingSourceCredential(ctx context.Context, config jellyfinMetadataConfig, pending sourceActivation, password string) error {
	client := sourceCredentialClient{
		client: config.client, base: config.base,
		authorization: `MediaBrowser Client="Lantern", Device="Lantern account claim", DeviceId="` + randomHex(16) + `", Version="1"`,
	}
	status, result, err := client.authenticate(ctx, pending.name, password, "application/json")
	if err != nil {
		return api.Fail(502, sourceClaimUnavailable)
	}
	switch status {
	case 400, 401, 403:
		return api.Fail(401, messageIncorrect)
	}
	if status < 200 || status >= 300 {
		return api.Fail(502, sourceClaimUnavailable)
	}
	if token, _ := metadataField(result, "AccessToken").(string); sourceClaimToken.MatchString(token) {
		client.logout(ctx, token)
	}
	user := metadataField(result, "User")
	userID := jellyfinMetadataGUID(metadataField(user, "Id"))
	server := metadataField(result, "ServerId")
	if server == nil {
		server = metadataField(user, "ServerId")
	}
	serverID := jellyfinMetadataGUID(server)
	disabled, _ := metadataField(metadataField(user, "Policy"), "IsDisabled").(bool)
	if disabled || userID == "" || serverID == "" || userID != pending.user || serverID != pending.server {
		return api.Fail(401, messageIncorrect)
	}
	return nil
}
