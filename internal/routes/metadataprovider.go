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
	ready   chan struct{}
	cancel  context.CancelFunc
	waiters int
	object  *jsjson.Object
	err     error
}

type tmdbCachedResponse struct {
	expires time.Time
	object  *jsjson.Object
}

type tmdbClient struct {
	client   *http.Client
	token    string
	language string
	country  string
	now      func() time.Time
	mu       sync.Mutex
	cache    map[string]tmdbCachedResponse
	pending  map[string]*tmdbResponse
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
		cache: make(map[string]tmdbCachedResponse), pending: make(map[string]*tmdbResponse), now: time.Now,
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

func (t *tmdbClient) get(ctx context.Context, kernel *api.Kernel, path string, query ...metadataParameter) (*jsjson.Object, error) {
	if t.token == "" {
		return nil, api.Fail(503, tmdbNotConfigured)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	params := append([]metadataParameter{{"language", t.language}}, query...)
	key := path + "?" + metadataQuery(params)
	t.mu.Lock()
	now := t.now()
	if cached := t.cache[key]; cached.expires.After(now) {
		t.mu.Unlock()
		return cached.object, nil
	}
	pending := t.pending[key]
	if pending == nil {
		fetchCtx, cancel := context.WithCancel(context.Background())
		pending = &tmdbResponse{ready: make(chan struct{}), cancel: cancel}
		if !kernel.Go(func(life context.Context) {
			stop := context.AfterFunc(life, cancel)
			defer stop()
			defer cancel()
			t.completeFetch(fetchCtx, key, pending, now.Add(tmdbCacheLifetime))
		}) {
			t.mu.Unlock()
			cancel()
			return nil, context.Canceled
		}
		t.pending[key] = pending
	}
	pending.waiters++
	t.mu.Unlock()

	select {
	case <-pending.ready:
		return pending.object, pending.err
	case <-ctx.Done():
		t.mu.Lock()
		pending.waiters--
		if pending.waiters == 0 && t.pending[key] == pending {
			delete(t.pending, key)
			pending.cancel()
		}
		t.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (t *tmdbClient) completeFetch(ctx context.Context, key string, pending *tmdbResponse, expires time.Time) {
	pending.object, pending.err = t.fetch(ctx, key)
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.pending[key] == pending {
		delete(t.pending, key)
		if pending.err == nil {
			if _, exists := t.cache[key]; exists {
				t.remove(key)
			}
			if len(t.cache) >= tmdbCacheEntries {
				t.remove(t.order[0])
			}
			t.cache[key] = tmdbCachedResponse{expires: expires, object: pending.object}
			t.order = append(t.order, key)
		}
	}
	close(pending.ready)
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
