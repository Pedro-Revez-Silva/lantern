package jsunicode

import (
	"strings"
	"unicode"

	"lantern/internal/jsstring"
)

var noLongerCased = map[rune]bool{0x0295: true}

var noLongerIgnorable = map[rune]bool{0x1171E: true}

func NFKC(s string) string {
	return normalizedNFKC(substituted(s))
}

func NFKD(s string) string {
	return encode(decomposed(substituted(s), true), len(s))
}

func substituted(s string) string {
	var substituted strings.Builder
	substituted.Grow(len(s))
	for i := 0; i < len(s); {
		r, size := jsstring.DecodeRune(s[i:])
		if replacement := substitutions[r]; replacement != "" {
			substituted.WriteString(replacement)
		} else {
			substituted.WriteString(s[i : i+size])
		}
		i += size
	}
	return substituted.String()
}

func ToLower(s string) string {
	runes, at := decode(s)
	var out strings.Builder
	out.Grow(len(s))
	for i, r := range runes {
		switch {
		case r >= 0xD800 && r <= 0xDFFF:
			out.WriteString(s[at[i]:at[i+1]])
		case lowerings[r] != "":
			out.WriteString(lowerings[r])
		case r == 0x0130:
			out.WriteString("i̇")
		case r == 0x03A3:
			if finalSigma(runes, i) {
				out.WriteRune(0x03C2)
			} else {
				out.WriteRune(0x03C3)
			}
		default:
			out.WriteRune(unicode.ToLower(r))
		}
	}
	return out.String()
}

func UsernameKey(s string) string {
	return ToLower(jsstring.Trim(NFKC(s)))
}

func Deferred(s string) bool {
	for i := 0; i < len(s); {
		r, size := jsstring.DecodeRune(s[i:])
		if deferred[r] {
			return true
		}
		i += size
	}
	return false
}

func decode(s string) ([]rune, []int) {
	runes := make([]rune, 0, len(s))
	at := make([]int, 0, len(s)+1)
	for i := 0; i < len(s); {
		r, size := jsstring.DecodeRune(s[i:])
		runes = append(runes, r)
		at = append(at, i)
		i += size
	}
	return runes, append(at, len(s))
}

func finalSigma(runes []rune, at int) bool {
	before := at - 1
	for before >= 0 && caseIgnorable(runes[before]) {
		before--
	}
	if before < 0 || !cased(runes[before]) {
		return false
	}
	after := at + 1
	for after < len(runes) && caseIgnorable(runes[after]) {
		after++
	}
	return after == len(runes) || !cased(runes[after])
}

func cased(r rune) bool {
	if newlyCased[r] {
		return true
	}
	return !noLongerCased[r] && unicode.In(r, unicode.Ll, unicode.Lu, unicode.Lt, unicode.Other_Lowercase, unicode.Other_Uppercase)
}

var wordBreakIgnorable = map[rune]bool{
	0x0027: true, 0x002E: true, 0x003A: true, 0x00B7: true, 0x0387: true, 0x055F: true, 0x05F4: true,
	0x2018: true, 0x2019: true, 0x2024: true, 0x2027: true, 0xFE13: true, 0xFE52: true, 0xFE55: true,
	0xFF07: true, 0xFF0E: true, 0xFF1A: true,
}

func caseIgnorable(r rune) bool {
	if newlyIgnorable[r] || wordBreakIgnorable[r] {
		return true
	}
	return !noLongerIgnorable[r] && unicode.In(r, unicode.Mn, unicode.Me, unicode.Cf, unicode.Lm, unicode.Sk)
}

func ToUpper(s string) string {
	var out strings.Builder
	out.Grow(len(s))
	for i := 0; i < len(s); {
		r, size := jsstring.DecodeRune(s[i:])
		if upper, ok := upperTable[r]; ok {
			out.WriteString(upper)
		} else {
			out.WriteString(s[i : i+size])
		}
		i += size
	}
	return out.String()
}
