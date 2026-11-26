package origin

import (
	"errors"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

type Origin struct {
	Scheme string
	Host   string
}

var ErrInvalidHost = errors.New("not a valid host")

func (o Origin) IsZero() bool {
	return o == Origin{}
}

func (o Origin) String() string {
	if o.IsZero() {
		return ""
	}
	return o.Scheme + "://" + o.Host
}

func (o Origin) Secure() bool {
	return o.Scheme == "https"
}

func Canonical(scheme, host string) (Origin, error) {
	scheme = strings.ToLower(scheme)
	if scheme != "http" && scheme != "https" {
		return Origin{}, errors.New("scheme must be http or https")
	}
	parsed, err := url.Parse(scheme + "://" + host)
	if err != nil || host == "" || !strings.EqualFold(parsed.Host, host) || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return Origin{}, ErrInvalidHost
	}
	name, err := canonicalName(strings.HasPrefix(host, "["), parsed.Hostname())
	if err != nil {
		return Origin{}, err
	}
	port := parsed.Port()
	if port != "" {
		number, err := strconv.Atoi(port)
		if err != nil || number < 1 || number > 65535 {
			return Origin{}, ErrInvalidHost
		}
		port = strconv.Itoa(number)
	}
	if port == defaultPort(scheme) {
		port = ""
	}
	return Origin{Scheme: scheme, Host: joinHost(name, port)}, nil
}

func canonicalName(bracketed bool, name string) (string, error) {
	if bracketed {
		address, err := netip.ParseAddr(name)
		if err != nil || !address.Is6() || address.Zone() != "" {
			return "", ErrInvalidHost
		}
		return "[" + serializeIPv6(address) + "]", nil
	}
	name = strings.ToLower(name)
	if name == "" || !domainCharacters(name) {
		return "", ErrInvalidHost
	}
	if endsInNumber(name) {
		address, err := netip.ParseAddr(name)
		if err != nil || !address.Is4() {
			return "", ErrInvalidHost
		}
		return address.String(), nil
	}
	return name, nil
}

func domainCharacters(name string) bool {
	for i := 0; i < len(name); i++ {
		c := name[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '.' || c == '_') {
			return false
		}
	}
	return true
}

func endsInNumber(name string) bool {
	labels := strings.Split(name, ".")
	last := labels[len(labels)-1]
	if last == "" && len(labels) > 1 {
		last = labels[len(labels)-2]
	}
	if last == "" {
		return false
	}
	if strings.HasPrefix(last, "0x") {
		return true
	}
	for i := 0; i < len(last); i++ {
		if last[i] < '0' || last[i] > '9' {
			return false
		}
	}
	return true
}

func serializeIPv6(address netip.Addr) string {
	raw := address.As16()
	var pieces [8]uint16
	for i := range pieces {
		pieces[i] = uint16(raw[2*i])<<8 | uint16(raw[2*i+1])
	}
	start, length := -1, 0
	for i := 0; i < 8; {
		if pieces[i] != 0 {
			i++
			continue
		}
		j := i
		for j < 8 && pieces[j] == 0 {
			j++
		}
		if j-i > length && j-i >= 2 {
			start, length = i, j-i
		}
		i = j
	}
	var out strings.Builder
	for i := 0; i < 8; i++ {
		if i == start {
			out.WriteString("::")
			i += length - 1
			continue
		}
		if out.Len() > 0 && !strings.HasSuffix(out.String(), ":") {
			out.WriteByte(':')
		}
		out.WriteString(strconv.FormatUint(uint64(pieces[i]), 16))
	}
	return out.String()
}

func defaultPort(scheme string) string {
	if scheme == "https" {
		return "443"
	}
	return "80"
}

func joinHost(name, port string) string {
	if port == "" {
		return name
	}
	if strings.HasPrefix(name, "[") {
		return name + ":" + port
	}
	return net.JoinHostPort(name, port)
}
