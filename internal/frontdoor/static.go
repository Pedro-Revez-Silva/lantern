package frontdoor

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/jsunicode"
	"lantern/internal/nodepath"
)

const (
	shellFile     = "_shell.html"
	notFoundFile  = "_not-found.html"
	routeManifest = ".lantern-routes.json"
)

type StaticClient struct {
	root           *os.Root
	shell          []byte
	notFound       []byte
	apiUnsupported []byte
	paths          clientRoutes
}

type clientRoutes struct {
	Documents []string `json:"documents"`
	Server    []string `json:"server"`
}

func OpenStaticClient(directory string) (*StaticClient, error) {
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	client := &StaticClient{root: root}
	if err := client.load(); err != nil {
		root.Close()
		return nil, err
	}
	return client, nil
}

func (s *StaticClient) Close() error {
	return s.root.Close()
}

func (s *StaticClient) load() error {
	var err error
	s.shell, err = s.root.ReadFile(shellFile)
	if err != nil {
		return err
	}
	if len(s.shell) == 0 {
		return errors.New("static client shell is empty")
	}
	s.notFound, err = s.root.ReadFile(notFoundFile)
	if err != nil {
		return err
	}
	if len(s.notFound) == 0 {
		return errors.New("static client not-found document is empty")
	}
	s.apiUnsupported, err = s.root.ReadFile(apiMethodFile)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(s.apiUnsupported) != 0 && (!strings.Contains(string(s.apiUnsupported), apiMethodTarget) ||
		!strings.Contains(string(s.apiUnsupported), apiMethodTime)) {
		return errors.New("static client unsupported API document is invalid")
	}
	manifest, err := s.root.ReadFile(routeManifest)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(manifest, &s.paths); err != nil {
		return fmt.Errorf("static client route manifest: %w", err)
	}
	if !matchesRoute("/", s.paths.Documents) || !matchesRoute("/api/bootstrap", s.paths.Server) {
		return errors.New("static client route manifest is incomplete")
	}
	return nil
}

var assetTypes = map[string]string{
	".js":          "text/javascript",
	".css":         "text/css",
	".jpg":         "image/jpeg",
	".png":         "image/png",
	".svg":         "image/svg+xml",
	".ico":         "image/x-icon",
	".woff2":       "font/woff2",
	".webmanifest": "application/manifest+json",
}

var htmlAccept = regexp.MustCompile(`(^|,)\s*(\*/\*|text/html)`)

func (s *StaticClient) claim(r *http.Request) (http.Handler, bool) {
	path := nodePathname(r)
	if !nodepath.Decodable(path) {
		return http.HandlerFunc(invalidStaticURL), true
	}
	if matchesRoute(path, s.paths.Server) {
		return nil, false
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fileMethod(r.Method) && s.asset(w, r, path) {
			return
		}
		s.document(w, r, path)
	}), true
}

func invalidStaticURL(w http.ResponseWriter, r *http.Request) {
	const message = "Invalid URL"
	w.Header().Set("Content-Type", "text/plain; charset=UTF-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(message)))
	w.WriteHeader(http.StatusBadRequest)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, message)
	}
}

func fileMethod(method string) bool {
	return method == http.MethodGet || method == http.MethodHead
}

func (s *StaticClient) asset(w http.ResponseWriter, r *http.Request, path string) bool {
	decoded, _ := url.PathUnescape(path)
	name := filepath.Clean("." + decoded)
	if strings.HasPrefix(name, "..") || name == shellFile || name == notFoundFile || name == apiMethodFile || name == routeManifest {
		return false
	}
	file, err := s.root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	contentType := assetTypes[filepath.Ext(name)]
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	cache := "public,max-age=3600"
	if strings.HasPrefix(path, "/assets/") {
		cache = "public,max-age=31536000,immutable"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size(), 10))
	w.Header().Set("Cache-Control", cache)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.CopyN(w, file, info.Size())
	}
	return true
}

func (s *StaticClient) document(w http.ResponseWriter, r *http.Request, path string) {
	if strings.HasPrefix(path, "//") {
		target := planFrom(r.Context()).node.String() + "/" + strings.TrimLeft(path, "/")
		staticRedirect(w, r, http.StatusPermanentRedirect, target)
		return
	}
	accept := r.Header.Get("Accept")
	if accept != "" && !htmlAccept.MatchString(accept) {
		const body = `{"error":"Only HTML requests are supported here"}`
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(http.StatusNotAcceptable)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, body)
		}
		return
	}
	canonical := "/" + strings.Join(strings.FieldsFunc(path, func(c rune) bool { return c == '/' }), "/")
	if canonical != path {
		staticRedirect(w, r, http.StatusTemporaryRedirect, canonical)
		return
	}
	status := http.StatusNotFound
	body := s.notFound
	if matchesRoute(path, s.paths.Documents) {
		status = http.StatusOK
		body = s.shell
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_ = http.NewResponseController(w).Flush()
		_, _ = w.Write(body)
	}
}

func staticRedirect(w http.ResponseWriter, r *http.Request, status int, target string) {
	if query := normalizedSearch(r.URL.RawQuery); query != "" {
		target += "?" + query
	}
	w.Header().Set("Location", target)
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_ = http.NewResponseController(w).Flush()
	}
}

var searchEscape = regexp.MustCompile(`%[0-9A-Fa-f]{2}|%`)

func normalizedSearch(raw string) string {
	if raw == "" {
		return ""
	}
	formPart := func(part string) string {
		part = searchEscape.ReplaceAllStringFunc(part, func(escape string) string {
			if escape == "%" {
				return "%25"
			}
			return escape
		})
		decoded, _ := url.QueryUnescape(part)
		escape := url.QueryEscape(strings.ToValidUTF8(decoded, "\uFFFD"))
		return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(escape)
	}
	var pairs []string
	for _, part := range strings.Split(raw, "&") {
		if part != "" {
			name, value, _ := strings.Cut(part, "=")
			pairs = append(pairs, formPart(name)+"="+formPart(value))
		}
	}
	return strings.Join(pairs, "&")
}

func matchesRoute(path string, patterns []string) bool {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if strings.HasPrefix(path, "//") {
		return false
	}
	for index, part := range parts {
		decoded, err := url.PathUnescape(part)
		if err != nil {
			return false
		}
		parts[index] = jsunicode.ToLower(decoded)
	}
	for _, pattern := range patterns {
		if pattern == "/Library/$" {
			if nodepath.JellyfinLibraryMounted(path) {
				return true
			}
			continue
		}
		if matchRoute(parts, strings.Split(strings.Trim(pattern, "/"), "/")) {
			return true
		}
	}
	return false
}

func matchRoute(parts, pattern []string) bool {
	for index, segment := range pattern {
		if segment == "$" {
			return true
		}
		if index >= len(parts) {
			return false
		}
		if strings.HasPrefix(segment, "$") {
			if parts[index] == "" {
				return false
			}
		} else if strings.ToLower(segment) != parts[index] {
			return false
		}
	}
	return len(parts) == len(pattern)
}
