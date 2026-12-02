package livetv

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/httpbody"
	"lantern/internal/jsstring"
	"lantern/internal/origin"
	"lantern/internal/tvsource"
)

const MaxManifest = 4_000_000

var (
	resourceURI = regexp.MustCompile(`URI="([^"]+)"`)
	Range       = regexp.MustCompile(`^bytes=\d*-\d*$`)
	RawTS       = regexp.MustCompile(`(?i)\.ts(?:\?|$)`)
	mediaType   = regexp.MustCompile(`(?i)^(video/|audio/|text/vtt|application/(octet-stream|mp4|ttml\+xml))`)
)

type Provider struct {
	transport *http.Transport
	source    tvsource.Source
}

type Result struct {
	Address *url.URL
	Status  int
	Length  int64
	Headers http.Header
	Body    io.ReadCloser
	Decoded bool
}

func NewProvider(source tvsource.Source) *Provider {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = 10 * time.Second
	transport.MaxResponseHeaderBytes = 64 << 10
	transport.MaxIdleConnsPerHost = 8
	return &Provider{transport: transport, source: source}
}

func (p *Provider) Close() {
	p.transport.CloseIdleConnections()
}

func address(raw string, base *url.URL) (*url.URL, error) {
	raw = jsstring.Trim(raw)
	if strings.ContainsAny(raw, "\\\t\r\n") {
		return nil, api.ErrUnproven
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, api.Fail(400, "The IPTV source contains an invalid address.")
	}
	if base != nil {
		u = base.ResolveReference(u)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, api.Fail(400, "Only HTTP and HTTPS IPTV streams are supported.")
	}
	host, err := origin.Canonical(u.Scheme, u.Host)
	if err != nil || u.Opaque != "" {
		return nil, api.Fail(400, "The IPTV source contains an invalid address.")
	}
	u.Host = host.Host
	if u.Path == "" {
		u.Path = "/"
	}
	return u, nil
}

func Resolve(raw string, base *url.URL) (*url.URL, error) {
	return address(raw, base)
}

func (p *Provider) Fetch(ctx context.Context, raw, byteRange string, check func() error) (Result, error) {
	target, err := address(raw, nil)
	if err != nil {
		return Result{}, err
	}
	if byteRange != "" && !Range.MatchString(byteRange) {
		return Result{}, api.Fail(416, "Invalid byte range.")
	}
	for range 4 {
		if err := check(); err != nil {
			return Result{}, err
		}
		if !p.source.Allowed(target) {
			return Result{}, api.Fail(403, "This stream host is not allowed by the IPTV configuration.")
		}
		wire := *target
		wire.User, wire.Fragment, wire.RawFragment = nil, "", ""
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, wire.String(), nil)
		if err != nil {
			return Result{}, api.Fail(400, "The IPTV source contains an invalid address.")
		}
		if target.User != nil {
			password, _ := target.User.Password()
			request.SetBasicAuth(target.User.Username(), password)
		}
		if byteRange != "" {
			request.Header.Set("Range", byteRange)
		}
		response, err := p.transport.RoundTrip(request)
		if err != nil {
			return Result{}, api.Fail(502, "The channel could not be opened. Check the source or try again.")
		}
		if err := check(); err != nil {
			response.Body.Close()
			return Result{}, err
		}
		switch response.StatusCode {
		case 301, 302, 303, 307, 308:
			response.Body.Close()
			location := response.Header.Get("Location")
			if location == "" {
				return Result{}, api.Fail(502, "The IPTV source returned an invalid redirect.")
			}
			target, err = address(location, target)
			if err != nil {
				return Result{}, err
			}
		default:
			return Result{Address: target, Status: response.StatusCode, Length: response.ContentLength, Headers: response.Header, Body: response.Body, Decoded: response.Uncompressed}, nil
		}
	}
	return Result{}, api.Fail(502, "The IPTV source redirected too many times.")
}

func (r Result) Type() string {
	contentType, _, _ := strings.Cut(r.Headers.Get("Content-Type"), ";")
	if contentType == "" {
		return "application/octet-stream"
	}
	return contentType
}

func (r Result) Manifest() bool {
	return strings.Contains(strings.ToLower(r.Type()), "mpegurl") ||
		strings.HasSuffix(strings.ToLower(r.Address.Path), ".m3u8")
}

func (r Result) Media() bool {
	return mediaType.MatchString(r.Type())
}

func (r Result) Encoded() bool {
	for _, header := range r.Headers.Values("Content-Encoding") {
		for value := range strings.SplitSeq(header, ",") {
			coding := strings.TrimSpace(value)
			if coding != "" && !strings.EqualFold(coding, "identity") {
				return true
			}
		}
	}
	return false
}

func (r Result) ReadBounded(maxBytes int64) ([]byte, error) {
	data, err := httpbody.ReadEncoded(r.Body, r.Headers, maxBytes)
	if errors.Is(err, httpbody.ErrOversize) {
		return nil, api.Fail(400, "The IPTV source exceeds its size limit.")
	}
	return data, err
}

func ReadBounded(reader io.Reader, maxBytes int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(reader, maxBytes+1))
	if len(data) > int(maxBytes) {
		return nil, api.Fail(400, "The IPTV source exceeds its size limit.")
	}
	return data, err
}

func (p *Provider) RewriteManifest(text string, base *url.URL, link func(string) string) (string, error) {
	convert := func(raw string) (string, error) {
		u, err := address(raw, base)
		if err != nil {
			return "", err
		}
		if !p.source.Allowed(u) {
			return "", api.Fail(403, "The playlist references a stream host that is not allowed.")
		}
		return link(u.String()), nil
	}
	lines := splitLines(text)
	for i, raw := range lines {
		line := jsstring.Trim(raw)
		if strings.HasPrefix(line, "#") {
			var refusal error
			lines[i] = resourceURI.ReplaceAllStringFunc(raw, func(attr string) string {
				if refusal != nil {
					return attr
				}
				var value string
				value, refusal = convert(attr[5 : len(attr)-1])
				return `URI="` + value + `"`
			})
			if refusal != nil {
				return "", refusal
			}
		} else if line != "" {
			value, err := convert(line)
			if err != nil {
				return "", err
			}
			lines[i] = value
		}
	}
	return strings.Join(lines, "\n"), nil
}

func splitLines(s string) []string {
	return strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
}
