package jsurl

import (
	"bufio"
	"bytes"
	"compress/gzip"
	_ "embed"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"
	"sync"

	"lantern/internal/jsunicode"
)

//go:embed uts46.gz
var uts46Data []byte

type runeRange struct {
	first, last rune
	value       uint8
}

type idnaTable struct {
	properties []runeRange
	disallowed []runeRange
	mapping    map[rune]string
}

var uts46 = sync.OnceValue(func() idnaTable {
	data, err := gzip.NewReader(bytes.NewReader(uts46Data))
	if err != nil {
		panic(err)
	}
	defer data.Close()
	table := idnaTable{mapping: make(map[rune]string)}
	number := func(text string) int64 {
		n, err := strconv.ParseInt(text, 16, 32)
		if err != nil {
			panic(err)
		}
		return n
	}
	scanner := bufio.NewScanner(data)
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), "\t")
		first := rune(number(fields[1]))
		switch fields[0] {
		case "p":
			table.properties = append(table.properties, runeRange{first, rune(number(fields[2])), uint8(number(fields[3]))})
		case "d":
			table.disallowed = append(table.disallowed, runeRange{first, rune(number(fields[2])), 1})
		case "m":
			mapped, err := hex.DecodeString(fields[2])
			if err != nil {
				panic(err)
			}
			table.mapping[first] = string(mapped)
		}
	}
	if err := scanner.Err(); err != nil {
		panic(err)
	}
	return table
})

func rangeValue(ranges []runeRange, value rune) uint8 {
	i, found := slices.BinarySearchFunc(ranges, value, func(span runeRange, value rune) int {
		switch {
		case span.last < value:
			return -1
		case span.first > value:
			return 1
		}
		return 0
	})
	if !found {
		return 0
	}
	return ranges[i].value
}

func (table idnaTable) mapDomain(domain string) (string, bool) {
	var mapped strings.Builder
	for _, r := range domain {
		if r >= 'A' && r <= 'Z' {
			mapped.WriteRune(r + 'a' - 'A')
			continue
		}
		if mappedRune, ok := table.mapping[r]; ok {
			mapped.WriteString(mappedRune)
			continue
		}
		if rangeValue(table.disallowed, r) != 0 {
			return "", false
		}
		mapped.WriteRune(r)
	}
	return jsunicode.NFC(mapped.String()), true
}

const (
	_ = iota
	bidiRTL
	bidiArabicNumber
	bidiEuropeanNumber
	bidiMark
	bidiNeutral
)

const (
	joiningDual = 2 + iota
	joiningLeft
	joiningRight
	joiningTransparent
)

func (table idnaTable) labelProperties(label []rune) []uint8 {
	properties := make([]uint8, len(label))
	for i, r := range label {
		properties[i] = rangeValue(table.properties, r)
	}
	return properties
}

func (table idnaTable) validLabel(label []rune) bool {
	props := table.labelProperties(label)
	if props[0]&64 != 0 {
		return false
	}
	hasRTL := false
	for i, r := range label {
		direction := props[i] & 7
		hasRTL = hasRTL || direction == bidiRTL || direction == bidiArabicNumber
		if (r == 0x200c || r == 0x200d) && !validJoiner(props, i, r) {
			return false
		}
	}
	if !hasRTL {
		return true
	}
	if props[0]&7 != bidiRTL {
		return false
	}
	last := uint8(bidiRTL)
	var european, arabic bool
	for _, prop := range props {
		switch direction := prop & 7; direction {
		case bidiRTL, bidiArabicNumber, bidiEuropeanNumber, bidiNeutral:
			last = direction
			arabic = arabic || direction == bidiArabicNumber
			european = european || direction == bidiEuropeanNumber
		case bidiMark:
		default:
			return false
		}
	}
	return last != bidiNeutral && !(arabic && european)
}

func validJoiner(properties []uint8, at int, joiner rune) bool {
	if at > 0 && properties[at-1]&128 != 0 {
		return true
	}
	if joiner == 0x200d {
		return false
	}
	left := 0
	for i := at - 1; i >= 0; i-- {
		left = int(properties[i]>>3) & 7
		if left != joiningTransparent {
			break
		}
	}
	if left != joiningLeft && left != joiningDual {
		return false
	}
	for i := at + 1; i < len(properties); i++ {
		right := int(properties[i]>>3) & 7
		if right != joiningTransparent {
			return right == joiningRight || right == joiningDual
		}
	}
	return false
}

func nonASCII(r rune) bool {
	return r >= 128
}

func DomainToASCII(domain string) (string, bool) {
	if !strings.ContainsFunc(domain, nonASCII) {
		return strings.ToLower(domain), true
	}
	if len(domain) > 16384 {
		return "", false
	}
	table := uts46()
	mapped, ok := table.mapDomain(domain)
	if !ok {
		return "", false
	}
	labels := strings.Split(mapped, ".")
	for i, label := range labels {
		var runes []rune
		switch {
		case strings.HasPrefix(label, "xn--"):
			runes, ok = decodePunycode(label[4:])
			decoded := string(runes)
			stable, valid := table.mapDomain(decoded)
			if !ok || !valid || stable != decoded || !strings.ContainsFunc(decoded, nonASCII) || strings.ContainsRune(decoded, '.') {
				return "", false
			}
		case strings.ContainsFunc(label, nonASCII):
			runes = []rune(label)
		default:
			continue
		}
		if !table.validLabel(runes) {
			return "", false
		}
		labels[i] = "xn--" + encodePunycode(runes)
	}
	return strings.Join(labels, "."), true
}
