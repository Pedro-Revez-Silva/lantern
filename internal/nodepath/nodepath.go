package nodepath

import (
	"net/http"
	"net/url"
	"path"
	"strings"
	"unicode/utf8"
)

func Pathname(r *http.Request) string {
	return CanonicalPath(r.URL.EscapedPath())
}

func CanonicalPath(escaped string) string {
	segments := strings.Split(strings.TrimPrefix(escaped, "/"), "/")
	var kept []string
	for i, segment := range segments {
		last := i == len(segments)-1
		switch {
		case doubleDot(segment):
			if len(kept) > 0 {
				kept = kept[:len(kept)-1]
			}
			if last {
				kept = append(kept, "")
			}
		case singleDot(segment):
			if last {
				kept = append(kept, "")
			}
		default:
			kept = append(kept, segment)
		}
	}
	return "/" + strings.Join(kept, "/")
}

func singleDot(segment string) bool {
	return segment == "." || strings.EqualFold(segment, "%2e")
}

func doubleDot(segment string) bool {
	switch strings.ToLower(segment) {
	case "..", ".%2e", "%2e.", "%2e%2e":
		return true
	}
	return false
}

func JellyfinLibraryMounted(pathname string) bool {
	rest, ok := strings.CutPrefix(pathname, "/Library/")
	return ok && rest != "" && rest[0] != '/'
}

func APIPath(pathname string) (string, bool) {
	rest, ok := strings.CutPrefix(pathname, "/api/")
	if !ok {
		return "", false
	}
	return strings.TrimSuffix(rest, "/"), true
}

func InAPI(pathname string) bool {
	first, _, _ := strings.Cut(strings.TrimPrefix(pathname, "/"), "/")
	decoded, err := url.PathUnescape(first)
	return err == nil && strings.EqualFold(decoded, "api")
}

func AppleApp(pathname string) bool {
	var parts [2]string
	count := 0
	for part := range strings.SplitSeq(pathname, "/") {
		if part == "" {
			continue
		}
		parts[count] = part
		count++
		if count == 2 {
			break
		}
	}
	if count < 2 {
		return false
	}
	first, err := url.PathUnescape(parts[0])
	if err != nil || !strings.EqualFold(first, "api") {
		return false
	}
	second, err := url.PathUnescape(parts[1])
	return err == nil && strings.EqualFold(second, "apple-app")
}

func Decodable(pathname string) bool {
	for i := 0; i < len(pathname); i++ {
		if pathname[i] != '%' {
			continue
		}
		first, ok := escapedByte(pathname, i)
		if !ok {
			return false
		}
		width := sequenceWidth(first)
		if width == 0 {
			return false
		}
		octets := []byte{first}
		for k := 1; k < width; k++ {
			next, ok := escapedByte(pathname, i+3*k)
			if !ok || next&0xc0 != 0x80 {
				return false
			}
			octets = append(octets, next)
		}
		if decoded, size := utf8.DecodeRune(octets); decoded == utf8.RuneError && size <= 1 && width > 1 {
			return false
		}
		i += 3*width - 1
	}
	return true
}

func escapedByte(pathname string, at int) (byte, bool) {
	if at+2 >= len(pathname) || pathname[at] != '%' {
		return 0, false
	}
	high, okHigh := hexValue(pathname[at+1])
	low, okLow := hexValue(pathname[at+2])
	return high<<4 | low, okHigh && okLow
}

func hexValue(c byte) (byte, bool) {
	switch {
	case '0' <= c && c <= '9':
		return c - '0', true
	case 'a' <= c && c <= 'f':
		return c - 'a' + 10, true
	case 'A' <= c && c <= 'F':
		return c - 'A' + 10, true
	}
	return 0, false
}

func sequenceWidth(first byte) int {
	switch {
	case first < 0x80:
		return 1
	case first&0xe0 == 0xc0:
		return 2
	case first&0xf0 == 0xe0:
		return 3
	case first&0xf8 == 0xf0:
		return 4
	}
	return 0
}

func Ext(name string) string {
	base := path.Base(name)
	dot := strings.LastIndexByte(base, '.')
	if dot <= 0 || base == ".." {
		return ""
	}
	return base[dot:]
}
