package identityprovider

import (
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	jose "github.com/go-jose/go-jose/v4"
	"golang.org/x/oauth2"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const (
	Denied           = "denied"
	Unavailable      = "unavailable"
	Invalid          = "failed"
	maxResponseBytes = 262144
)

type Failure string

func (f Failure) Error() string { return string(f) }

type Attempt struct {
	State, Nonce, Verifier string
	Prompt, Fresh          bool
}

func NewAttempt(prompt, fresh bool) Attempt {
	return Attempt{oauth2.GenerateVerifier(), oauth2.GenerateVerifier(), oauth2.GenerateVerifier(), prompt, fresh}
}

type Identity struct {
	Issuer, Subject, Name, PreferredUsername string
	Groups                                   []string
	AuthTime                                 *float64
}

type Provider struct {
	config   *Config
	client   *http.Client
	mu       sync.Mutex
	metadata *metadata
	jwks     []json.RawMessage
	keysAt   time.Time
}

type metadata struct {
	Authorization              string                    `json:"authorization_endpoint"`
	Token                      string                    `json:"token_endpoint"`
	JWKS                       string                    `json:"jwks_uri"`
	Issuer                     string                    `json:"issuer"`
	Responses                  []string                  `json:"response_types_supported"`
	Challenges                 []string                  `json:"code_challenge_methods_supported"`
	Algorithms                 []jose.SignatureAlgorithm `json:"id_token_signing_alg_values_supported"`
	IssuerRequired             bool                      `json:"authorization_response_iss_parameter_supported"`
	authorization, token, keys *url.URL
	fetchedAt                  time.Time
}

func NewProvider(config *Config, roots *x509.CertPool) *Provider {
	dial := http.DefaultTransport.(*http.Transport).Clone()
	dial.Proxy = nil
	dial.DisableCompression = true
	dial.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
	return &Provider{config: config, client: &http.Client{
		Timeout: 5 * time.Second, Transport: dial,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
}

func (p *Provider) Close() { p.client.CloseIdleConnections() }

func (p *Provider) fetch(ctx context.Context, endpoint *url.URL, form string, basic, jwks bool) ([]byte, error) {
	method := http.MethodGet
	var body io.Reader
	if form != "" {
		method, body = http.MethodPost, strings.NewReader(form)
	}
	request, err := http.NewRequestWithContext(ctx, method, endpoint.String(), body)
	if err != nil {
		return nil, Failure(Invalid)
	}
	request.Header.Set("Accept", "application/json")
	if jwks {
		request.Header.Set("Accept", "application/json, application/jwk-set+json")
	}
	request.Header.Set("Accept-Encoding", "gzip, deflate")
	if form != "" {
		request.Header.Set("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8")
	}
	if basic {
		request.SetBasicAuth(basicEscape(p.config.ClientID), basicEscape(p.config.clientSecret))
	}
	response, err := p.client.Do(request)
	if err != nil {
		return nil, Failure(Unavailable)
	}
	defer response.Body.Close()
	if response.ContentLength > maxResponseBytes {
		return nil, Failure(Unavailable)
	}
	raw, err := boundedBody(response)
	if err != nil {
		return nil, err
	}
	status := response.StatusCode
	if status != 200 && method == http.MethodPost && response.Header.Get("WWW-Authenticate") != "" {
		return nil, Failure(Invalid)
	}
	if status >= 500 {
		return nil, Failure(Unavailable)
	}
	if status != 200 {
		return nil, Failure(Invalid)
	}
	return []byte(jsstring.DecodeStrippingBOM(raw)), nil
}

func boundedBody(response *http.Response) ([]byte, error) {
	var reader io.Reader = response.Body
	encodings := strings.Split(strings.Join(response.Header.Values("Content-Encoding"), ","), ",")
	for i := len(encodings) - 1; i >= 0; i-- {
		var decoder io.ReadCloser
		var err error
		switch strings.ToLower(strings.TrimSpace(encodings[i])) {
		case "", "identity":
			continue
		case "gzip", "x-gzip":
			decoder, err = gzip.NewReader(reader)
		case "deflate":
			decoder, err = zlib.NewReader(reader)
		default:
			return nil, Failure(Unavailable)
		}
		if err != nil {
			return nil, Failure(Unavailable)
		}
		defer decoder.Close()
		reader = decoder
	}
	raw, err := io.ReadAll(io.LimitReader(reader, maxResponseBytes+1))
	if err != nil || len(raw) > maxResponseBytes {
		return nil, Failure(Unavailable)
	}
	return raw, nil
}

var basicReplacer = strings.NewReplacer("-", "%2D", "_", "%5F", ".", "%2E", "~", "%7E")

func basicEscape(value string) string { return basicReplacer.Replace(url.QueryEscape(value)) }

func (p *Provider) discover(ctx context.Context) (*metadata, error) {
	p.mu.Lock()
	cached := p.metadata
	p.mu.Unlock()
	if cached != nil && time.Since(cached.fetchedAt) < time.Hour {
		return cached, nil
	}
	expected := p.config.issuerURL
	discovery := expected
	discovery.RawPath = strings.Replace(expected.EscapedPath()+"/.well-known/openid-configuration", "//", "/", 1)
	discovery.Path, _ = url.PathUnescape(discovery.RawPath)
	raw, err := p.fetch(ctx, &discovery, "", false, false)
	if err != nil {
		return nil, err
	}
	var info metadata
	if err := json.Unmarshal(raw, &info); err != nil || info.Issuer != p.config.Issuer {
		return nil, Failure(Invalid)
	}
	loopback := !p.config.Secure
	authorization, authOK := providerEndpoint(info.Authorization, loopback)
	token, tokenOK := providerEndpoint(info.Token, loopback)
	keys, keysOK := providerEndpoint(info.JWKS, loopback)
	if !authOK || !tokenOK || !keysOK ||
		info.Responses != nil && !slices.Contains(info.Responses, "code") ||
		info.Challenges != nil && !slices.Contains(info.Challenges, "S256") {
		return nil, Failure(Invalid)
	}
	info.authorization, info.token, info.keys, info.fetchedAt = authorization, token, keys, time.Now()
	p.mu.Lock()
	p.metadata = &info
	p.mu.Unlock()
	return &info, nil
}

func (p *Provider) forget(info *metadata) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.metadata == info {
		p.metadata, p.jwks, p.keysAt = nil, nil, time.Time{}
	}
}

var formReplacer = strings.NewReplacer("%2A", "*", "~", "%7E")

func formEscape(value string) string { return formReplacer.Replace(url.QueryEscape(value)) }

func encodeForm(params [][2]string) string {
	var encoded strings.Builder
	for i, pair := range params {
		if i > 0 {
			encoded.WriteByte('&')
		}
		encoded.WriteString(formEscape(pair[0]))
		encoded.WriteByte('=')
		encoded.WriteString(formEscape(pair[1]))
	}
	return encoded.String()
}

func setForm(values [][2]string, key, value string) [][2]string {
	found := false
	set := values[:0]
	for _, pair := range values {
		if pair[0] != key {
			set = append(set, pair)
		} else if !found {
			set = append(set, [2]string{key, value})
			found = true
		}
	}
	if !found {
		set = append(set, [2]string{key, value})
	}
	return set
}

func (p *Provider) AuthorizationURL(ctx context.Context, attempt Attempt) (string, error) {
	info, err := p.discover(ctx)
	if err != nil {
		return "", err
	}
	target := *info.authorization
	var fields [][2]string
	for _, raw := range strings.Split(target.RawQuery, "&") {
		if raw == "" {
			continue
		}
		name, value, _ := strings.Cut(raw, "=")
		name, _ = url.QueryUnescape(name)
		value, _ = url.QueryUnescape(value)
		fields = append(fields, [2]string{name, value})
	}
	for _, pair := range [][2]string{
		{"client_id", p.config.ClientID}, {"redirect_uri", p.config.RedirectURI},
		{"response_type", "code"}, {"scope", strings.Join(p.config.Scopes, " ")},
		{"state", attempt.State}, {"nonce", attempt.Nonce},
		{"code_challenge", oauth2.S256ChallengeFromVerifier(attempt.Verifier)}, {"code_challenge_method", "S256"},
	} {
		fields = setForm(fields, pair[0], pair[1])
	}
	if attempt.Prompt {
		fields = setForm(fields, "prompt", "login")
	}
	if attempt.Fresh {
		fields = setForm(fields, "max_age", "0")
	}
	target.RawQuery = encodeForm(fields)
	return target.String(), nil
}

func queryCode(query [][2]string, info *metadata, state string) (string, error) {
	fields := map[string][]string{}
	for _, pair := range query {
		fields[pair[0]] = append(fields[pair[0]], pair[1])
	}
	value := func(name string) string {
		if values := fields[name]; len(values) == 1 {
			return values[0]
		}
		return ""
	}
	for _, key := range []string{"response", "iss", "state", "error"} {
		if len(fields[key]) > 1 {
			return "", Failure(Invalid)
		}
	}
	issuer := value("iss")
	if value("response") != "" || value("state") != state || issuer == "" && info.IssuerRequired || issuer != "" && issuer != info.Issuer {
		return "", Failure(Invalid)
	}
	switch value("error") {
	case "access_denied", "login_required", "consent_required", "interaction_required":
		return "", Failure(Denied)
	case "":
	default:
		return "", Failure(Invalid)
	}
	code := value("code")
	if len(fields["id_token"]) != 0 || len(fields["token"]) != 0 || code == "" {
		return "", Failure(Invalid)
	}
	return code, nil
}

func (p *Provider) Complete(ctx context.Context, attempt Attempt, query [][2]string, now func() time.Time) (identity Identity, err error) {
	info, err := p.discover(ctx)
	if err != nil {
		return identity, err
	}
	defer func() {
		if errors.Is(err, Failure(Invalid)) {
			p.forget(info)
		}
	}()
	code, err := queryCode(query, info, attempt.State)
	if err != nil {
		return identity, err
	}
	form := [][2]string{{"redirect_uri", p.config.RedirectURI}, {"code", code},
		{"code_verifier", attempt.Verifier}, {"grant_type", "authorization_code"}}
	auth := p.config.clientAuth
	if auth != "client_secret_basic" {
		form = append(form, [2]string{"client_id", p.config.ClientID})
	}
	if auth == "client_secret_post" {
		form = append(form, [2]string{"client_secret", p.config.clientSecret})
	}
	raw, err := p.fetch(ctx, info.token, encodeForm(form), auth == "client_secret_basic", false)
	if err != nil {
		return identity, err
	}
	token, err := tokenResponse(raw)
	if err != nil {
		return identity, err
	}
	return p.verify(ctx, info, token, attempt, now())
}

func jsonObject(raw []byte) (*jsjson.Object, error) {
	decoded, err := jsjson.Parse(string(raw))
	object, ok := decoded.(*jsjson.Object)
	if err != nil || !ok {
		return nil, Failure(Invalid)
	}
	return object, nil
}

func textField(object *jsjson.Object, key string) string {
	value, _ := object.Get(key)
	text, _ := value.(string)
	return text
}

var parseFloatPrefix = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?`)

func tokenResponse(raw []byte) (string, error) {
	object, err := jsonObject(raw)
	if err != nil {
		return "", err
	}
	kind := strings.ToLower(textField(object, "token_type"))
	token := textField(object, "id_token")
	if token == "" || textField(object, "access_token") == "" || (kind != "bearer" && kind != "dpop") {
		return "", Failure(Invalid)
	}
	if value, present := object.Get("expires_in"); present {
		seconds, ok := value.(float64)
		if !ok {
			text, _ := value.(string)
			seconds, err = strconv.ParseFloat(parseFloatPrefix.FindString(jsstring.Trim(text)), 64)
		}
		if err != nil || math.IsInf(seconds, 0) || seconds < 0 {
			return "", Failure(Invalid)
		}
	}
	if _, present := object.Get("refresh_token"); present && textField(object, "refresh_token") == "" {
		return "", Failure(Invalid)
	}
	if scope, present := object.Get("scope"); present {
		if _, ok := scope.(string); !ok {
			return "", Failure(Invalid)
		}
	}
	return token, nil
}

var supportedAlgorithms = []jose.SignatureAlgorithm{
	jose.RS256, jose.RS384, jose.RS512, jose.PS256, jose.PS384, jose.PS512,
	jose.ES256, jose.ES384, jose.ES512, jose.EdDSA,
}

func (p *Provider) verify(ctx context.Context, info *metadata, token string, attempt Attempt, now time.Time) (Identity, error) {
	algorithms := info.Algorithms
	if algorithms == nil {
		algorithms = []jose.SignatureAlgorithm{jose.RS256}
	}
	jws, err := jose.ParseSignedCompact(token, supportedAlgorithms)
	if err != nil || len(jws.Signatures) != 1 {
		return Identity{}, Failure(Invalid)
	}
	header := jws.Signatures[0].Protected
	headerSegment, _, _ := strings.Cut(token, ".")
	rawHeader, err := base64.RawURLEncoding.DecodeString(headerSegment)
	if err != nil {
		return Identity{}, Failure(Invalid)
	}
	headerFields, err := jsonObject(rawHeader)
	if err != nil {
		return Identity{}, err
	}
	_, crit := headerFields.Get("crit")
	rawKeyID, keyIDPresent := headerFields.Get("kid")
	keyID, isText := rawKeyID.(string)
	if crit || keyIDPresent && !isText || !slices.Contains(algorithms, jose.SignatureAlgorithm(header.Algorithm)) {
		return Identity{}, Failure(Invalid)
	}
	var selectedID *string
	if keyIDPresent {
		selectedID = &keyID
	}
	identity, err := p.claims(jws.UnsafePayloadWithoutVerification(), attempt, now)
	if err != nil {
		return Identity{}, err
	}
	key, err := p.signingKey(ctx, info, header.Algorithm, selectedID)
	if err != nil {
		return Identity{}, err
	}
	if _, err := jws.Verify(key); err != nil {
		return Identity{}, Failure(Invalid)
	}
	return identity, nil
}

func (p *Provider) claims(raw []byte, attempt Attempt, now time.Time) (Identity, error) {
	claims, err := jsonObject(raw)
	if err != nil {
		return Identity{}, err
	}
	exp, hasExp := numeric(claims, "exp")
	_, hasIssued := numeric(claims, "iat")
	nbf, hasNBF := numeric(claims, "nbf")
	signedAt, hasAuth := numeric(claims, "auth_time")
	second := float64(now.Unix())
	_, nbfPresent := claims.Get("nbf")
	_, authPresent := claims.Get("auth_time")
	subject := limitedClaim(claims, "sub", 255)
	if !hasExp || !hasIssued || exp <= second-30 ||
		nbfPresent && (!hasNBF || nbf > second+30) ||
		authPresent && (!hasAuth || signedAt < 0 || math.IsInf(signedAt, 0)) ||
		attempt.Fresh && (!hasAuth || signedAt < second-30) ||
		textField(claims, "iss") != p.config.Issuer ||
		textField(claims, "nonce") != attempt.Nonce ||
		subject == "" || !audience(claims, p.config.ClientID) {
		return Identity{}, Failure(Invalid)
	}
	identity := Identity{
		Issuer: p.config.Issuer, Subject: subject,
		Name: limitedClaim(claims, "name", 60), PreferredUsername: limitedClaim(claims, "preferred_username", 100),
	}
	if hasAuth {
		identity.AuthTime = &signedAt
	}
	if value, _ := claims.Get(p.config.GroupsClaim); value != nil {
		if groups, ok := value.([]any); ok {
			for _, group := range groups {
				if name, ok := group.(string); ok {
					identity.Groups = append(identity.Groups, name)
					if len(identity.Groups) == 200 {
						break
					}
				}
			}
		}
	}
	return identity, nil
}

func audience(claims *jsjson.Object, client string) bool {
	value, _ := claims.Get("aud")
	switch aud := value.(type) {
	case string:
		return aud == client
	case []any:
		return slices.Contains(aud, any(client)) && (len(aud) == 1 || textField(claims, "azp") == client)
	}
	return false
}

func numeric(object *jsjson.Object, key string) (float64, bool) {
	value, _ := object.Get(key)
	number, ok := value.(float64)
	return number, ok
}

func limitedClaim(claims *jsjson.Object, key string, max int) string {
	value := textField(claims, key)
	if len(jsstring.Units(value)) > max {
		return ""
	}
	return value
}

type keyInfo struct {
	Type       string   `json:"kty"`
	ID         *string  `json:"kid"`
	Algorithm  *string  `json:"alg"`
	Use        *string  `json:"use"`
	Curve      string   `json:"crv"`
	Operations []string `json:"key_ops"`
}

func matchesSigningKey(algorithm string, keyID *string, key keyInfo) bool {
	if keyID != nil && (key.ID == nil || *key.ID != *keyID) ||
		key.Algorithm != nil && *key.Algorithm != algorithm ||
		key.Use != nil && *key.Use != "sig" ||
		key.Operations != nil && !slices.Contains(key.Operations, "verify") {
		return false
	}
	switch algorithm {
	case "RS256", "RS384", "RS512", "PS256", "PS384", "PS512":
		return key.Type == "RSA"
	case "ES256":
		return key.Type == "EC" && key.Curve == "P-256"
	case "ES384":
		return key.Type == "EC" && key.Curve == "P-384"
	case "ES512":
		return key.Type == "EC" && key.Curve == "P-521"
	case "EdDSA":
		return key.Type == "OKP" && key.Curve == "Ed25519"
	}
	return false
}

func (p *Provider) signingKey(ctx context.Context, info *metadata, algorithm string, keyID *string) (*jose.JSONWebKey, error) {
	keys, age, err := p.keys(ctx, info, false)
	if err != nil {
		return nil, err
	}
	candidates := matchingKeys(keys, algorithm, keyID)
	if len(candidates) == 0 && age >= time.Minute {
		keys, _, err = p.keys(ctx, info, true)
		if err != nil {
			return nil, err
		}
		candidates = matchingKeys(keys, algorithm, keyID)
	}
	if len(candidates) != 1 {
		return nil, Failure(Invalid)
	}
	var key jose.JSONWebKey
	if err := json.Unmarshal(candidates[0], &key); err != nil || !key.IsPublic() {
		return nil, Failure(Invalid)
	}
	if rsaKey, ok := key.Key.(*rsa.PublicKey); ok && rsaKey.N.BitLen() < 2048 {
		return nil, Failure(Invalid)
	}
	return &key, nil
}

func matchingKeys(keys []json.RawMessage, algorithm string, keyID *string) []json.RawMessage {
	var matches []json.RawMessage
	for _, raw := range keys {
		var key keyInfo
		if json.Unmarshal(raw, &key) == nil && matchesSigningKey(algorithm, keyID, key) {
			matches = append(matches, raw)
		}
	}
	return matches
}

func (p *Provider) keys(ctx context.Context, info *metadata, refresh bool) ([]json.RawMessage, time.Duration, error) {
	p.mu.Lock()
	keys, age := p.jwks, time.Since(p.keysAt)
	p.mu.Unlock()
	if keys != nil && age < 5*time.Minute && (!refresh || age < time.Minute) {
		return keys, age, nil
	}
	data, err := p.fetch(ctx, info.keys, "", false, true)
	if err != nil {
		return nil, 0, err
	}
	var decoded struct {
		Keys []json.RawMessage `json:"keys"`
	}
	if err := json.Unmarshal(data, &decoded); err != nil || decoded.Keys == nil {
		return nil, 0, Failure(Invalid)
	}
	p.mu.Lock()
	if p.metadata == info {
		p.jwks, p.keysAt = decoded.Keys, time.Now()
	}
	p.mu.Unlock()
	return decoded.Keys, 0, nil
}
