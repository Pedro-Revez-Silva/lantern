package catalogue

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"

	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

func NameKey(name string) string {
	var decomposed strings.Builder
	segment := strings.Builder{}
	flush := func() {
		decomposed.WriteString(norm.NFKD.String(segment.String()))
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
	text := decomposed.String()
	var kept strings.Builder
	for i := 0; i < len(text); {
		r, size := jsstring.DecodeRune(text[i:])
		if !isMark(r) {
			kept.WriteString(text[i : i+size])
		}
		i += size
	}
	return jsunicode.ToLower(kept.String())
}

func isMark(r rune) bool {
	if mark, ok := nameMarks[r]; ok {
		return mark
	}
	return unicode.Is(unicode.M, r)
}

func compareUnits(a, b string) int {
	left, right := jsstring.Units(a), jsstring.Units(b)
	for i := 0; i < len(left) && i < len(right); i++ {
		if left[i] != right[i] {
			if left[i] < right[i] {
				return -1
			}
			return 1
		}
	}
	switch {
	case len(left) < len(right):
		return -1
	case len(left) > len(right):
		return 1
	}
	return 0
}

func CompareNames(a, b string) int {
	if order := compareUnits(NameKey(a), NameKey(b)); order != 0 {
		return order
	}
	return compareUnits(a, b)
}
