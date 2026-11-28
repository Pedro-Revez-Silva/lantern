package nameorder

import (
	"slices"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"

	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

func asciiKey(name string) (string, bool) {
	for i := 0; i < len(name); i++ {
		if name[i] >= 0x80 {
			return "", false
		}
	}
	return strings.ToLower(name), true
}

type latinRange struct {
	low, high rune
}

var latinRanges = []latinRange{{0x80, 0x250}, {0x1E00, 0x1F00}}

var latinBases = func() map[rune]string {
	bases := map[rune]string{}
	for _, span := range latinRanges {
		for r := span.low; r < span.high; r++ {
			if base, ok := latinBase(r); ok {
				bases[r] = base
			}
		}
	}
	return bases
}()

func latinBase(r rune) (string, bool) {
	if _, ok := nameDecompositions[r]; ok || isMark(r) || norm.NFKD.PropertiesString(string(r)).CCC() != 0 {
		return "", false
	}
	decomposed := jsunicode.NFKD(string(r))
	for _, x := range decomposed {
		if !isMark(x) && norm.NFKD.PropertiesString(string(x)).CCC() != 0 {
			return "", false
		}
	}
	return withoutMarks(decomposed), true
}

func latinKey(name string) (string, bool) {
	var out strings.Builder
	out.Grow(len(name))
	for _, r := range name {
		if r < 0x80 {
			out.WriteRune(r)
			continue
		}
		base, ok := latinBases[r]
		if !ok {
			return "", false
		}
		out.WriteString(base)
	}
	return out.String(), true
}

func NameKey(name string) string {
	if key, ok := asciiKey(name); ok {
		return key
	}
	kept, ok := latinKey(name)
	if !ok {
		kept = withoutMarks(decompose(name))
	}
	if key, ok := asciiKey(kept); ok {
		return key
	}
	return jsunicode.ToLower(kept)
}

func overridden(name string) bool {
	for i := 0; i < len(name); {
		r, size := jsstring.DecodeRune(name[i:])
		if _, ok := nameDecompositions[r]; ok && r >= 0x80 {
			return true
		}
		i += size
	}
	return false
}

func decompose(name string) string {
	if !overridden(name) {
		return jsunicode.NFKD(name)
	}
	var decomposed strings.Builder
	segment := strings.Builder{}
	flush := func() {
		decomposed.WriteString(jsunicode.NFKD(segment.String()))
		segment.Reset()
	}
	for i := 0; i < len(name); {
		r, size := jsstring.DecodeRune(name[i:])
		if replacement, ok := nameDecompositions[r]; ok {
			flush()
			decomposed.WriteString(replacement)
		} else {
			segment.WriteString(name[i : i+size])
		}
		i += size
	}
	flush()
	return decomposed.String()
}

func withoutMarks(text string) string {
	first := -1
	for i := 0; i < len(text); {
		r, size := jsstring.DecodeRune(text[i:])
		if r >= 0x80 && isMark(r) {
			first = i
			break
		}
		i += size
	}
	if first < 0 {
		return text
	}
	var kept strings.Builder
	kept.WriteString(text[:first])
	for i := first; i < len(text); {
		r, size := jsstring.DecodeRune(text[i:])
		if r < 0x80 || !isMark(r) {
			kept.WriteString(text[i : i+size])
		}
		i += size
	}
	return kept.String()
}

func isMark(r rune) bool {
	if mark, ok := nameMarks[r]; ok {
		return mark
	}
	return unicode.Is(unicode.M, r)
}

func CompareNames(a, b string) int {
	if order := slices.Compare(jsstring.Units(NameKey(a)), jsstring.Units(NameKey(b))); order != 0 {
		return order
	}
	return slices.Compare(jsstring.Units(a), jsstring.Units(b))
}
