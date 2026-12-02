package jsstring

import (
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
)

var (
	decimalLiteral = regexp.MustCompile(`^[+-]?(?:(?:[0-9]+(?:\.[0-9]*)?)|(?:\.[0-9]+))(?:[eE][+-]?[0-9]+)?$`)
	radixLiteral   = regexp.MustCompile(`^0([xXoObB])([0-9a-fA-F]+)$`)
)

func ToNumber(text string) float64 {
	text = Trim(text)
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
		parsed, ok := new(big.Int).SetString(match[2], base)
		if !ok {
			return math.NaN()
		}
		number, _ := parsed.Float64()
		return number
	}
	if !decimalLiteral.MatchString(text) {
		return math.NaN()
	}
	parsed, _ := strconv.ParseFloat(text, 64)
	return parsed
}
