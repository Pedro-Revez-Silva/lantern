package frontdoor

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"lantern/internal/nodepath"
)

const apiMethodFile = "_api-unsupported.html"
const apiMethodTarget = "__lantern_unsupported_api_target__"
const apiMethodTime = "__lantern_unsupported_api_time__"

func APIMethod(method string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPatch, http.MethodDelete, http.MethodOptions:
		return true
	default:
		return false
	}
}

func UnsupportedAPIMethod(w http.ResponseWriter, _ *http.Request) {
	const body = `{"error":"Only HTML requests are supported here"}`
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusNotAcceptable)
	_, _ = io.WriteString(w, body)
}

func (s *StaticClient) HasUnsupportedAPI() bool {
	return s != nil && len(s.apiUnsupported) != 0
}

func (s *StaticClient) unsupportedAPI(w http.ResponseWriter, r *http.Request, path string) {
	if accept := r.Header.Get("Accept"); accept != "" && !htmlAccept.MatchString(accept) {
		UnsupportedAPIMethod(w, r)
		return
	}
	canonical := "/" + strings.Join(strings.FieldsFunc(path, func(c rune) bool { return c == '/' }), "/")
	if canonical != path {
		staticRedirect(w, r, http.StatusTemporaryRedirect, canonical)
		return
	}
	decoded, err := url.PathUnescape(path)
	if err != nil {
		invalidStaticURL(w, r)
		return
	}
	_, tail, _ := strings.Cut(strings.TrimPrefix(decoded, "/"), "/")
	target := "#api#$#api"
	if tail != "" {
		target += "#" + strings.ReplaceAll(tail, "/", "#")
	}
	quoted, _ := json.Marshal(target)
	render := strings.NewReplacer(
		`"__lantern_unsupported_api_target__"`, string(quoted),
		apiMethodTime, strconv.FormatInt(time.Now().UnixMilli(), 10),
	)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_ = http.NewResponseController(w).Flush()
	_, _ = render.WriteString(w, string(s.apiUnsupported))
}

func (h *Handler) unsupportedAPI(r *http.Request, pathname string) (http.Handler, bool) {
	native, ok := h.native.(interface{ APIFallbackEnabled() bool })
	if !ok || !native.APIFallbackEnabled() || APIMethod(r.Method) {
		return nil, false
	}
	if !nodepath.InAPI(pathname) {
		return nil, false
	}
	if !nodepath.Decodable(pathname) {
		return http.HandlerFunc(invalidStaticURL), true
	}
	if !h.static.HasUnsupportedAPI() {
		return http.HandlerFunc(UnsupportedAPIMethod), true
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.static.unsupportedAPI(w, r, pathname)
	}), true
}
