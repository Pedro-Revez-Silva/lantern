package jsstring

import (
	"strings"
	"unicode/utf8"
)

const replacement = '\uFFFD'

func Decode(raw []byte) string {
	var out strings.Builder
	out.Grow(len(raw))
	for i := 0; i < len(raw); {
		r, size := decodeOne(raw[i:])
		out.WriteRune(r)
		i += size
	}
	return out.String()
}

func DecodeStrippingBOM(raw []byte) string {
	if len(raw) >= 3 && raw[0] == 0xEF && raw[1] == 0xBB && raw[2] == 0xBF {
		raw = raw[3:]
	}
	return Decode(raw)
}

func decodeOne(b []byte) (rune, int) {
	lead := b[0]
	if lead < 0x80 {
		return rune(lead), 1
	}
	var need int
	var value rune
	lower, upper := byte(0x80), byte(0xBF)
	switch {
	case lead >= 0xC2 && lead <= 0xDF:
		need, value = 1, rune(lead&0x1F)
	case lead >= 0xE0 && lead <= 0xEF:
		need, value = 2, rune(lead&0x0F)
		if lead == 0xE0 {
			lower = 0xA0
		}
		if lead == 0xED {
			upper = 0x9F
		}
	case lead >= 0xF0 && lead <= 0xF4:
		need, value = 3, rune(lead&0x07)
		if lead == 0xF0 {
			lower = 0x90
		}
		if lead == 0xF4 {
			upper = 0x8F
		}
	default:
		return replacement, 1
	}
	consumed := 1
	for ; need > 0; need-- {
		if consumed >= len(b) || b[consumed] < lower || b[consumed] > upper {
			return replacement, consumed
		}
		value = value<<6 | rune(b[consumed]&0x3F)
		lower, upper = 0x80, 0xBF
		consumed++
	}
	return value, consumed
}

func Units(s string) []uint16 {
	units := make([]uint16, 0, len(s))
	for i := 0; i < len(s); {
		r, size := DecodeRune(s[i:])
		i += size
		if r >= 0x10000 {
			r -= 0x10000
			units = append(units, uint16(0xD800+(r>>10)), uint16(0xDC00+(r&0x3FF)))
			continue
		}
		units = append(units, uint16(r))
	}
	return units
}

func DecodeRune(s string) (rune, int) {
	r, size := utf8.DecodeRuneInString(s)
	if r != utf8.RuneError || size != 1 {
		return r, size
	}
	if len(s) >= 3 && s[0] == 0xED && s[1] >= 0xA0 && s[1] <= 0xBF && s[2] >= 0x80 && s[2] <= 0xBF {
		return rune(0xD000) | rune(s[1]&0x3F)<<6 | rune(s[2]&0x3F), 3
	}
	return replacement, 1
}

func FromUnits(units []uint16) string {
	var out strings.Builder
	out.Grow(len(units))
	for i := 0; i < len(units); i++ {
		unit := rune(units[i])
		if isHigh(unit) && i+1 < len(units) && isLow(rune(units[i+1])) {
			out.WriteRune(0x10000 + (unit-0xD800)<<10 + (rune(units[i+1]) - 0xDC00))
			i++
			continue
		}
		if isHigh(unit) || isLow(unit) {
			out.WriteString(loneSurrogate(unit))
			continue
		}
		out.WriteRune(unit)
	}
	return out.String()
}

func loneSurrogate(unit rune) string {
	return string([]byte{0xED, byte(0x80 | (unit>>6)&0x3F), byte(0x80 | unit&0x3F)})
}

func isHigh(unit rune) bool { return unit >= 0xD800 && unit <= 0xDBFF }

func isLow(unit rune) bool { return unit >= 0xDC00 && unit <= 0xDFFF }

func Length(s string) int {
	count := 0
	for i := 0; i < len(s); {
		r, size := DecodeRune(s[i:])
		i += size
		count++
		if r >= 0x10000 {
			count++
		}
	}
	return count
}

func CodePoints(s string) int {
	count := 0
	for i := 0; i < len(s); {
		_, size := DecodeRune(s[i:])
		i += size
		count++
	}
	return count
}

func Trim(s string) string {
	start := 0
	for start < len(s) {
		r, size := DecodeRune(s[start:])
		if !whitespace(r) {
			break
		}
		start += size
	}
	end := len(s)
	for end > start {
		r, size := lastRune(s[start:end])
		if !whitespace(r) {
			break
		}
		end -= size
	}
	return s[start:end]
}

func lastRune(s string) (rune, int) {
	if len(s) >= 3 {
		if r, size := DecodeRune(s[len(s)-3:]); size == 3 {
			return r, 3
		}
	}
	return utf8.DecodeLastRuneInString(s)
}

func whitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0x00A0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}

func WellFormed(s string) string {
	var out strings.Builder
	out.Grow(len(s))
	for i := 0; i < len(s); {
		r, size := DecodeRune(s[i:])
		if r >= 0xD800 && r <= 0xDFFF {
			r = replacement
		}
		out.WriteRune(r)
		i += size
	}
	return out.String()
}

func TrimStart(s string) string {
	start := 0
	for start < len(s) {
		r, size := DecodeRune(s[start:])
		if !whitespace(r) {
			break
		}
		start += size
	}
	return s[start:]
}
