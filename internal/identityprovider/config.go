package identityprovider

import (
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"lantern/internal/jsstring"
	"lantern/internal/nodepath"
	"lantern/internal/origin"
)

const (
	RouteGroup   = "oidc"
	CallbackPath = "/api/auth/oidc/callback"
)

type Config struct {
	Issuer, ClientID, RedirectURI, Origin string
	Name, CreateGroup, GroupsClaim        string
	Scopes                                []string
	SessionMS                             int64
	Secure                                bool

	clientSecret, clientAuth string
	issuerURL                url.URL
}

type Settings struct {
	Config  *Config
	Problem string
}

type Bootstrap struct {
	Name   string `json:"name"`
	Origin string `json:"origin"`
}

func (s Settings) Bootstrap() *Bootstrap {
	if s.Config == nil {
		return nil
	}
	return &Bootstrap{s.Config.Name, s.Config.Origin}
}

var (
	printable    = regexp.MustCompile(`^[\x21-\x7e]+$`)
	providerName = regexp.MustCompile(`^[\x20-\x7e]{1,40}$`)
	groupName    = regexp.MustCompile(`^[\x20-\x7e]{1,200}$`)
	claimName    = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{1,100}$`)
)

type lookupEnv func(string) (string, bool)

func Load(lookup lookupEnv) Settings {
	raw, _ := lookup("LANTERN_OIDC")
	switch raw {
	case "", "off", "false":
		return Settings{}
	case "on", "true":
		config, err := parse(lookup)
		if err != nil {
			return Settings{Problem: err.Error()}
		}
		return Settings{Config: config}
	default:
		return Settings{Problem: "LANTERN_OIDC must be on or off."}
	}
}

func parse(lookup lookupEnv) (*Config, error) {
	setting := func(key string) string {
		value, _ := lookup("LANTERN_OIDC_" + key)
		return jsstring.Trim(value)
	}
	issuer := setting("ISSUER")
	issuerURL, err := settingEndpoint(issuer, "LANTERN_OIDC_ISSUER")
	if err != nil {
		return nil, err
	}
	redirect, err := settingEndpoint(setting("REDIRECT_URI"), "LANTERN_OIDC_REDIRECT_URI")
	if err != nil {
		return nil, err
	}
	if redirect.EscapedPath() != CallbackPath {
		return nil, errors.New("LANTERN_OIDC_REDIRECT_URI must end with " + CallbackPath + ".")
	}
	client := setting("CLIENT_ID")
	if !printable.MatchString(client) || len(client) > 200 {
		return nil, errors.New("LANTERN_OIDC_CLIENT_ID must be set.")
	}
	secret, auth := setting("CLIENT_SECRET"), setting("CLIENT_AUTH")
	if secret != "" && (!printable.MatchString(secret) || len(secret) > 1000) {
		return nil, errors.New("LANTERN_OIDC_CLIENT_SECRET contains unsupported characters.")
	}
	if auth == "" {
		auth = "none"
		if secret != "" {
			auth = "client_secret_basic"
		}
	}
	switch auth {
	case "none":
		if secret != "" {
			return nil, errors.New("LANTERN_OIDC_CLIENT_AUTH=none cannot be combined with a client secret.")
		}
	case "client_secret_basic", "client_secret_post":
		if secret == "" {
			return nil, errors.New("LANTERN_OIDC_CLIENT_AUTH=" + auth + " needs a client secret.")
		}
	default:
		return nil, errors.New("LANTERN_OIDC_CLIENT_AUTH must be client_secret_basic, client_secret_post or none.")
	}
	scopes := strings.FieldsFunc(or(setting("SCOPES"), "openid profile"), func(r rune) bool {
		return jsstring.Trim(string(r)) == ""
	})
	openID := false
	validScopes := len(scopes) <= 12
	for _, scope := range scopes {
		openID = openID || scope == "openid"
		validScopes = validScopes && printable.MatchString(scope) && len(scope) <= 100
	}
	if !openID {
		return nil, errors.New("LANTERN_OIDC_SCOPES must include openid.")
	}
	if !validScopes {
		return nil, errors.New("LANTERN_OIDC_SCOPES contains an unsupported scope.")
	}
	name := or(setting("NAME"), "single sign-on")
	if !providerName.MatchString(name) {
		return nil, errors.New("LANTERN_OIDC_NAME must be 1-40 plain characters.")
	}
	group := setting("CREATE_GROUP")
	if group != "" && !groupName.MatchString(group) {
		return nil, errors.New("LANTERN_OIDC_CREATE_GROUP must be 1-200 plain characters.")
	}
	claim := or(setting("GROUPS_CLAIM"), "groups")
	if !claimName.MatchString(claim) {
		return nil, errors.New("LANTERN_OIDC_GROUPS_CLAIM must be a claim name.")
	}
	rawHours, _ := lookup("LANTERN_OIDC_SESSION_HOURS")
	hours := jsstring.ToNumber(or(rawHours, "720"))
	if hours < 1 || hours > 720 || hours != float64(int(hours)) {
		return nil, errors.New("LANTERN_OIDC_SESSION_HOURS must be a whole number from 1 to 720.")
	}
	if issuerURL.Scheme != redirect.Scheme {
		return nil, errors.New("Use https for both the issuer and the callback, or loopback http for both.")
	}
	return &Config{
		Issuer: issuer, ClientID: client, RedirectURI: redirect.String(),
		Origin: redirect.Scheme + "://" + redirect.Host,
		Name:   name, CreateGroup: group, GroupsClaim: claim, Scopes: scopes,
		SessionMS: int64(hours) * time.Hour.Milliseconds(), Secure: redirect.Scheme == "https",
		clientSecret: secret, clientAuth: auth, issuerURL: *issuerURL,
	}, nil
}

func or(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func settingEndpoint(raw, label string) (*url.URL, error) {
	u, err := canonicalURL(raw)
	if err != nil {
		return nil, errors.New(label + " must be an absolute URL.")
	}
	if credentials(u) {
		return nil, errors.New(label + " must not contain credentials.")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New(label + " must not contain a query or fragment.")
	}
	if !allowedTransport(u, true) {
		return nil, errors.New(label + " must use https (plain http is accepted only for a loopback address).")
	}
	return u, nil
}

func canonicalURL(raw string) (*url.URL, error) {
	raw = strings.TrimFunc(raw, func(r rune) bool { return r <= ' ' })
	raw = strings.NewReplacer("\t", "", "\r", "", "\n", "").Replace(raw)
	if scheme, rest, ok := strings.Cut(raw, ":"); ok && (strings.EqualFold(scheme, "http") || strings.EqualFold(scheme, "https")) {
		at := strings.IndexAny(rest, "?#")
		if at < 0 {
			at = len(rest)
		}
		path := strings.ReplaceAll(rest[:at], "\\", "/")
		raw = scheme + "://" + strings.TrimLeft(path, "/") + rest[at:]
	}
	u, err := url.Parse(raw)
	if err != nil || !u.IsAbs() {
		return nil, errors.New("invalid URL")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	if u.Scheme != "https" && u.Scheme != "http" {
		return u, nil
	}
	host, err := providerHost(u)
	if err != nil {
		return nil, err
	}
	dest, err := origin.Canonical(u.Scheme, host)
	if err != nil {
		return nil, errors.New("invalid host")
	}
	u.Host = dest.Host
	if !credentials(u) {
		u.User = nil
	}
	normalized := nodepath.Pathname(&http.Request{URL: u})
	if normalized == "" {
		normalized = "/"
	}
	u.Path, err = url.PathUnescape(normalized)
	u.RawPath = normalized
	return u, err
}

func providerHost(u *url.URL) (string, error) {
	if strings.HasPrefix(u.Host, "[") {
		return u.Host, nil
	}
	host := strings.ToLower(u.Hostname())
	if origin.EndsInNumber(host) {
		var ok bool
		host, ok = canonicalIPv4(host)
		if !ok {
			return "", errors.New("invalid host")
		}
	}
	if port := u.Port(); port != "" {
		host += ":" + port
	}
	return host, nil
}

func canonicalIPv4(host string) (string, bool) {
	parts := strings.Split(strings.TrimSuffix(host, "."), ".")
	if len(parts) > 4 {
		return "", false
	}
	var address uint64
	for i, part := range parts {
		last := i == len(parts)-1
		base := 10
		switch {
		case strings.HasPrefix(part, "0x"):
			base, part = 16, or(part[2:], "0")
		case len(part) > 1 && part[0] == '0':
			base, part = 8, part[1:]
		}
		number, err := strconv.ParseUint(part, base, 32)
		if err != nil || (!last && number > 255) || (last && number >= 1<<(8*(5-len(parts)))) {
			return "", false
		}
		if last {
			address += number
		} else {
			address += number << (8 * (3 - i))
		}
	}
	var canonical strings.Builder
	for i := 3; i >= 0; i-- {
		if i != 3 {
			canonical.WriteByte('.')
		}
		canonical.WriteString(strconv.FormatUint((address>>(8*i))&255, 10))
	}
	return canonical.String(), true
}

func credentials(u *url.URL) bool {
	if u.User == nil {
		return false
	}
	password, _ := u.User.Password()
	return u.User.Username() != "" || password != ""
}

func allowedTransport(u *url.URL, loopback bool) bool {
	if u.Scheme == "https" {
		return u.Host != ""
	}
	if u.Scheme != "http" || !loopback {
		return false
	}
	switch u.Hostname() {
	case "127.0.0.1", "::1", "localhost":
		return true
	}
	return false
}

func providerEndpoint(raw string, loopback bool) (*url.URL, bool) {
	u, err := canonicalURL(raw)
	return u, err == nil && !credentials(u) && u.Fragment == "" && allowedTransport(u, loopback)
}
