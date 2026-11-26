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

var authorizationScheme = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9-]* \S`)

func showHeader(name string, values []string) string {
	if !secretHeaders[http.CanonicalHeaderKey(name)] {
		shown := make([]string, len(values))
		for i, value := range values {
			shown[i] = RedactURL(value)
		}
		return fmt.Sprintf("%q", shown)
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
		case "Authorization", "Proxy-Authorization", "X-Emby-Authorization":
			if authorizationScheme.MatchString(value) {
				scheme, _, _ := strings.Cut(value, " ")
				shown[i] = scheme + " " + fingerprint(value)
			} else {
				shown[i] = fingerprint(value)
			}
		default:
			shown[i] = fingerprint(value)
		}
	}
	return fmt.Sprintf("%q", shown)
}

func show(path []string, value any) string {
	if len(path) > 0 && secretField.MatchString(path[len(path)-1]) {
		return secretValue(value)
	}
	return render(withoutSecrets(value))
}

func secretValue(value any) string {
	if value == nil {
		return "null"
	}
	encoded, _ := json.Marshal(value)
	return fingerprint(string(encoded))
}

func withoutSecrets(value any) any {
	switch node := value.(type) {
	case map[string]any:
		clean := make(map[string]any, len(node))
		for key, child := range node {
			if secretField.MatchString(key) && child != nil {
				clean[key] = secretValue(child)
				continue
			}
			clean[key] = withoutSecrets(child)
		}
		return clean
	case []any:
		clean := make([]any, len(node))
		for i, child := range node {
			clean[i] = withoutSecrets(child)
		}
		return clean
	case string:
		return RedactURL(node)
	}
	return value
}

var secretColumn = regexp.MustCompile(`(?i)(token|secret|hash|digest|password|passwd|credential|salt|nonce|verifier|cookie|api_?key|(^|_)pin($|_)|(^|_)key$)`)

func showColumn(column string, value any) string {
	if secretColumn.MatchString(column) && value != nil {
		return "<redacted>"
	}
	return describe(value)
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
