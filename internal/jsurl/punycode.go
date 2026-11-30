package jsurl

import (
	"math"
	"slices"
	"strings"
)

const (
	punyBase        = 36
	punyTMin        = 1
	punyTMax        = 26
	punySkew        = 38
	punyDamp        = 700
	punyInitialBias = 72
	punyInitialN    = 128
	punyLimit       = 0x10FFFF
)

func punyAdapt(delta, points int, first bool) int {
	if first {
		delta /= punyDamp
	} else {
		delta /= 2
	}
	delta += delta / points
	k := 0
	for delta > ((punyBase-punyTMin)*punyTMax)/2 {
		delta /= punyBase - punyTMin
		k += punyBase
	}
	return k + (punyBase-punyTMin+1)*delta/(delta+punySkew)
}

func punyDigit(c byte) (int, bool) {
	switch {
	case c >= 'a' && c <= 'z':
		return int(c - 'a'), true
	case c >= '0' && c <= '9':
		return int(c-'0') + 26, true
	}
	return 0, false
}

func punyThreshold(k, bias int) int {
	switch {
	case k <= bias:
		return punyTMin
	case k >= bias+punyTMax:
		return punyTMax
	}
	return k - bias
}

func decodePunycode(encoded string) ([]rune, bool) {
	var output []rune
	rest := encoded
	if at := strings.LastIndexByte(encoded, '-'); at >= 0 {
		for _, r := range encoded[:at] {
			if r >= 0x80 {
				return nil, false
			}
			output = append(output, r)
		}
		rest = encoded[at+1:]
	}
	n, i, bias := punyInitialN, 0, punyInitialBias
	for pos := 0; pos < len(rest); {
		old, w := i, 1
		for k := punyBase; ; k += punyBase {
			if pos >= len(rest) {
				return nil, false
			}
			digit, ok := punyDigit(rest[pos])
			pos++
			if !ok || digit > (math.MaxInt-i)/w {
				return nil, false
			}
			i += digit * w
			t := punyThreshold(k, bias)
			if digit < t {
				break
			}
			if w > math.MaxInt/(punyBase-t) {
				return nil, false
			}
			w *= punyBase - t
		}
		bias = punyAdapt(i-old, len(output)+1, old == 0)
		points := len(output) + 1
		if step := i / points; step <= punyLimit-n {
			n += step
		} else {
			return nil, false
		}
		i %= points
		output = slices.Insert(output, i, rune(n))
		i++
	}
	return output, true
}

func encodePunycode(input []rune) string {
	var out strings.Builder
	basic := 0
	for _, r := range input {
		if r < 0x80 {
			out.WriteRune(r)
			basic++
		}
	}
	if basic > 0 {
		out.WriteByte('-')
	}
	n, delta, bias, handled := punyInitialN, 0, punyInitialBias, basic
	for handled < len(input) {
		m := punyLimit + 1
		for _, r := range input {
			if int(r) >= n && int(r) < m {
				m = int(r)
			}
		}
		delta += (m - n) * (handled + 1)
		n = m
		for _, r := range input {
			if int(r) < n {
				delta++
			}
			if int(r) != n {
				continue
			}
			q := delta
			for k := punyBase; ; k += punyBase {
				t := punyThreshold(k, bias)
				if q < t {
					break
				}
				out.WriteByte(punyEncodeDigit(t + (q-t)%(punyBase-t)))
				q = (q - t) / (punyBase - t)
			}
			out.WriteByte(punyEncodeDigit(q))
			bias = punyAdapt(delta, handled+1, handled == basic)
			delta = 0
			handled++
		}
		delta++
		n++
	}
	return out.String()
}

func punyEncodeDigit(d int) byte {
	if d < 26 {
		return byte('a' + d)
	}
	return byte('0' + d - 26)
}
