package media

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/jsstring"
)

const MaximumQualityCap = 2160

var (
	capValue        = regexp.MustCompile(`^[1-9]\d{0,3}$`)
	attributeName   = regexp.MustCompile(`^[A-Z0-9-]+=`)
	audioCodec      = regexp.MustCompile(`^(?:mp4a|ac-3|ec-3|ac-4|opus|flac|mp3|alac|dts[a-z])(?:\.|$)`)
	resolution      = regexp.MustCompile(`^(\d{1,5})x(\d{1,5})$`)
	tagPrefix       = regexp.MustCompile(`^#[A-Z0-9-]+:`)
	lineBreak       = regexp.MustCompile(`\r?\n`)
	ErrCapMalformed = "Choose a quality cap between 1p and 2160p, or Auto."
)

func RequestedCap(values []string) (int, bool, bool) {
	if len(values) == 0 {
		return 0, false, true
	}
	if len(values) > 1 || !capValue.MatchString(values[0]) {
		return 0, false, false
	}
	n, _ := strconv.Atoi(values[0])
	if n > MaximumQualityCap {
		return 0, false, false
	}
	return n, true, true
}

func WithCap(link string, cap int, capped bool) string {
	if !capped {
		return link
	}
	separator := "?"
	if strings.Contains(link, "?") {
		separator = "&"
	}
	return link + separator + "cap=" + strconv.Itoa(cap)
}

type attributes struct {
	keys   []string
	values map[string]string
	quoted map[string]bool
}

func (a *attributes) Get(key string) (string, bool) {
	if a == nil {
		return "", false
	}
	v, ok := a.values[key]
	return v, ok
}

func (a *attributes) Keys() []string { return a.keys }

func (a *attributes) Quoted(key string) bool { return a.quoted[key] }

func AttributeList(text string) *attributes {
	attrs := &attributes{values: map[string]string{}, quoted: map[string]bool{}}
	i := 0
	for i < len(text) {
		name := attributeName.FindString(text[i:])
		if name == "" {
			return nil
		}
		key := name[:len(name)-1]
		i += len(name)
		var value string
		if i < len(text) && text[i] == '"' {
			end := strings.IndexByte(text[i+1:], '"')
			if end < 0 {
				return nil
			}
			value = text[i+1 : i+1+end]
			attrs.quoted[key] = true
			i = i + 1 + end + 1
		} else {
			end := strings.IndexByte(text[i:], ',')
			if end < 0 {
				value, i = text[i:], len(text)
			} else {
				value, i = text[i:i+end], i+end
			}
		}
		if _, seen := attrs.values[key]; seen {
			return nil
		}
		attrs.keys = append(attrs.keys, key)
		attrs.values[key] = value
		if i < len(text) {
			if text[i] != ',' {
				return nil
			}
			i++
		}
	}
	return attrs
}

func declaredHeight(attrs *attributes) (int, bool) {
	raw, _ := attrs.Get("RESOLUTION")
	match := resolution.FindStringSubmatch(raw)
	if match == nil {
		return 0, false
	}
	width, _ := strconv.Atoi(match[1])
	height, _ := strconv.Atoi(match[2])
	return height, width > 0 && height > 0
}

func audioOnly(attrs *attributes) bool {
	codecs, ok := attrs.Get("CODECS")
	if !ok || codecs == "" {
		return false
	}
	if _, has := attrs.Get("RESOLUTION"); has {
		return false
	}
	for _, codec := range strings.Split(codecs, ",") {
		if !audioCodec.MatchString(asciiLower(jsstring.Trim(codec))) {
			return false
		}
	}
	return true
}

func asciiLower(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 'a' - 'A'
		}
		return r
	}, s)
}

func tag(line, name string) bool {
	return strings.HasPrefix(jsstring.TrimStart(line), "#"+name+":")
}

func tagAttributes(line string) *attributes {
	return AttributeList(tagPrefix.ReplaceAllString(jsstring.Trim(line), ""))
}

type CapError struct {
	Status  int
	Message string
}

func (e *CapError) Error() string { return e.Message }

func CapPlaylist(text string, cap int, top bool, subject string) (string, map[string]bool, error) {
	lines := lineBreak.Split(text, -1)
	multivariant := slices.ContainsFunc(lines, func(l string) bool { return tag(l, "EXT-X-STREAM-INF") })
	capText := strconv.Itoa(cap)
	if !multivariant {
		if top {
			return "", nil, &CapError{422, "This " + subject + " offers a single version without a declared resolution, so Lantern cannot keep it within " + capText + "p. Choose Auto or watch at source quality."}
		}
		return text, map[string]bool{}, nil
	}
	removed, allowed := map[int]bool{}, map[string]bool{}
	var kept, declared []int
	videoGroups := map[string]bool{}
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if tag(line, "EXT-X-STREAM-INF") {
			uri := i + 1
			for uri < len(lines) && (jsstring.Trim(lines[uri]) == "" || strings.HasPrefix(jsstring.TrimStart(lines[uri]), "#")) {
				uri++
			}
			if uri >= len(lines) {
				return "", nil, &CapError{502, "The " + subject + " playlist has a variant without a URI."}
			}
			attrs := tagAttributes(line)
			height, known := declaredHeight(attrs)
			if known {
				declared = append(declared, height)
			}
			keep := audioOnly(attrs)
			if known {
				keep = height <= cap
			}
			if keep {
				if known {
					kept = append(kept, height)
				}
				allowed[jsstring.Trim(lines[uri])] = true
				if group, ok := attrs.Get("VIDEO"); ok && group != "" {
					videoGroups[group] = true
				}
			} else {
				removed[i], removed[uri] = true, true
			}
			i = uri
		} else if tag(line, "EXT-X-I-FRAME-STREAM-INF") {
			attrs := tagAttributes(line)
			height, known := declaredHeight(attrs)
			uri, _ := attrs.Get("URI")
			if known && height <= cap && uri != "" {
				allowed[uri] = true
			} else {
				removed[i] = true
			}
		}
	}
	if len(kept) == 0 {
		if len(declared) > 0 {
			return "", nil, &CapError{422, "No version of this " + subject + " fits within " + capText + "p. The lowest available is " + strconv.Itoa(slices.Min(declared)) + "p. Choose a higher quality, Auto or watch at source quality."}
		}
		return "", nil, &CapError{422, "This " + subject + " does not declare its resolution, so Lantern cannot keep it within " + capText + "p. Choose Auto or watch at source quality."}
	}
	for i, line := range lines {
		if !tag(line, "EXT-X-MEDIA") {
			continue
		}
		attrs := tagAttributes(line)
		if kind, _ := attrs.Get("TYPE"); kind == "VIDEO" {
			group, _ := attrs.Get("GROUP-ID")
			if !videoGroups[group] {
				removed[i] = true
				continue
			}
		}
		if uri, ok := attrs.Get("URI"); ok && uri != "" {
			allowed[uri] = true
		}
	}
	var out []string
	for i, line := range lines {
		if !removed[i] {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n"), allowed, nil
}
