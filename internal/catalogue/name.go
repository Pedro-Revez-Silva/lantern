package catalogue

import (
	"slices"

	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/nameorder"
)

func compareUnits(a, b string) int {
	return slices.Compare(jsstring.Units(a), jsstring.Units(b))
}

type sortName struct {
	name string
	key  []uint16
}

type nameKeys map[string]sortName

func (k nameKeys) of(name string) sortName {
	if known, ok := k[name]; ok {
		return known
	}
	computed := sortName{name: name, key: jsstring.Units(nameorder.NameKey(name))}
	k[name] = computed
	return computed
}

func (k nameKeys) compare(a, b string) int {
	return compareSortNames(k.of(a), k.of(b))
}

func LibraryNameKey(name string) string {
	return jsunicode.ToLower(name)
}
