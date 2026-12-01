package routes

import (
	"fmt"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/jsurl"
	"lantern/internal/nodepath"
)

type jellyfinBaseURL struct {
	scheme string
	host   string
	path   string
	suffix string
}

func (base jellyfinBaseURL) String() string {
	return base.scheme + "://" + base.host + base.path + base.suffix
}

const (
	jellyfinInvalidAddress = "The Jellyfin import URL is not a valid address."
	jellyfinPlainAddress   = "The Jellyfin import URL must be a plain http(s) address without credentials."
)

var jellyfinURLWhitespace = strings.NewReplacer("\t", "", "\n", "", "\r", "")

func jellyfinMetadataBase(raw string) (*jellyfinBaseURL, error) {
	return canonicalServiceBase(raw, true)
}

func canonicalServiceBase(raw string, trimTrailingSlashes bool) (*jellyfinBaseURL, error) {
	raw = jellyfinURLWhitespace.Replace(strings.TrimFunc(jsstring.WellFormed(raw), func(r rune) bool { return r <= ' ' }))
	scheme, rest, ok := strings.Cut(raw, ":")
	if !ok {
		return nil, api.Fail(503, jellyfinInvalidAddress)
	}
	scheme = strings.ToLower(scheme)
	if scheme != "http" && scheme != "https" {
		if parsed, err := url.Parse(raw); err != nil || parsed.Scheme == "" {
			return nil, api.Fail(503, jellyfinInvalidAddress)
		}
		return nil, api.Fail(503, jellyfinPlainAddress)
	}
	rest, fragment, hasFragment := strings.Cut(rest, "#")
	rest, query, hasQuery := strings.Cut(rest, "?")
	if query != "" || fragment != "" {
		return nil, api.Fail(503, jellyfinPlainAddress)
	}
	pathAndHost := strings.TrimLeft(strings.ReplaceAll(rest, "\\", "/"), "/")
	authority, path, _ := strings.Cut(pathAndHost, "/")
	if index := strings.LastIndexByte(authority, '@'); index >= 0 {
		userinfo := authority[:index]
		if userinfo != "" && userinfo != ":" {
			return nil, api.Fail(503, jellyfinPlainAddress)
		}
		authority = authority[index+1:]
	}
	host, ok := jellyfinCanonicalHost(authority, scheme)
	if !ok {
		return nil, api.Fail(503, jellyfinInvalidAddress)
	}
	path = nodepath.CanonicalPath("/" + jellyfinEscapePath(path))
	if trimTrailingSlashes {
		path = strings.TrimRight(path, "/") + "/"
	} else if !strings.HasSuffix(path, "/") {
		path += "/"
	}
	suffix := ""
	if hasQuery {
		suffix = "?"
	}
	if hasFragment {
		suffix += "#"
	}
	return &jellyfinBaseURL{scheme: scheme, host: host, path: path, suffix: suffix}, nil
}

func jellyfinCanonicalHost(authority, scheme string) (string, bool) {
	var host, port string
	if strings.HasPrefix(authority, "[") {
		literal, after, ok := strings.Cut(authority[1:], "]")
		if !ok || after != "" && !strings.HasPrefix(after, ":") {
			return "", false
		}
		port = strings.TrimPrefix(after, ":")
		address, err := netip.ParseAddr(literal)
		if err != nil || !address.Is6() || address.Zone() != "" {
			return "", false
		}
		encoded := address.String()
		if address.Is4In6() {
			bytes := address.As16()
			encoded = fmt.Sprintf("::ffff:%x:%x", uint16(bytes[12])<<8|uint16(bytes[13]), uint16(bytes[14])<<8|uint16(bytes[15]))
		}
		host = "[" + encoded + "]"
	} else {
		var domain string
		domain, port, _ = strings.Cut(authority, ":")
		var ok bool
		host, ok = jellyfinCanonicalDomain(domain)
		if !ok {
			return "", false
		}
	}
	if port == "" {
		return host, true
	}
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return "", false
	}
	if !(scheme == "http" && number == 80 || scheme == "https" && number == 443) {
		host += ":" + strconv.FormatUint(number, 10)
	}
	return host, true
}

