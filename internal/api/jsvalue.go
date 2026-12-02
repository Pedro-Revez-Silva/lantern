package api

import (
	"errors"
	"math"
	"strconv"
	"strings"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

func Number(value any) float64 {
	number, _ := NumberChecked(value)
	return number
}

func NumberChecked(value any) (float64, error) {
	switch v := value.(type) {
	case nil:
		return 0, nil
	case bool:
		if v {
			return 1, nil
		}
		return 0, nil
	case float64:
		return v, nil
	case string:
		return jsstring.ToNumber(v), nil
	case jsjson.Uint8Array:
		return jsstring.ToNumber(blobText(v)), nil
	case []any:
		text, err := arrayText(v)
		if err != nil {
			return math.NaN(), err
		}
		return jsstring.ToNumber(text), nil
	case *jsjson.Object:
		_, err := objectText(v)
		return math.NaN(), err
	}
	return math.NaN(), nil
}

func objectText(object *jsjson.Object) (string, error) {
	if object != nil {
		if _, shadows := object.Get("toString"); shadows {
			return "", errors.New("cannot convert object to primitive value")
		}
	}
	return "[object Object]", nil
}

func arrayText(array []any) (string, error) {
	var text strings.Builder
	for index, item := range array {
		if index > 0 {
			text.WriteByte(',')
		}
		var part string
		var err error
		switch v := item.(type) {
		case nil:
			continue
		case []any:
			part, err = arrayText(v)
		case *jsjson.Object:
			part, err = objectText(v)
		default:
			part = JSString(v)
		}
		if err != nil {
			return "", err
		}
		text.WriteString(part)
	}
	return text.String(), nil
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

func MathRound(value float64) float64 {
	whole, fraction := math.Modf(value)
	switch {
	case fraction >= 0.5:
		return whole + 1
	case fraction < -0.5:
		return whole - 1
	default:
		return whole
	}
}

func AddNumber(value any, number float64) any {
	switch v := value.(type) {
	case string:
		return v + JSString(number)
	case jsjson.Uint8Array:
		return blobText(v) + JSString(number)
	default:
		return Number(value) + number
	}
}

func RetentionCutoff(now int64, days float64) float64 {
	const day = 86400000
	const maxSafeInteger = 1<<53 - 1
	milliseconds := float64(days * day)
	cutoff := float64(now) - milliseconds
	if cutoff > maxSafeInteger {
		return math.NaN()
	}
	return cutoff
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
	case []any:
		text, _ := arrayText(v)
		return text
	}
	return ""
}
