package store

import (
	"fmt"
	"slices"
	"time"
	"unicode/utf8"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const maxSafeInteger = 1<<53 - 1

type Value struct {
	js any
}

func (v *Value) Scan(source any) error {
	switch value := source.(type) {
	case nil:
		v.js = nil
	case int64:
		if value > maxSafeInteger || value < -maxSafeInteger {
			return fmt.Errorf("store: value is too large to be represented as a JavaScript number: %d", value)
		}
		v.js = float64(value)
	case float64:
		v.js = value
	case string:
		v.js = nodeText(value)
	case []byte:
		v.js = jsjson.Uint8Array(append([]byte(nil), value...))
	case time.Time:
		return fmt.Errorf("store: a column with a DATE, DATETIME or TIMESTAMP declared type reached the driver's time conversion")
	default:
		return fmt.Errorf("store: unexpected SQLite value %T", source)
	}
	return nil
}

func nodeText(raw string) string {
	if utf8.ValidString(raw) {
		return raw
	}
	return jsstring.Decode([]byte(raw))
}

func (v Value) JS() any {
	return v.js
}

func (v Value) IsNull() bool {
	return v.js == nil
}

func (v Value) Truthy() bool {
	switch value := v.js.(type) {
	case nil:
		return false
	case float64:
		return value != 0 && value == value
	case string:
		return value != ""
	}
	return true
}

func (v Value) Text() (string, bool) {
	text, ok := v.js.(string)
	return text, ok
}

type Text struct {
	Value string
}

func (t *Text) Scan(source any) error {
	var v Value
	if err := v.Scan(source); err != nil {
		return err
	}
	text, ok := v.js.(string)
	if !ok {
		return fmt.Errorf("store: expected TEXT, the column holds %T", source)
	}
	t.Value = text
	return nil
}

func bindable(args []any) []any {
	for i, arg := range args {
		text, ok := arg.(string)
		if !ok || utf8.ValidString(text) {
			continue
		}
		converted := slices.Clone(args)
		for j := i; j < len(converted); j++ {
			if text, ok := converted[j].(string); ok && !utf8.ValidString(text) {
				converted[j] = jsstring.WellFormed(text)
			}
		}
		return converted
	}
	return args
}
