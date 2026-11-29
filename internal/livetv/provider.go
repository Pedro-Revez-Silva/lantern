package livetv

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/origin"
)

const (
	MaxManifest = 4_000_000
	maxCatalog  = 8_000_000
)

var (
	resourceURI = regexp.MustCompile(`URI="([^"]+)"`)
	m3uAttr     = regexp.MustCompile(`([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')`)
	Range       = regexp.MustCompile(`^bytes=\d*-\d*$`)
	RawTS       = regexp.MustCompile(`(?i)\.ts(?:\?|$)`)
	mediaType   = regexp.MustCompile(`(?i)^(video/|audio/|text/vtt|application/(octet-stream|mp4|ttml\+xml))`)
)

type Provider struct {
	transport *http.Transport
	allowed   map[origin.Origin]bool
}

type Result struct {
	Address *url.URL
	Status  int
	Length  int64
	Headers http.Header
	Body    io.ReadCloser
}

func NewProvider(allow, playlist, guide string) *Provider {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.ResponseHeaderTimeout = 10 * time.Second
	transport.MaxResponseHeaderBytes = 64 << 10
	transport.MaxIdleConnsPerHost = 8
	p := &Provider{transport: transport, allowed: map[origin.Origin]bool{}}
	for _, raw := range append(strings.Split(allow, ","), playlist, guide) {
		if u, err := address(jsstring.Trim(raw), nil); err == nil {
			host, _ := origin.Canonical(u.Scheme, u.Host)
			p.allowed[host] = true
		}
	}
	return p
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

func (p *Provider) owns(u *url.URL) bool {
	host, err := origin.Canonical(u.Scheme, u.Host)
	return err == nil && p.allowed[host]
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
		if !p.owns(target) {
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
			return Result{Address: target, Status: response.StatusCode, Length: response.ContentLength, Headers: response.Header, Body: response.Body}, nil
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
		if !p.owns(u) {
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

type Catalog struct {
	provider  *Provider
	source    string
	id        func(string) string
	mu        sync.Mutex
	channels  map[string]string
	revision  string
	attempted string
	attemptAt time.Time
	work      chan struct{}
}

func NewCatalog(provider *Provider, source string, id func(string) string) *Catalog {
	return &Catalog{provider: provider, source: source, id: id}
}

func (c *Catalog) Lookup(channel, revision string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.revision != revision {
		return ""
	}
	return c.channels[channel]
}

func (c *Catalog) Refresh(ctx, owner context.Context, expected string) {
	if c.source == "" || expected == "" {
		return
	}
	c.mu.Lock()
	now := time.Now()
	if c.work == nil && (c.revision == expected || c.attempted == expected && now.Sub(c.attemptAt) < time.Minute) {
		c.mu.Unlock()
		return
	}
	work := c.work
	if work == nil {
		work = make(chan struct{})
		c.work, c.attemptAt, c.attempted = work, now, expected
		c.mu.Unlock()
		defer func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			c.work = nil
			close(work)
		}()
		load, cancel := context.WithTimeout(owner, 20*time.Second)
		defer cancel()
		channels, err := c.load(load)
		if err == nil && catalogRevision(channels) == expected {
			c.mu.Lock()
			c.channels, c.revision = channels, expected
			c.mu.Unlock()
		}
		return
	}
	c.mu.Unlock()
	select {
	case <-work:
	case <-ctx.Done():
	}
}

func catalogRevision(channels map[string]string) string {
	pairs := make([][2]string, 0, len(channels))
	for _, key := range slices.Sorted(maps.Keys(channels)) {
		pairs = append(pairs, [2]string{key, channels[key]})
	}
	data, _ := jsjson.Marshal(pairs)
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}

func (c *Catalog) load(ctx context.Context) (map[string]string, error) {
	var body io.ReadCloser
	var base *url.URL
	if filepath.IsAbs(c.source) {
		stream, err := os.Open(c.source)
		if err != nil {
			return nil, err
		}
		body = stream
	} else {
		result, err := c.provider.Fetch(ctx, c.source, "", func() error { return ctx.Err() })
		if err != nil {
			return nil, err
		}
		body, base = result.Body, result.Address
		if result.Status < 200 || result.Status >= 300 {
			defer body.Close()
			return nil, fmt.Errorf("catalog returned status %d", result.Status)
		}
	}
	defer body.Close()
	data, err := ReadBounded(body, maxCatalog)
	if err != nil {
		return nil, err
	}
	if bytes.HasPrefix(data, []byte{0x1f, 0x8b}) {
		uncompressed, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, err
		}
		defer uncompressed.Close()
		data, err = ReadBounded(uncompressed, maxCatalog)
		if err != nil {
			return nil, err
		}
	}
	return c.parse(jsstring.Decode(data), base)
}

func (c *Catalog) parse(text string, base *url.URL) (map[string]string, error) {
	if !strings.HasPrefix(strings.TrimPrefix(jsstring.Trim(text), "\uFEFF"), "#EXTM3U") {
		return nil, api.ErrUnproven
	}
	streams := map[string]string{}
	var pending string
	count := 0
	for _, raw := range splitLines(text) {
		line := jsstring.Trim(raw)
		if strings.HasPrefix(line, "#EXTINF:") {
			var name, alternate, guide string
			header := line
			if comma := metadataComma(line); comma >= 0 {
				header, name = line[:comma], jsstring.Trim(line[comma+1:])
			}
			for _, field := range m3uAttr.FindAllStringSubmatch(header, -1) {
				value := field[2] + field[3]
				switch field[1] {
				case "tvg-name":
					alternate = value
				case "tvg-id":
					guide = value
				}
			}
			if name == "" {
				name = alternate
			}
			if name == "" {
				name = "Channel " + strconv.Itoa(count+1)
			}
			if guide == "" {
				guide = name
			}
			if jsstring.Length(guide) > 512 {
				return nil, api.ErrUnproven
			}
			pending = c.id(guide + ":" + truncateName(name))
		} else if pending != "" && line != "" && !strings.HasPrefix(line, "#") {
			if u, err := address(line, base); err == nil {
				streams[pending] = u.String()
				count++
			}
			pending = ""
			if count > 5000 {
				return nil, api.ErrUnproven
			}
		}
	}
	if count == 0 {
		return nil, api.ErrUnproven
	}
	return streams, nil
}

func truncateName(name string) string {
	width := 0
	for offset, r := range name {
		width++
		if r > 0xffff {
			width++
		}
		if width > 200 {
			if r > 0xffff && width == 201 {
				return name[:offset] + string(utf8.RuneError)
			}
			return name[:offset]
		}
	}
	return name
}

func metadataComma(line string) int {
	var quote byte
	for i := 8; i < len(line); i++ {
		c := line[i]
		if c == '"' || c == '\'' {
			if quote == c {
				quote = 0
			} else if quote == 0 {
				quote = c
			}
		} else if c == ',' && quote == 0 {
			return i
		}
	}
	return -1
}
