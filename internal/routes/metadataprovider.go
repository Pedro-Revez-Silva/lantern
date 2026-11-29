package routes

import (
	"bufio"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const (
	tmdbRoot          = "https://api.themoviedb.org/3/"
	tmdbCacheEntries  = 150
	tmdbCacheLifetime = 5 * time.Minute
	tmdbTimeout       = 12 * time.Second
	tmdbResponseBytes = 3000000
	tmdbNotConfigured = "Movie and series discovery is not configured."
	tmdbUnreachable   = "The metadata provider could not be reached. Try again later."
	tmdbBusy          = "The metadata provider is busy. Try again shortly."
)

type tmdbResponse struct {
	expires time.Time
	ready   chan struct{}
	object  *jsjson.Object
	err     error
}

type tmdbClient struct {
	client   *http.Client
	token    string
	language string
	country  string
	now      func() time.Time
	mu       sync.Mutex
	cache    map[string]*tmdbResponse
	order    []string
}

func newTMDBClient(client *http.Client, token, language, country string) *tmdbClient {
	if language == "" {
		language = "en"
	}
	if country == "" {
		country = "PT"
	}
	return &tmdbClient{
		client: client, token: token, language: language, country: country,
		cache: make(map[string]*tmdbResponse), now: time.Now,
	}
}

func (t *tmdbClient) remove(key string) {
	delete(t.cache, key)
	if i := slices.Index(t.order, key); i >= 0 {
		t.order = slices.Delete(t.order, i, i+1)
	}
}

type metadataParameter struct {
	name  string
	value string
}

func metadataQuery(parameters []metadataParameter) string {
	escape := func(v string) string {
		return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(url.QueryEscape(jsstring.WellFormed(v)))
	}
	var query strings.Builder
	for i, parameter := range parameters {
		if i > 0 {
			query.WriteByte('&')
		}
		query.WriteString(escape(parameter.name))
		query.WriteByte('=')
		query.WriteString(escape(parameter.value))
	}
	return query.String()
}

func (t *tmdbClient) get(ctx context.Context, path string, query ...metadataParameter) (*jsjson.Object, error) {
	if t.token == "" {
		return nil, api.Fail(503, tmdbNotConfigured)
	}
	params := append([]metadataParameter{{"language", t.language}}, query...)
	key := path + "?" + metadataQuery(params)
	t.mu.Lock()
	if cached := t.cache[key]; cached != nil && cached.expires.After(t.now()) {
		t.mu.Unlock()
		<-cached.ready
		return cached.object, cached.err
	}
	if len(t.cache) >= tmdbCacheEntries {
		t.remove(t.order[0])
	}
	if t.cache[key] == nil {
		t.order = append(t.order, key)
	}
	pending := &tmdbResponse{expires: t.now().Add(tmdbCacheLifetime), ready: make(chan struct{})}
	t.cache[key] = pending
	t.mu.Unlock()

	pending.object, pending.err = t.fetch(ctx, key)
	t.mu.Lock()
	if pending.err != nil && t.cache[key] == pending {
		t.remove(key)
	}
	close(pending.ready)
	t.mu.Unlock()
	return pending.object, pending.err
}

func (t *tmdbClient) fetch(ctx context.Context, key string) (*jsjson.Object, error) {
	ctx, cancel := context.WithTimeout(ctx, tmdbTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, tmdbRoot+key, nil)
	if err != nil {
		return nil, api.Fail(502, tmdbUnreachable)
	}
	metadataHeaders(request, "Bearer "+t.token, "application/json")
	response, err := t.client.Do(request)
	if err != nil {
		return nil, api.Fail(502, tmdbUnreachable)
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case 301, 302, 303, 307, 308:
		return nil, api.Fail(502, tmdbUnreachable)
	case 404:
		return nil, api.Fail(404, "This title is no longer available from the metadata provider.")
	case 429:
		return nil, api.Fail(503, tmdbBusy)
	case 204, 205:
		return nil, api.Fail(502, "The metadata provider returned an empty response.")
	}
	if response.StatusCode >= 300 || response.StatusCode < 200 {
		return nil, api.Fail(502, "The metadata provider could not complete this request. Check the server configuration.")
	}
	data, err := readMetadataBody(response, tmdbResponseBytes)
	if errors.Is(err, errMetadataOversize) {
		return nil, api.Fail(502, "The metadata response is too large.")
	}
	if err != nil {
		return nil, api.Fail(502, tmdbUnreachable)
	}
	value, err := jsjson.Parse(jsstring.Decode(data))
	object, ok := value.(*jsjson.Object)
	if err != nil || !ok {
		return nil, api.Fail(502, tmdbUnreachable)
	}
	return object, nil
}

func metadataHeaders(r *http.Request, authorization, accept string) {
	r.Header.Set("Authorization", authorization)
	r.Header.Set("Accept", accept)
	r.Header.Set("Accept-Language", "*")
	r.Header.Set("Sec-Fetch-Mode", "cors")
	r.Header.Set("User-Agent", "node")
	r.Header.Set("Accept-Encoding", "gzip, deflate")
}

func metadataHTTPClient(lookup func(string) (string, bool)) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{RootCAs: trustedRoots(slog.Default(), lookup)}
	if useProxy, _ := lookup("NODE_USE_ENV_PROXY"); useProxy != "1" {
		transport.Proxy = nil
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

var errMetadataOversize = errors.New("metadata response too large")

func readMetadataBody(response *http.Response, limit int64) ([]byte, error) {
	var reader io.Reader = response.Body
	encodings := strings.Split(response.Header.Get("Content-Encoding"), ",")
	for i := len(encodings) - 1; i >= 0; i-- {
		encoding := strings.ToLower(strings.TrimSpace(encodings[i]))
		var decoded io.ReadCloser
		var err error
		switch encoding {
		case "gzip", "x-gzip":
			decoded, err = gzip.NewReader(reader)
		case "deflate":
			buffered := bufio.NewReader(reader)
			prefix, readErr := buffered.Peek(1)
			if readErr != nil {
				return nil, readErr
			}
			if prefix[0]&0x0f == 8 {
				decoded, err = zlib.NewReader(buffered)
			} else {
				decoded = flate.NewReader(buffered)
			}
		}
		if err != nil {
			return nil, err
		}
		if decoded != nil {
			defer decoded.Close()
			reader = decoded
		}
	}
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if int64(len(data)) > limit {
		return nil, errMetadataOversize
	}
	return data, err
}
