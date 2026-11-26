package delivery

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"regexp"
	"strings"
	"unicode"

	"lantern/internal/jsstring"
)

const (
	OwnerVariable        = "LANTERN_NOTIFICATION_DELIVERY_OWNER"
	OwnerLanternd        = "lanternd"
	StateOff             = "off"
	StateReady           = "ready"
	StateUnusable        = "unavailable"
	MessageOutsideSubset = "lanternd cannot check this notification destination address exactly as Node does, so it holds alerts instead of sending them. Write the address in plain ASCII, with the ASCII (xn--) form of an international host name, no user name, no percent-encoding in the host and no dot segments in the path."
)

type Env struct {
	Transport      *string
	WebhookEnabled *string
	WebhookURL     *string
	WebhookSecret  *string
	WebhookLabel   *string
	WebhookPublic  *string
	NtfyEnabled    *string
	NtfyURL        *string
	NtfyBaseURL    *string
	NtfyTopic      *string
	NtfyToken      *string
	NtfyLabel      *string
	NtfyPublic     *string
	Owner          string
}

func LoadEnv(lookup func(string) (string, bool)) Env {
	value := func(name string) *string {
		if v, ok := lookup(name); ok {
			return &v
		}
		return nil
	}
	owner, _ := lookup(OwnerVariable)
	return Env{
		Transport: value("LANTERN_NOTIFICATION_TRANSPORT"), WebhookEnabled: value("LANTERN_NOTIFICATION_WEBHOOK_ENABLED"),
		WebhookURL: value("LANTERN_NOTIFICATION_WEBHOOK_URL"), WebhookSecret: value("LANTERN_NOTIFICATION_WEBHOOK_SECRET"),
		WebhookLabel: value("LANTERN_NOTIFICATION_WEBHOOK_LABEL"), WebhookPublic: value("LANTERN_NOTIFICATION_WEBHOOK_PUBLIC_URL"),
		NtfyEnabled: value("LANTERN_NOTIFICATION_NTFY_ENABLED"), NtfyURL: value("LANTERN_NOTIFICATION_NTFY_URL"),
		NtfyBaseURL: value("LANTERN_NOTIFICATION_NTFY_BASE_URL"), NtfyTopic: value("LANTERN_NOTIFICATION_NTFY_TOPIC"),
		NtfyToken: value("LANTERN_NOTIFICATION_NTFY_TOKEN"), NtfyLabel: value("LANTERN_NOTIFICATION_NTFY_LABEL"),
		NtfyPublic: value("LANTERN_NOTIFICATION_NTFY_PUBLIC_URL"), Owner: owner,
	}
}

func (e Env) LanterndOwns() bool {
	return e.Owner == OwnerLanternd
}

type Options struct {
	Defined     bool
	Transport   *string
	Enabled     bool
	URL         *string
	Secret      *string
	Token       *string
	NtfyBaseURL *string
	NtfyTopic   *string
	Label       *string
	PublicURL   *string
	Timing      Timing
}

type Timing struct {
	TimeoutMs, IntervalMs, RetryBaseMs, RetryMaxMs, MaxAttempts, LeaseMs *float64
}

func nonEmpty(value *string) *string {
	if value == nil || *value == "" {
		return nil
	}
	return value
}

func (e Env) Options() Options {
	if e.Transport != nil && *e.Transport == "ntfy" {
		return Options{Defined: true, Transport: e.Transport, Enabled: e.NtfyEnabled != nil && *e.NtfyEnabled == "true",
			URL: nonEmpty(e.NtfyURL), NtfyBaseURL: nonEmpty(e.NtfyBaseURL), NtfyTopic: nonEmpty(e.NtfyTopic), Token: nonEmpty(e.NtfyToken),
			Label: nonEmpty(e.NtfyLabel), PublicURL: nonEmpty(e.NtfyPublic)}
	}
	if e.Transport != nil && *e.Transport != "" && *e.Transport != "webhook" {
		return Options{Defined: true, Transport: e.Transport, Enabled: true}
	}
	if e.WebhookEnabled == nil && nonEmpty(e.WebhookURL) == nil {
		return Options{}
	}
	return Options{Defined: true, Enabled: e.WebhookEnabled != nil && *e.WebhookEnabled == "true", URL: nonEmpty(e.WebhookURL),
		Secret: nonEmpty(e.WebhookSecret), Label: nonEmpty(e.WebhookLabel), PublicURL: nonEmpty(e.WebhookPublic)}
}

type Config struct {
	State       string
	Problem     string
	Outside     bool
	Transport   string
	Topic       string
	URL         string
	Host        string
	Secret      string
	Label       string
	Link        *string
	Fingerprint string
	TimeoutMs   float64
	IntervalMs  float64
	RetryBaseMs float64
	RetryMaxMs  float64
	MaxAttempts float64
	LeaseMs     float64
}

func (c Config) Ready() bool {
	return c.State == StateReady
}

type secured struct {
	destination Destination
	problem     string
	outside     bool
}

func secureURL(value string) secured {
	if len(jsstring.Units(value)) > 2048 {
		return secured{problem: "invalid"}
	}
	d, ok := ParseDestination(value)
	if !ok {
		return secured{outside: true}
	}
	switch {
	case d.Scheme != "https":
		return secured{problem: "scheme"}
	case d.Fragmented || strings.Contains(value, "#"):
		return secured{problem: "fragment"}
	}
	return secured{destination: d}
}

var (
	ntfyTopicName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	ntfyBasePath  = regexp.MustCompile(`^/(?:[A-Za-z0-9._~-]+/?)*$`)
	ntfyTopicPath = regexp.MustCompile(`^/[A-Za-z0-9_-]{1,64}$`)
	ntfyToken     = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)
)

