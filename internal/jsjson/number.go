package jsjson

import (
	"math"
	"math/big"
	"strconv"
	"strings"
)

func FormatFixed(f float64, places int) string {
	if math.IsNaN(f) || math.Abs(f) >= 1e21 {
		return FormatNumber(f)
	}
	return new(big.Rat).SetFloat64(f).FloatString(places)
}

func FormatNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	digits, point := shortestDigits(f)
	return sign + placeDecimalPoint(digits, point)
}

func shortestDigits(f float64) (string, int) {
	scientific := strconv.FormatFloat(f, 'e', -1, 64)
	mantissa, exponent, _ := strings.Cut(scientific, "e")
	power, _ := strconv.Atoi(exponent)
	return strings.Replace(mantissa, ".", "", 1), power + 1
}

func placeDecimalPoint(digits string, point int) string {
	count := len(digits)
	switch {
	case count <= point && point <= 21:
		return digits + strings.Repeat("0", point-count)
	case 0 < point && point <= 21:
		return digits[:point] + "." + digits[point:]
	case -6 < point && point <= 0:
		return "0." + strings.Repeat("0", -point) + digits
	}
	exponent := point - 1
	sign := "+"
	if exponent < 0 {
		sign, exponent = "-", -exponent
	}
	mantissa := digits[:1]
	if count > 1 {
		mantissa += "." + digits[1:]
	}
	return mantissa + "e" + sign + strconv.Itoa(exponent)
}

func appendNumber(dst []byte, f float64) []byte {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return append(dst, "null"...)
	}
	return append(dst, FormatNumber(f)...)
}
