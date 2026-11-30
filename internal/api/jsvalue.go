package api

import (
	"math"
	"strconv"
	"strings"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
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
		return jsstring.ToNumber(v)
	case jsjson.Uint8Array:
		return jsstring.ToNumber(blobText(v))
	}
	return math.NaN()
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
