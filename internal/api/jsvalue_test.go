package api

import (
	"math"
	"testing"

	"lantern/internal/jsjson"
)

func TestJSONNumberCoercionMatchesNode(t *testing.T) {
	tests := []struct {
		json string
		want float64
	}{
		{`null`, 0},
		{`false`, 0},
		{`true`, 1},
		{`0`, 0},
		{`-0`, math.Copysign(0, -1)},
		{`719.5`, 719.5},
		{`720`, 720},
		{`720.5`, 720.5},
		{`1e400`, math.Inf(1)},
		{`"719.5"`, 719.5},
		{`"720"`, 720},
		{`"720.5"`, 720.5},
		{`" 0x2d0 "`, 720},
		{`"bad"`, math.NaN()},
		{`""`, 0},
		{`[]`, 0},
		{`[null]`, 0},
		{`[-0]`, 0},
		{`["-0"]`, math.Copysign(0, -1)},
		{`[1080]`, 1080},
		{`[[60]]`, 60},
		{`[[]]`, 0},
		{`[" 0x2d0 "]`, 720},
		{`[1e400]`, math.Inf(1)},
		{`[true]`, math.NaN()},
		{`[false]`, math.NaN()},
		{`[null,null]`, math.NaN()},
		{`[6,0]`, math.NaN()},
		{`{}`, math.NaN()},
		{`{"valueOf":0}`, math.NaN()},
		{`[{}]`, math.NaN()},
	}
	for _, tt := range tests {
		value, err := jsjson.Parse(tt.json)
		if err != nil {
			t.Fatal(err)
		}
		got, err := NumberChecked(value)
		if err != nil || math.Float64bits(got) != math.Float64bits(tt.want) && !(math.IsNaN(got) && math.IsNaN(tt.want)) {
			t.Errorf("Number(%s) = %g, %v, want %g", tt.json, got, err, tt.want)
		}
	}
	for _, raw := range []string{`{"toString":null}`, `[{"toString":42}]`} {
		value, err := jsjson.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := NumberChecked(value); err == nil || !math.IsNaN(got) {
			t.Errorf("Number(%s) = %g, %v, want a coercion error", raw, got, err)
		}
	}
}

func TestMathRoundUsesNodeNumberSemantics(t *testing.T) {
	tests := []struct {
		input, want float64
	}{
		{0, 0},
		{-0.5, math.Copysign(0, -1)},
		{math.Nextafter(0.5, 0), 0},
		{1.5, 2},
		{-1.5, -1},
		{4503599627370497, 4503599627370497},
		{-4503599627370497, -4503599627370497},
		{1<<53 - 1, 1<<53 - 1},
		{1 << 53, 1 << 53},
		{1e308, 1e308},
		{math.Inf(1), math.Inf(1)},
		{math.Inf(-1), math.Inf(-1)},
		{math.NaN(), math.NaN()},
	}
	for _, tt := range tests {
		got := MathRound(tt.input)
		if math.Float64bits(got) != math.Float64bits(tt.want) && !(math.IsNaN(got) && math.IsNaN(tt.want)) {
			t.Errorf("round(%g) = %g, want %g", tt.input, got, tt.want)
		}
	}
}

func TestStoredNumericArithmeticMatchesNode(t *testing.T) {
	const now = 1800000000000
	tests := []struct {
		value                     any
		number, cutoff, increment float64
	}{
		{float64(0), 0, now, 1},
		{float64(-1), -1, now + 86400000, 0},
		{float64(0.5), 0.5, now - 43200000, 1.5},
		{float64(1<<53 - 1), 1<<53 - 1, -7.7822201560782158e23, 1 << 53},
		{float64(1 << 53), 1 << 53, -7.7822201560782171e23, 1 << 53},
		{1e308, 1e308, math.Inf(-1), 1e308},
		{math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(1)},
		{math.Inf(-1), math.Inf(-1), math.Inf(1), math.Inf(-1)},
		{math.NaN(), math.NaN(), math.NaN(), math.NaN()},
		{"0x1", 1, now - 86400000, 17},
		{"", 0, now, 1},
		{nil, 0, now, 1},
	}
	for _, tt := range tests {
		n := Number(tt.value)
		cutoff := RetentionCutoff(now, n)
		incremented := Number(AddNumber(tt.value, 1))
		for _, check := range []struct {
			name      string
			got, want float64
		}{{"number", n, tt.number}, {"cutoff", cutoff, tt.cutoff}, {"increment", incremented, tt.increment}} {
			if check.got != check.want && !(math.IsNaN(check.got) && math.IsNaN(check.want)) {
				t.Errorf("%s(%v) = %.17g, want %.17g", check.name, tt.value, check.got, check.want)
			}
		}
	}
}
