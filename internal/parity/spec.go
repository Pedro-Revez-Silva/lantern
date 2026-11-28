package parity

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"

	"lantern/internal/nodepath"
)

type Spec struct {
	Headers   []HeaderRule `json:"headers"`
	Fields    []FieldRule  `json:"fields"`
	BodyMasks []BodyMask   `json:"bodyMasks"`
	Requests  []Request    `json:"requests"`
	Rows      []RowRule    `json:"rows"`
}

type BodyMask struct {
	Pattern string `json:"pattern"`
	pattern *regexp.Regexp
}

type HeaderRule struct {
	Name     string `json:"name"`
	Mask     string `json:"mask,omitempty"`
	Required bool   `json:"required,omitempty"`
	mask     *regexp.Regexp
}

type HeaderExpectation struct {
	Side  string `json:"side"`
	Name  string `json:"name"`
	Match string `json:"match"`
	match *regexp.Regexp
}

type KnownDifference struct {
	Header string `json:"header"`
	Reason string `json:"reason"`
}

type FieldRule struct {
	Path  string `json:"path"`
	Match string `json:"match,omitempty"`
	match *regexp.Regexp
	steps []string
}

type BodyComparison string

const (
	CompareAuto   BodyComparison = ""
	CompareBytes  BodyComparison = "bytes"
	CompareLength BodyComparison = "length"
	CompareNone   BodyComparison = "none"
)

type Request struct {
	Name      string              `json:"name"`
	Method    string              `json:"method"`
	Path      string              `json:"path"`
	Headers   map[string]string   `json:"headers"`
	Body      string              `json:"body"`
	JSON      json.RawMessage     `json:"json"`
	Jar       string              `json:"jar"`
	Body64    string              `json:"bodyBase64"`
	PadTo     int                 `json:"padTo"`
	Chunked   bool                `json:"chunked"`
	Status    int                 `json:"status"`
	StatusA   int                 `json:"statusA"`
	StatusB   int                 `json:"statusB"`
	Compare   BodyComparison      `json:"compare"`
	Fields    []FieldRule         `json:"fields"`
	BodyMasks []BodyMask          `json:"bodyMasks"`
	Known     []KnownDifference   `json:"knownDifferences"`
	Expect    []HeaderExpectation `json:"expectHeaders"`
	Changes   bool                `json:"changesState"`
}

var placeholder = regexp.MustCompile(`\{\{([A-Za-z0-9_]+)\}\}`)

func LoadFile(path string, vars map[string]string) (Spec, error) {
	file, err := os.Open(path)
	if err != nil {
		return Spec{}, err
	}
	defer file.Close()
	return Load(file, vars)
}

func Load(source io.Reader, vars map[string]string) (Spec, error) {
	raw, err := io.ReadAll(source)
	if err != nil {
		return Spec{}, err
	}
	var missing []string
	expanded := placeholder.ReplaceAllFunc(raw, func(match []byte) []byte {
		name := string(placeholder.FindSubmatch(match)[1])
		value, ok := vars[name]
		if !ok {
			missing = append(missing, name)
			return match
		}
		quoted, _ := json.Marshal(value)
		return quoted[1 : len(quoted)-1]
	})
	if len(missing) > 0 {
		return Spec{}, fmt.Errorf("the request file uses variables with no value: %s (pass -var name=value)", strings.Join(missing, ", "))
	}
	decoder := json.NewDecoder(bytes.NewReader(expanded))
	decoder.DisallowUnknownFields()
	var spec Spec
	if err := decoder.Decode(&spec); err != nil {
		return Spec{}, fmt.Errorf("reading the request file: %w", err)
	}
	return spec, spec.prepare()
}