func jellyfinCanonicalDomain(raw string) (string, bool) {
	domain, err := url.PathUnescape(raw)
	if err != nil || !utf8.ValidString(domain) {
		return "", false
	}
	domain, ok := jsurl.DomainToASCII(domain)
	if !ok || domain == "" || strings.ContainsFunc(domain, func(r rune) bool {
		return r <= ' ' || r == 127 || strings.ContainsRune("#%/:<>?@[\\]^|", r)
	}) {
		return "", false
	}
	parts := strings.Split(strings.TrimSuffix(domain, "."), ".")
	last := parts[len(parts)-1]
	if _, number := jellyfinIPv4Part(last); !number &&
		(last == "" || strings.ContainsFunc(last, func(r rune) bool { return r < '0' || r > '9' })) {
		return domain, true
	}
	if len(parts) > 4 {
		return "", false
	}
	var address uint32
	for i, part := range parts {
		number, ok := jellyfinIPv4Part(part)
		if !ok {
			return "", false
		}
		if i == len(parts)-1 {
			if number >= 1<<(8*(4-i)) {
				return "", false
			}
			address |= uint32(number)
		} else {
			if number > 255 {
				return "", false
			}
			address |= uint32(number) << (8 * (3 - i))
		}
	}
	return netip.AddrFrom4([4]byte{byte(address >> 24), byte(address >> 16), byte(address >> 8), byte(address)}).String(), true
}

func jellyfinIPv4Part(part string) (uint64, bool) {
	if part == "" {
		return 0, false
	}
	base := 10
	if strings.HasPrefix(part, "0x") {
		part, base = part[2:], 16
	} else if len(part) >= 2 && part[0] == '0' {
		part, base = part[1:], 8
	}
	var number uint64
	for _, digit := range part {
		var value uint64
		switch {
		case digit >= '0' && digit <= '9':
			value = uint64(digit - '0')
		case digit >= 'a' && digit <= 'f':
			value = uint64(digit-'a') + 10
		default:
			return 0, false
		}
		if value >= uint64(base) {
			return 0, false
		}
		if number <= math.MaxUint32 {
			number = number*uint64(base) + value
		}
	}
	return number, true
}

func jellyfinEscapePath(path string) string {
	const hex = "0123456789ABCDEF"
	var escaped strings.Builder
	for i := range len(path) {
		b := path[i]
		if b <= ' ' || b >= 127 || strings.ContainsRune("\"<>^`{}", rune(b)) {
			escaped.WriteByte('%')
			escaped.WriteByte(hex[b>>4])
			escaped.WriteByte(hex[b&15])
		} else {
			escaped.WriteByte(b)
		}
	}
	return escaped.String()
}

func (base jellyfinBaseURL) resolve(endpoint string) (*url.URL, error) {
	endpoint = strings.TrimPrefix(strings.ReplaceAll(endpoint, "\\", "/"), "/")
	ref, err := url.Parse(endpoint)
	if err != nil || ref.IsAbs() || ref.Host != "" || ref.User != nil {
		return nil, api.Fail(500, jellyfinMetadataUnreachable)
	}
	path := ref.EscapedPath()
	if !strings.HasPrefix(path, "/") {
		path = base.path + path
	}
	path = nodepath.CanonicalPath(path)
	if !strings.HasPrefix(path, base.path) {
		return nil, api.Fail(500, jellyfinMetadataUnreachable)
	}
	target := &url.URL{Scheme: base.scheme, Host: base.host, RawPath: path}
	target.Path, err = url.PathUnescape(path)
	if err != nil || target.EscapedPath() != path {
		target.Opaque = path
		if strings.HasPrefix(path, "//") {
			target.Opaque = "//" + target.Host + path
		}
	}
	return target, nil
}

func configureJellyfinProxyPath(request *http.Request, client *http.Client) error {
	target := request.URL
	transport, ok := client.Transport.(*http.Transport)
	if target.Opaque == "" || strings.HasPrefix(target.Opaque, "//") || target.Scheme != "http" || !ok || transport.Proxy == nil {
		return nil
	}
	proxy, err := transport.Proxy(request)
	if err != nil {
		return err
	}
	if proxy != nil && (proxy.Scheme == "http" || proxy.Scheme == "https") {
		target.Opaque = "//" + target.Host + target.Opaque
	}
	return nil
}
