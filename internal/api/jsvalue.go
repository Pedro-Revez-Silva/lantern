package api

import (
	"math"
	"regexp"
	"strconv"
	"strings"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

var (
	decimalLiteral = regexp.MustCompile(`^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?)|(?:\.[0-9]+))(?:[eE][+-]?[0-9]+)?$`)
	radixLiteral   = regexp.MustCompile(`^0([xXoObB])([0-9a-fA-F]+)$`)
)

func Number(value any) float64 {
	switch v := value.(type) {
	case nil:
		return 0
	case bool:
		if v {
			return 1
		}
		return 0
	case float64:
		return v
	case string:
		return stringToNumber(v)
	case jsjson.Uint8Array:
		return stringToNumber(blobText(v))
	}
	return math.NaN()
}

func stringToNumber(text string) float64 {
	text = jsstring.Trim(text)
	switch text {
	case "":
		return 0
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	if match := radixLiteral.FindStringSubmatch(text); match != nil {
		base := map[byte]int{'x': 16, 'o': 8, 'b': 2}[strings.ToLower(match[1])[0]]
		parsed, ok := parseRadix(match[2], base)
		if !ok {
			return math.NaN()
		}
		return parsed
	}
	if !decimalLiteral.MatchString(text) {
		return math.NaN()
	}
	parsed, _ := strconv.ParseFloat(text, 64)
	return parsed
}

func parseRadix(digits string, base int) (float64, bool) {
	value := 0.0
	for i := 0; i < len(digits); i++ {
		digit, err := strconv.ParseInt(digits[i:i+1], 16, 8)
		if err != nil || int(digit) >= base {
			return 0, false
		}
		value = value*float64(base) + float64(digit)
	}
	return value, true
}

func blobText(blob jsjson.Uint8Array) string {
	parts := make([]string, len(blob))
	for i, b := range blob {
		parts[i] = strconv.Itoa(int(b))
	}
	return strings.Join(parts, ",")
}

func MathMin(a, b any) float64 {
	x, y := Number(a), Number(b)
	switch {
	case math.IsNaN(x) || math.IsNaN(y):
		return math.NaN()
	case x == 0 && y == 0:
		if math.Signbit(x) {
			return x
		}
		return y
	}
	return math.Min(x, y)
}

func ParseColumn(value any) (any, error) {
	switch v := value.(type) {
	case nil:
		return nil, nil
	case string:
		return jsjson.Parse(v)
	case float64:
		return jsjson.Parse(jsjson.FormatNumber(v))
	case jsjson.Uint8Array:
		return jsjson.Parse(blobText(v))
	}
	return jsjson.Parse("")
}

func JSString(value any) string {
	switch v := value.(type) {
	case nil:
		return "null"
	case string:
		return v
	case bool:
		if v {
			return "true"
		}
		return "false"
	case float64:
		return jsjson.FormatNumber(v)
	case jsjson.Uint8Array:
		return blobText(v)
	}
	return ""
}