func (s *Spec) prepare() error {
	var problems []error
	for i := range s.Headers {
		rule := &s.Headers[i]
		rule.Name = http.CanonicalHeaderKey(rule.Name)
		if rule.Mask != "" {
			compiled, err := regexp.Compile(rule.Mask)
			if err != nil {
				problems = append(problems, fmt.Errorf("header %s mask: %w", rule.Name, err))
			}
			rule.mask = compiled
		}
	}
	problems = append(problems, prepareFields(s.Fields, "fields")...)
	problems = append(problems, prepareRows(s.Rows)...)
	problems = append(problems, prepareMasks(s.BodyMasks, "bodyMasks")...)
	if len(s.Requests) == 0 {
		problems = append(problems, errors.New("the request file lists no requests"))
	}
	for i := range s.Requests {
		request := &s.Requests[i]
		label := fmt.Sprintf("request %d (%s)", i+1, request.Name)
		if request.Method == "" {
			request.Method = http.MethodGet
		}
		if !strings.HasPrefix(request.Path, "/") {
			problems = append(problems, fmt.Errorf("%s: path must start with /", label))
		}
		if countSet(request.Body != "", len(request.JSON) > 0, request.Body64 != "") > 1 {
			problems = append(problems, fmt.Errorf("%s: give one of body, json or bodyBase64", label))
		}
		if _, err := base64.StdEncoding.DecodeString(request.Body64); err != nil {
			problems = append(problems, fmt.Errorf("%s: bodyBase64: %w", label, err))
		}
		if (request.StatusA == 0) != (request.StatusB == 0) || (request.StatusA != 0 && request.Status != 0) {
			problems = append(problems, fmt.Errorf("%s: give statusA and statusB together, instead of status", label))
		}
		switch request.Compare {
		case CompareAuto, CompareBytes, CompareLength, CompareNone:
		default:
			problems = append(problems, fmt.Errorf("%s: compare must be bytes, length or none", label))
		}
		for k := range request.Known {
			known := &request.Known[k]
			known.Header = http.CanonicalHeaderKey(known.Header)
			if known.Header == "" || known.Reason == "" {
				problems = append(problems, fmt.Errorf("%s: a known difference names a header and the reason for it", label))
			}
		}
		for e := range request.Expect {
			expectation := &request.Expect[e]
			expectation.Name = http.CanonicalHeaderKey(expectation.Name)
			compiled, err := regexp.Compile(expectation.Match)
			if err != nil || expectation.Name == "" || (expectation.Side != "a" && expectation.Side != "b" && expectation.Side != "both") {
				problems = append(problems, fmt.Errorf("%s: an expected header names side a, b or both, a header and a valid match pattern", label))
				continue
			}
			expectation.match = compiled
		}
		problems = append(problems, prepareFields(request.Fields, label+" fields")...)
		problems = append(problems, shadowedRules(append(append([]FieldRule(nil), request.Fields...), s.Fields...), label)...)
		problems = append(problems, prepareMasks(request.BodyMasks, label+" bodyMasks")...)
	}
	return errors.Join(problems...)
}

func prepareFields(rules []FieldRule, label string) []error {
	var problems []error
	for i := range rules {
		rule := &rules[i]
		rule.steps = strings.Split(rule.Path, ".")
		if rule.Match != "" {
			compiled, err := regexp.Compile(rule.Match)
			if err != nil {
				problems = append(problems, fmt.Errorf("%s %s: %w", label, rule.Path, err))
			}
			rule.match = compiled
		}
	}
	return problems
}

func prepareMasks(masks []BodyMask, label string) []error {
	var problems []error
	for i := range masks {
		compiled, err := regexp.Compile(masks[i].Pattern)
		if err != nil {
			problems = append(problems, fmt.Errorf("%s %s: %w", label, masks[i].Pattern, err))
		}
		masks[i].pattern = compiled
	}
	return problems
}

func countSet(flags ...bool) int {
	count := 0
	for _, flag := range flags {
		if flag {
			count++
		}
	}
	return count
}

var stateChangingReads = map[string]bool{
	"/api/notifications":              true,
	"/api/activity/notifications":     true,
	"/api/tv-pairing/status":          true,
	"/api/auth/oidc/callback":         true,
	"/quickconnect/initiate":          true,
	"/jellyfin/quickconnect/initiate": true,
}

func (r Request) changesState() bool {
	if r.Changes {
		return true
	}
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		target, err := url.Parse("http://lantern.invalid" + r.Path)
		if err != nil {
			return false
		}
		path := nodepath.Pathname(&http.Request{URL: target})
		return stateChangingReads[strings.TrimSuffix(strings.ToLower(path), "/")]
	}
	return true
}

func shadowedRules(rules []FieldRule, label string) []error {
	var problems []error
	for _, ignored := range rules {
		if ignored.Match != "" {
			continue
		}
		for _, rule := range rules {
			ignoredSteps := strings.Split(ignored.Path, ".")
			steps := strings.Split(rule.Path, ".")
			if len(steps) > len(ignoredSteps) && overlaps(ignoredSteps, steps[:len(ignoredSteps)]) {
				problems = append(problems, fmt.Errorf("%s: field rule %s sits under %s, which is ignored, so it would never be checked", label, rule.Path, ignored.Path))
			}
		}
	}
	return problems
}

func overlaps(a, b []string) bool {
	for i := range a {
		if a[i] != "*" && b[i] != "*" && a[i] != b[i] {
			return false
		}
	}
	return true
}

func (s Spec) Writes() bool {
	for _, request := range s.Requests {
		if request.changesState() {
			return true
		}
	}
	return false
}

func (r Request) knownDifference(header string) (KnownDifference, bool) {
	for _, known := range r.Known {
		if known.Header == header {
			return known, true
		}
	}
	return KnownDifference{}, false
}

func (r Request) expectsDifferentStatuses() bool {
	return r.StatusA != 0
}

type unsizedReader struct{ io.Reader }

func (r Request) payload() (io.Reader, string) {
	var body []byte
	contentType := ""
	switch {
	case len(r.JSON) > 0:
		body, contentType = r.JSON, "application/json"
	case r.Body != "":
		body = []byte(r.Body)
	case r.Body64 != "":
		body, _ = base64.StdEncoding.DecodeString(r.Body64)
	}
	if missing := r.PadTo - len(body); missing > 0 {
		body = append(append([]byte(nil), body...), bytes.Repeat([]byte(" "), missing)...)
	}
	if len(body) == 0 && !r.Chunked {
		return nil, contentType
	}
	if r.Chunked {
		return unsizedReader{bytes.NewReader(body)}, contentType
	}
	return bytes.NewReader(body), contentType
}