func labelCharacter(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.Is(labelLettersAfterGo, r) || strings.ContainsRune(" .,'()&_-", r)
}

func validLabel(label string) bool {
	count := 0
	for _, r := range label {
		if !labelCharacter(r) {
			return false
		}
		count++
	}
	return count >= 1 && count <= 60
}

func bounded(value *float64, fallback, minimum, maximum float64) float64 {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return fallback
	}
	return math.Min(maximum, math.Max(minimum, math.Floor(*value)))
}

func withSlash(href string) string {
	if strings.HasSuffix(href, "/") {
		return href
	}
	return href + "/"
}

func Resolve(o Options) Config {
	if !o.Defined || !o.Enabled {
		return Config{State: StateOff}
	}
	unavailable := func(problem string) Config { return Config{State: StateUnusable, Problem: problem} }
	transport := "webhook"
	if o.Transport != nil {
		transport = *o.Transport
	}
	outside := Config{State: StateUnusable, Problem: MessageOutsideSubset, Outside: true, Transport: transport}
	if transport != "webhook" && transport != "ntfy" {
		return unavailable("The notification transport must be webhook or ntfy.")
	}
	destination := o.URL
	topic := ""
	if transport == "ntfy" && (o.NtfyBaseURL != nil || o.NtfyTopic != nil) {
		if o.URL != nil || o.NtfyBaseURL == nil || o.NtfyTopic == nil || !ntfyTopicName.MatchString(*o.NtfyTopic) {
			return unavailable("Configure either one ntfy topic URL, or an explicit base URL and topic.")
		}
		base := secureURL(jsstring.Trim(*o.NtfyBaseURL))
		if base.outside || base.problem == "" && base.destination.Query == "?" {
			return outside
		}
		if base.problem != "" || len(base.destination.Query) > 1 || !ntfyBasePath.MatchString(base.destination.Path) {
			return unavailable("The ntfy base address must be an HTTPS URL without credentials, query or fragment.")
		}
		topic = *o.NtfyTopic
		joined := withSlash(base.destination.Href()) + topic
		destination = &joined
	}
	if destination == nil || transport == "webhook" && o.Secret == nil {
		if transport == "ntfy" {
			return unavailable("Set an ntfy topic URL and access token to turn on delivery.")
		}
		return unavailable("Set a webhook URL and a shared secret to turn on delivery.")
	}
	if transport == "ntfy" && (o.Token == nil || !validToken(*o.Token)) {
		return unavailable("Set a valid ntfy access token (16–1024 ASCII token characters).")
	}
	name := "webhook URL"
	if transport == "ntfy" {
		name = "ntfy topic URL"
	}
	target := secureURL(jsstring.Trim(*destination))
	switch {
	case target.outside:
		return outside
	case target.problem == "invalid":
		return unavailable("The " + name + " is not a valid absolute URL.")
	case target.problem == "scheme":
		return unavailable("The " + name + " must use HTTPS.")
	case target.problem == "fragment":
		return unavailable("The " + name + " must not include a fragment.")
	}
	if transport == "ntfy" && topic == "" {
		if len(target.destination.Query) > 1 || !ntfyTopicPath.MatchString(target.destination.Path) {
			return unavailable("Use a single-segment ntfy topic URL, or configure a base URL and topic separately.")
		}
		topic = target.destination.Path[1:]
	}
	var secret string
	if transport == "ntfy" {
		secret = *o.Token
	} else {
		secret = *o.Secret
		if units := len(jsstring.Units(secret)); units < 32 || units > 1024 || jsstring.Trim(secret) == "" {
			return unavailable("The shared secret must be between 32 and 1024 characters.")
		}
	}
	label := "Household alerts"
	if o.Label != nil && jsstring.Trim(*o.Label) != "" {
		label = jsstring.Trim(*o.Label)
	}
	if !validLabel(label) {
		return unavailable("The destination label may only use letters, numbers, spaces and simple punctuation (up to 60 characters).")
	}
	var link *string
	if o.PublicURL != nil {
		base := secureURL(jsstring.Trim(*o.PublicURL))
		if base.outside || base.problem == "" && base.destination.Query == "?" {
			return outside
		}
		if base.problem != "" || len(base.destination.Query) > 1 {
			return unavailable("The public Lantern address must be an HTTPS URL without credentials, query or fragment.")
		}
		joined := withSlash(base.destination.Href()) + "activity"
		link = &joined
	}
	href := target.destination.Href()
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("lantern-notification-" + transport + "-fingerprint-v1\n" + href))
	timeout := bounded(o.Timing.TimeoutMs, 10000, 50, 60000)
	return Config{
		State: StateReady, Transport: transport, Topic: topic, URL: href, Host: target.destination.Host, Secret: secret, Label: label, Link: link,
		Fingerprint: hex.EncodeToString(mac.Sum(nil)), TimeoutMs: timeout,
		IntervalMs:  bounded(o.Timing.IntervalMs, 30000, 10, 3600000),
		RetryBaseMs: bounded(o.Timing.RetryBaseMs, 30000, 1, 3600000),
		RetryMaxMs:  bounded(o.Timing.RetryMaxMs, 3600000, 1, 86400000),
		MaxAttempts: bounded(o.Timing.MaxAttempts, 8, 1, 20),
		LeaseMs:     math.Max(bounded(o.Timing.LeaseMs, 60000, 20, 3600000), timeout+10),
	}
}

func validToken(token string) bool {
	n := len(jsstring.Units(token))
	return n >= 16 && n <= 1024 && ntfyToken.MatchString(token)
}
