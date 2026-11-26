package parity

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

var (
	secretQuery   = regexp.MustCompile(`(?i)([?&](?:api_?key|access_token|token|playsessionid|tag|code|state)=)[^&#\s"]*`)
	urlUserinfo   = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)[^/@\s"]*@`)
	secretField   = regexp.MustCompile(`(?i)(token|password|secret|session|cookie|api_?key|credential|^pw$|^code$)`)
	secretHeaders = map[string]bool{
		"Authorization":        true,
		"Proxy-Authorization":  true,
		"Cookie":               true,
		"Set-Cookie":           true,
		"X-Emby-Authorization": true,
		"X-Emby-Token":         true,
		"X-Mediabrowser-Token": true,
	}
	cookieValue = regexp.MustCompile(`(^|;\s*)([^=;\s]+)=([^;]*)`)
)

func fingerprint(value string) string {
	sum := sha256.Sum256([]byte(value))
	return "<redacted " + hex.EncodeToString(sum[:])[:8] + ">"
}

func RedactURL(text string) string {
	text = urlUserinfo.ReplaceAllString(text, "${1}***@")
	return secretQuery.ReplaceAllStringFunc(text, func(match string) string {
		name, value, _ := strings.Cut(match, "=")
		return name + "=" + fingerprint(value)
	})
}

func showHeader(name string, values []string) string {
	if !secretHeaders[http.CanonicalHeaderKey(name)] {
		return fmt.Sprintf("%q", values)
	}
	shown := make([]string, len(values))
	for i, value := range values {
		switch http.CanonicalHeaderKey(name) {
		case "Cookie", "Set-Cookie":
			shown[i] = cookieValue.ReplaceAllStringFunc(value, func(pair string) string {
				parts := cookieValue.FindStringSubmatch(pair)
				if strings.EqualFold(parts[2], "Path") || strings.EqualFold(parts[2], "Max-Age") || strings.EqualFold(parts[2], "SameSite") || strings.EqualFold(parts[2], "Domain") || strings.EqualFold(parts[2], "Expires") {
					return pair
				}
				return parts[1] + parts[2] + "=" + fingerprint(parts[3])
			})
		default:
			scheme, _, _ := strings.Cut(value, " ")
			shown[i] = scheme + " " + fingerprint(value)
		}
	}
	return fmt.Sprintf("%q", shown)
}

func show(path []string, value any) string {
	if len(path) > 0 && secretField.MatchString(path[len(path)-1]) {
		if value == nil {
			return "null"
		}
		encoded, _ := json.Marshal(value)
		return fingerprint(string(encoded))
	}
	return render(value)
}

type redactedError struct {
	err error
}

func (e redactedError) Error() string {
	return RedactURL(e.err.Error())
}

func (e redactedError) Unwrap() error {
	return e.err
}
