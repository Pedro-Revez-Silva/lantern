package delivery

import (
	"net/netip"
	"strconv"
	"strings"

	"lantern/internal/origin"
)

const (
	pathCharacters  = "-._~!$&'()*+,;=:@"
	queryCharacters = "-._~!$&()*+,;=:@/?"
)

type Destination struct {
	Scheme     string
	Host       string
	Port       string
	Path       string
	Query      string
	Fragment   string
	Fragmented bool
}

func (d Destination) Href() string {
	href := d.Scheme + "://" + d.Host
	if d.Port != "" {
		href += ":" + d.Port
	}
	href += d.Path + d.Query
	if d.Fragmented {
		href += "#" + d.Fragment
	}
	return href
}

func alphanumeric(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

func hexDigit(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

func safeText(text, extra string) bool {
	for i := 0; i < len(text); i++ {
		c := text[i]
		switch {
		case alphanumeric(c) || strings.IndexByte(extra, c) >= 0:
		case c == '%' && i+2 < len(text) && hexDigit(text[i+1]) && hexDigit(text[i+2]):
			i += 2
		default:
			return false
		}
	}
	return true
}

func dotSegment(segment string) bool {
	decoded := strings.NewReplacer("%2e", ".", "%2E", ".").Replace(segment)
	return decoded == "." || decoded == ".."
}

func ParseDestination(raw string) (Destination, bool) {
	var d Destination
	rest, found := "", false
	for _, scheme := range []string{"https", "http"} {
		if rest, found = strings.CutPrefix(raw, scheme+"://"); found {
			d.Scheme = scheme
			break
		}
	}
	if !found {
		return Destination{}, false
	}
	end := strings.IndexAny(rest, "/?#")
	if end < 0 {
		end = len(rest)
	}
	authority, tail := rest[:end], rest[end:]
	host, port, ok := splitAuthority(authority)
	if !ok {
		return Destination{}, false
	}
	if d.Host, ok = canonicalHost(host); !ok {
		return Destination{}, false
	}
	if d.Port, ok = canonicalPort(d.Scheme, port); !ok {
		return Destination{}, false
	}
	if before, fragment, cut := strings.Cut(tail, "#"); cut {
		if !safeText(fragment, queryCharacters) {
			return Destination{}, false
		}
		tail, d.Fragment, d.Fragmented = before, fragment, true
	}
	path, query, queried := strings.Cut(tail, "?")
	if queried {
		if !safeText(query, queryCharacters) {
			return Destination{}, false
		}
		d.Query = "?" + query
	}
	if path == "" {
		path = "/"
	}
	for _, segment := range strings.Split(path[1:], "/") {
		if dotSegment(segment) || !safeText(segment, pathCharacters) {
			return Destination{}, false
		}
	}
	d.Path = path
	return d, true
}

func splitAuthority(authority string) (string, string, bool) {
	if strings.ContainsAny(authority, "@") || authority == "" {
		return "", "", false
	}
	if strings.HasPrefix(authority, "[") {
		close := strings.IndexByte(authority, ']')
		if close < 0 {
			return "", "", false
		}
		host, after := authority[:close+1], authority[close+1:]
		if after == "" {
			return host, "", true
		}
		port, ok := strings.CutPrefix(after, ":")
		return host, port, ok && port != ""
	}
	host, port, hasPort := strings.Cut(authority, ":")
	if hasPort && port == "" {
		return "", "", false
	}
	return host, port, true
}

func canonicalPort(scheme, port string) (string, bool) {
	if port == "" {
		return "", true
	}
	if len(port) > 5 || strings.Trim(port, "0123456789") != "" {
		return "", false
	}
	value, err := strconv.Atoi(port)
	if err != nil || value > 65535 {
		return "", false
	}
	if scheme == "https" && value == 443 || scheme == "http" && value == 80 {
		return "", true
	}
	return strconv.Itoa(value), true
}

func canonicalHost(host string) (string, bool) {
	if inner, bracketed := strings.CutPrefix(host, "["); bracketed {
		inner, closed := strings.CutSuffix(inner, "]")
		if !closed || inner == "" || strings.Trim(inner, "0123456789abcdefABCDEF:") != "" {
			return "", false
		}
		address, err := netip.ParseAddr(inner)
		if err != nil || !address.Is6() {
			return "", false
		}
		return "[" + origin.SerializeIPv6(address) + "]", true
	}
	name := strings.ToLower(host)
	labels := strings.Split(name, ".")
	for _, label := range labels {
		if label == "" || len(label) > 63 || strings.Trim(label, "abcdefghijklmnopqrstuvwxyz0123456789-") != "" {
			return "", false
		}
		if strings.HasPrefix(label, "xn--") && !safePunycode(label[4:]) {
			return "", false
		}
	}
	if origin.EndsInNumber(name) {
		return canonicalIPv4(labels)
	}
	return name, true
}

func canonicalIPv4(parts []string) (string, bool) {
	if len(parts) != 4 {
		return "", false
	}
	for _, part := range parts {
		if part == "" || len(part) > 3 || strings.Trim(part, "0123456789") != "" || len(part) > 1 && part[0] == '0' {
			return "", false
		}
		if value, _ := strconv.Atoi(part); value > 255 {
			return "", false
		}
	}
	return strings.Join(parts, "."), true
}

func safeRune(r rune) bool {
	return r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '-' || r >= 0xDF && r <= 0xFF && r != 0xF7
}

func safePunycode(encoded string) bool {
	decoded, ok := decodePunycode(encoded)
	if !ok || len(decoded) == 0 {
		return false
	}
	ascii := true
	for _, r := range decoded {
		if !safeRune(r) {
			return false
		}
		ascii = ascii && r < 0x80
	}
	if ascii {
		return false
	}
	again, ok := encodePunycode(decoded)
	return ok && again == encoded
}
