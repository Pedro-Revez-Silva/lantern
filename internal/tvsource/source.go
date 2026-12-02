package tvsource

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"lantern/internal/httpbody"
	"lantern/internal/jsstring"
)

const (
	PlaylistBytes = 8_000_000
	GuideBytes    = 40_000_000
)

type Source struct {
	origins map[string]bool
	client  *http.Client
}

func NewSource(addresses ...string) Source {
	s := Source{origins: make(map[string]bool), client: &http.Client{
		Transport: &http.Transport{
			DialContext:       (&net.Dialer{Timeout: 10 * time.Second}).DialContext,
			DisableKeepAlives: true,
			ForceAttemptHTTP2: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	for _, address := range addresses {
		if strings.HasPrefix(address, "http://") || strings.HasPrefix(address, "https://") {
			if target, err := httpURL(address, nil); err == nil {
				s.origins[origin(target)] = true
			}
		}
	}
	return s
}

func httpURL(address string, base *url.URL) (*url.URL, error) {
	address = strings.TrimFunc(address, func(r rune) bool { return r <= ' ' })
	address = strings.NewReplacer("\r", "", "\n", "", "\t", "").Replace(address)
	path, suffix, _ := strings.Cut(address, "?")
	path = strings.ReplaceAll(path, "\\", "/")
	if strings.Contains(address, "?") {
		address = path + "?" + suffix
	} else {
		address = path
	}
	target, err := url.Parse(address)
	if err != nil {
		return nil, errors.New("invalid IPTV source address")
	}
	if base != nil {
		target = base.ResolveReference(target)
	}
	if (target.Scheme != "http" && target.Scheme != "https") || target.Hostname() == "" || target.Opaque != "" {
		return nil, errors.New("invalid IPTV source address")
	}
	host := strings.ToLower(target.Hostname())
	if strings.Contains(host, ":") {
		parsed := net.ParseIP(host)
		if parsed == nil {
			return nil, errors.New("invalid IPTV source address")
		}
		host = "[" + host + "]"
	}
	port := target.Port()
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return nil, errors.New("invalid IPTV source address")
		}
		if target.Scheme == "http" && n == 80 || target.Scheme == "https" && n == 443 {
			port = ""
		} else {
			port = strconv.FormatUint(n, 10)
		}
	}
	target.Host = host
	if port != "" {
		target.Host += ":" + port
	}
	if target.Path == "" {
		target.Path = "/"
	}
	return target, nil
}

func origin(target *url.URL) string {
	return target.Scheme + "://" + target.Host
}

func (s Source) Allowed(target *url.URL) bool {
	return s.origins[origin(target)]
}

func (s Source) Read(ctx context.Context, address string, limit int) (string, *url.URL, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if filepath.IsAbs(address) {
		f, err := os.Open(address)
		if err != nil {
			return "", nil, err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() || info.Size() > int64(limit) {
			return "", nil, errors.New("invalid IPTV source file")
		}
		text, err := readDocument(f, limit)
		return text, nil, err
	}
	current, err := httpURL(address, nil)
	if err != nil {
		return "", nil, err
	}
	for range 4 {
		if !s.Allowed(current) {
			return "", nil, errors.New("IPTV source origin is not allowed")
		}
		target := *current
		target.User = nil
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
		if err != nil {
			return "", nil, err
		}
		if current.User != nil {
			password, _ := current.User.Password()
			if current.User.Username() != "" || password != "" {
				req.SetBasicAuth(current.User.Username(), password)
			}
		}
		req.Header.Set("Accept-Encoding", httpbody.AcceptEncoding)
		response, err := s.client.Do(req)
		if err != nil {
			return "", nil, err
		}
		switch response.StatusCode {
		case 301, 302, 303, 307, 308:
			response.Body.Close()
			location := response.Header.Get("Location")
			if location == "" {
				return "", nil, errors.New("missing IPTV redirect location")
			}
			current, err = httpURL(location, current)
			if err != nil {
				return "", nil, err
			}
			continue
		}
		defer response.Body.Close()
		if response.StatusCode < 200 || response.StatusCode >= 300 || response.ContentLength > int64(limit) {
			return "", nil, errors.New("IPTV source could not be read")
		}
		data, err := httpbody.Read(response, int64(limit))
		if errors.Is(err, httpbody.ErrOversize) {
			return "", nil, errors.New("IPTV source exceeds its size limit")
		}
		if err != nil {
			return "", nil, errors.New("IPTV source could not be read")
		}
		text, err := decodeDocument(data, limit)
		return text, current, err
	}
	return "", nil, errors.New("too many IPTV redirects")
}

func readDocument(reader io.Reader, limit int) (string, error) {
	data, err := boundedRead(reader, limit)
	if err != nil {
		return "", err
	}
	return decodeDocument(data, limit)
}

func decodeDocument(data []byte, limit int) (string, error) {
	if len(data) >= 2 && data[0] == 0x1f && data[1] == 0x8b {
		compressed, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return "", err
		}
		defer compressed.Close()
		data, err = boundedRead(compressed, limit)
		if err != nil {
			return "", err
		}
	}
	return jsstring.Decode(data), nil
}

func boundedRead(reader io.Reader, limit int) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(reader, int64(limit)+1))
	if len(data) > limit {
		return nil, errors.New("IPTV source exceeds its size limit")
	}
	return data, err
}

