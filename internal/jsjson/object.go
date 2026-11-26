package jsjson

import (
	"slices"
	"strconv"

	"lantern/internal/jsstring"
)

type Object struct {
	indices []uint32
	names   []string
	values  map[string]any
}

func NewObject() *Object {
	return &Object{values: map[string]any{}}
}

func (o *Object) Set(key string, value any) {
	if _, exists := o.values[key]; !exists {
		if index, ok := arrayIndex(key); ok {
			position, _ := slices.BinarySearch(o.indices, index)
			o.indices = slices.Insert(o.indices, position, index)
		} else {
			o.names = append(o.names, key)
		}
	}
	o.values[key] = value
}

func (o *Object) Get(key string) (any, bool) {
	value, ok := o.values[key]
	return value, ok
}

func (o *Object) Len() int {
	return len(o.values)
}

func (o *Object) Keys() []string {
	keys := make([]string, 0, len(o.values))
	for _, index := range o.indices {
		keys = append(keys, strconv.FormatUint(uint64(index), 10))
	}
	return append(keys, o.names...)
}

func arrayIndex(key string) (uint32, bool) {
	if key == "" || len(key) > 10 || (len(key) > 1 && key[0] == '0') {
		return 0, false
	}
	for i := 0; i < len(key); i++ {
		if key[i] < '0' || key[i] > '9' {
			return 0, false
		}
	}
	value, err := strconv.ParseUint(key, 10, 64)
	if err != nil || value > 4294967294 {
		return 0, false
	}
	return uint32(value), true
}

func Spread(target *Object, source any) {
	switch value := source.(type) {
	case *Object:
		for _, key := range value.Keys() {
			item, _ := value.Get(key)
			target.Set(key, item)
		}
	case []any:
		for i, item := range value {
			target.Set(strconv.Itoa(i), item)
		}
	case string:
		for i, unit := range jsstring.Units(value) {
			target.Set(strconv.Itoa(i), jsstring.FromUnits([]uint16{unit}))
		}
	}
}
