package jsjson

import (
	"fmt"
	"reflect"
	"strconv"
	"strings"

	"lantern/internal/jsstring"
)

type Optional[T any] struct {
	value T
	set   bool
}

func Some[T any](value T) Optional[T] {
	return Optional[T]{value: value, set: true}
}

func (o Optional[T]) Get() (T, bool) {
	return o.value, o.set
}

func (o Optional[T]) undefined() bool {
	return !o.set
}

func (o Optional[T]) defined() any {
	return o.value
}

type optional interface {
	undefined() bool
	defined() any
}

func Marshal(value any) ([]byte, error) {
	return appendValue(nil, reflect.ValueOf(value))
}

type Uint8Array []byte

var (
	objectType     = reflect.TypeFor[*Object]()
	uint8ArrayType = reflect.TypeFor[Uint8Array]()
)

func appendValue(dst []byte, v reflect.Value) ([]byte, error) {
	if !v.IsValid() {
		return append(dst, "null"...), nil
	}
	if v.Type() == uint8ArrayType {
		return appendUint8Array(dst, v.Interface().(Uint8Array)), nil
	}
	if v.Type() == objectType {
		if v.IsNil() {
			return append(dst, "null"...), nil
		}
		return appendObject(dst, v.Interface().(*Object))
	}
	if o, ok := v.Interface().(optional); ok {
		if o.undefined() {
			return append(dst, "null"...), nil
		}
		return appendValue(dst, reflect.ValueOf(o.defined()))
	}
	switch v.Kind() {
	case reflect.Interface, reflect.Pointer:
		if v.IsNil() {
			return append(dst, "null"...), nil
		}
		return appendValue(dst, v.Elem())
	case reflect.Bool:
		if v.Bool() {
			return append(dst, "true"...), nil
		}
		return append(dst, "false"...), nil
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return appendNumber(dst, float64(v.Int())), nil
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return appendNumber(dst, float64(v.Uint())), nil
	case reflect.Float32, reflect.Float64:
		return appendNumber(dst, v.Float()), nil
	case reflect.String:
		return AppendString(dst, v.String()), nil
	case reflect.Slice, reflect.Array:
		return appendList(dst, v)
	case reflect.Struct:
		return appendStruct(dst, v)
	}
	return nil, fmt.Errorf("jsjson: cannot encode %s", v.Type())
}

func appendObject(dst []byte, object *Object) ([]byte, error) {
	dst = append(dst, '{')
	wrote := false
	for _, key := range object.Keys() {
		item, _ := object.Get(key)
		if o, isOptional := item.(optional); isOptional && o.undefined() {
			continue
		}
		if wrote {
			dst = append(dst, ',')
		}
		wrote = true
		dst = append(AppendString(dst, key), ':')
		var err error
		if dst, err = appendValue(dst, reflect.ValueOf(item)); err != nil {
			return nil, err
		}
	}
	return append(dst, '}'), nil
}

func appendUint8Array(dst []byte, bytes Uint8Array) []byte {
	dst = append(dst, '{')
	for i, b := range bytes {
		if i > 0 {
			dst = append(dst, ',')
		}
		dst = append(dst, '"')
		dst = strconv.AppendInt(dst, int64(i), 10)
		dst = append(dst, '"', ':')
		dst = strconv.AppendInt(dst, int64(b), 10)
	}
	return append(dst, '}')
}

func appendList(dst []byte, v reflect.Value) ([]byte, error) {
	dst = append(dst, '[')
	for i := range v.Len() {
		if i > 0 {
			dst = append(dst, ',')
		}
		var err error
		if dst, err = appendValue(dst, v.Index(i)); err != nil {
			return nil, err
		}
	}
	return append(dst, ']'), nil
}

func appendStruct(dst []byte, v reflect.Value) ([]byte, error) {
	dst = append(dst, '{')
	dst, _, err := appendFields(dst, v, true)
	if err != nil {
		return nil, err
	}
	return append(dst, '}'), nil
}

func appendFields(dst []byte, v reflect.Value, first bool) ([]byte, bool, error) {
	for i := range v.NumField() {
		field := v.Type().Field(i)
		if spread(field) {
			embedded := v.Field(i)
			if embedded.Kind() == reflect.Pointer {
				if embedded.IsNil() {
					continue
				}
				embedded = embedded.Elem()
			}
			var err error
			if dst, first, err = appendFields(dst, embedded, first); err != nil {
				return nil, false, err
			}
			continue
		}
		name, ok := fieldName(field)
		if !ok {
			continue
		}
		value := v.Field(i)
		if o, isOptional := value.Interface().(optional); isOptional && o.undefined() {
			continue
		}
		if !first {
			dst = append(dst, ',')
		}
		first = false
		dst = append(AppendString(dst, name), ':')
		var err error
		if dst, err = appendValue(dst, value); err != nil {
			return nil, false, err
		}
	}
	return dst, first, nil
}

func spread(field reflect.StructField) bool {
	_, tagged := field.Tag.Lookup("json")
	kind := field.Type.Kind()
	if kind == reflect.Pointer {
		kind = field.Type.Elem().Kind()
	}
	return field.Anonymous && !tagged && kind == reflect.Struct
}

func fieldName(field reflect.StructField) (string, bool) {
	if !field.IsExported() {
		return "", false
	}
	tag, ok := field.Tag.Lookup("json")
	if !ok || tag == "-" {
		return "", false
	}
	name, _, _ := strings.Cut(tag, ",")
	return name, name != ""
}

const hexDigit = "0123456789abcdef"

func AppendString(dst []byte, s string) []byte {
	dst = append(dst, '"')
	for i := 0; i < len(s); {
		r, size := jsstring.DecodeRune(s[i:])
		switch {
		case r == '"':
			dst = append(dst, '\\', '"')
		case r == '\\':
			dst = append(dst, '\\', '\\')
		case r == '\b':
			dst = append(dst, '\\', 'b')
		case r == '\f':
			dst = append(dst, '\\', 'f')
		case r == '\n':
			dst = append(dst, '\\', 'n')
		case r == '\r':
			dst = append(dst, '\\', 'r')
		case r == '\t':
			dst = append(dst, '\\', 't')
		case r < 0x20 || (r >= 0xD800 && r <= 0xDFFF):
			dst = append(dst, '\\', 'u', hexDigit[r>>12&0xF], hexDigit[r>>8&0xF], hexDigit[r>>4&0xF], hexDigit[r&0xF])
		case size == 1 && r == '\uFFFD':
			dst = append(dst, "\uFFFD"...)
		default:
			dst = append(dst, s[i:i+size]...)
		}
		i += size
	}
	return append(dst, '"')
}