type Channel struct {
	GuideID    string
	Name       string
	Group      string
	Number     int
	URL        *url.URL
	Attributes map[string]string
}

var playlistAttribute = regexp.MustCompile(`([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')`)

func ParsePlaylist(text string, base *url.URL) ([]Channel, error) {
	if jsstring.Length(text) > PlaylistBytes || !strings.HasPrefix(jsstring.TrimStart(text), "#EXTM3U") {
		return nil, errors.New("expected a bounded extended M3U playlist")
	}
	var channels []Channel
	var pending *Channel
	for raw := range strings.SplitSeq(text, "\n") {
		line := jsstring.Trim(raw)
		switch {
		case strings.HasPrefix(line, "#EXTINF:"):
			channel, err := playlistChannel(line[8:], len(channels)+1)
			if err != nil {
				return nil, err
			}
			pending = &channel
		case pending != nil && strings.HasPrefix(line, "#EXTGRP:"):
			pending.Group = clipped(jsstring.Trim(line[8:]), 100)
		case pending != nil && line != "" && !strings.HasPrefix(line, "#"):
			if target, err := httpURL(line, base); err == nil {
				pending.URL = target
				channels = append(channels, *pending)
			}
			pending = nil
			if len(channels) > 5000 {
				return nil, errors.New("IPTV playlist exceeds the channel limit")
			}
		}
	}
	if len(channels) == 0 {
		return nil, errors.New("no supported channels in IPTV playlist")
	}
	return channels, nil
}

func playlistChannel(line string, number int) (Channel, error) {
	var quote byte
	at := len(line)
	for i := range len(line) {
		c := line[i]
		if c == ',' && quote == 0 {
			at = i
			break
		}
		if c == quote {
			quote = 0
		} else if quote == 0 && (c == '"' || c == '\'') {
			quote = c
		}
	}
	attributes := make(map[string]string)
	for _, match := range playlistAttribute.FindAllStringSubmatch(line[:at], -1) {
		attributes[match[1]] = match[2] + match[3]
	}
	var name string
	if at < len(line) {
		name = jsstring.Trim(line[at+1:])
	}
	if name == "" {
		name = attributes["tvg-name"]
	}
	if name == "" {
		name = "Channel " + strconv.Itoa(number)
	}
	id, group := attributes["tvg-id"], attributes["group-title"]
	if id == "" {
		id = name
	}
	if jsstring.Length(id) > 512 {
		return Channel{}, errors.New("IPTV channel identifier exceeds its size limit")
	}
	if group == "" {
		group = "Other"
	}
	return Channel{GuideID: id, Name: clipped(name, 200), Group: clipped(group, 100), Number: number, Attributes: attributes}, nil
}

func clipped(text string, limit int) string {
	if jsstring.Length(text) <= limit {
		return text
	}
	return jsstring.FromUnits(jsstring.Units(text)[:limit])
}
