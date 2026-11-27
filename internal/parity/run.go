package parity

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"time"
)

const keptBodyBytes = 16 << 20

type Target struct {
	Name   string
	Base   *url.URL
	jars   map[string]http.CookieJar
	client *http.Client
}

func NewTarget(name, base string) (*Target, error) {
	parsed, err := url.Parse(base)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" {
		return nil, fmt.Errorf("%s: %q is not an http(s) base URL without credentials, query or fragment", name, RedactURL(base))
	}
	return &Target{
		Name: name,
		Base: parsed,
		jars: map[string]http.CookieJar{},
		client: &http.Client{
			Transport: &http.Transport{Proxy: nil, DisableCompression: true},
			Timeout:   60 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

type observed struct {
	status   int
	header   http.Header
	framing  string
	length   int64
	digest   string
	body     []byte
	complete bool
	err      error
}

func (t *Target) jar(name string) http.CookieJar {
	if name == "" {
		return nil
	}
	if jar, ok := t.jars[name]; ok {
		return jar
	}
	jar, _ := cookiejar.New(nil)
	t.jars[name] = jar
	return jar
}

func (t *Target) send(ctx context.Context, spec Request) observed {
	target := strings.TrimSuffix(t.Base.String(), "/") + spec.Path
	body, contentType := spec.payload()
	request, err := http.NewRequestWithContext(ctx, spec.Method, target, body)
	if err != nil {
		return observed{err: err}
	}
	if contentType != "" {
		request.Header.Set("Content-Type", contentType)
	}
	for name, value := range spec.Headers {
		if strings.EqualFold(name, "Host") {
			request.Host = value
			continue
		}
		request.Header.Set(name, value)
	}
	client := *t.client
	client.Jar = t.jar(spec.Jar)
	response, err := client.Do(request)
	if err != nil {
		return observed{err: redactedError{err}}
	}
	defer response.Body.Close()
	hash := sha256.New()
	kept := &limitedBuffer{limit: keptBodyBytes}
	length, err := io.Copy(io.MultiWriter(hash, kept), response.Body)
	return observed{
		status:   response.StatusCode,
		header:   response.Header,
		framing:  framingOf(response),
		length:   length,
		digest:   hex.EncodeToString(hash.Sum(nil)),
		body:     kept.data,
		complete: !kept.overflowed,
		err:      err,
	}
}

func framingOf(response *http.Response) string {
	if len(response.TransferEncoding) > 0 {
		return "transfer-encoding " + strings.Join(response.TransferEncoding, ", ")
	}
	if len(response.Header.Values("Content-Length")) > 0 {
		return "content-length"
	}
	return "neither length nor transfer-encoding"
}

type limitedBuffer struct {
	limit      int
	data       []byte
	overflowed bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	room := b.limit - len(b.data)
	if len(p) > room {
		b.overflowed = true
		b.data = append(b.data, p[:max(room, 0)]...)
		return len(p), nil
	}
	b.data = append(b.data, p...)
	return len(p), nil
}

type Result struct {
	Request     Request
	StatusA     int
	StatusB     int
	Differences []string
	Known       []string
}

func Run(ctx context.Context, spec Spec, a, b *Target) []Result {
	results := make([]Result, 0, len(spec.Requests))
	for _, request := range spec.Requests {
		left := a.send(ctx, request)
		right := b.send(ctx, request)
		differences, known := compare(spec, request, left, right, a.Name, b.Name)
		results = append(results, Result{
			Request:     request,
			StatusA:     left.status,
			StatusB:     right.status,
			Differences: differences,
			Known:       known,
		})
	}
	return results
}
