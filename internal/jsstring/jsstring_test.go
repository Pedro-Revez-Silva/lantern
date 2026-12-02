package jsstring

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

type nodeCases struct {
	Decode []struct {
		Hex    string `json:"hex"`
		JS     string `json:"js"`
		SQLite string `json:"sqlite"`
	} `json:"decode"`
	Trim []struct {
		Units  []uint16 `json:"units"`
		JS     string   `json:"js"`
		Length int      `json:"length"`
	} `json:"trim"`
}

func loadCases(t *testing.T) nodeCases {
	t.Helper()
	raw, err := os.ReadFile("../jsjson/testdata/node-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases nodeCases
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Decode) == 0 || len(cases.Trim) == 0 {
		t.Fatal("the Node case file has no decode or trim cases")
	}
	return cases
}

func nodeString(t *testing.T, encoded string) string {
	t.Helper()
	var decoded string
	if err := json.Unmarshal([]byte(encoded), &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}

func TestDecodeMatchesTextDecoderAndNodeSQLite(t *testing.T) {
	for _, c := range loadCases(t).Decode {
		raw, err := hex.DecodeString(c.Hex)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := DecodeStrippingBOM(raw), nodeString(t, c.JS); got != want {
			t.Errorf("TextDecoder %s: got %q, Node decoded %q", c.Hex, got, want)
		}
		if got, want := Decode(raw), nodeString(t, c.SQLite); got != want {
			t.Errorf("node:sqlite %s: got %q, Node read %q", c.Hex, got, want)
		}
	}
}

func TestTrimMatchesStringTrim(t *testing.T) {
	for _, c := range loadCases(t).Trim {
		got := Trim(FromUnits(c.Units))
		if want := nodeString(t, c.JS); got != want {
			t.Errorf("units %x: got %q, Node trimmed to %q", c.Units, got, want)
		}
		if Length(got) != c.Length {
			t.Errorf("units %x: length %d, Node says %d", c.Units, Length(got), c.Length)
		}
	}
}

func TestUnitsRoundTripLoneSurrogates(t *testing.T) {
	for _, units := range [][]uint16{{0xD800}, {0xDFFF, 0x41}, {0xD83D, 0xDE00}, {0xD83D, 0xD83D, 0xDE00}, {}} {
		text := FromUnits(units)
		back := Units(text)
		if len(back) != len(units) {
			t.Fatalf("%x became %x", units, back)
		}
		for i := range units {
			if back[i] != units[i] {
				t.Fatalf("%x became %x", units, back)
			}
		}
		if Length(text) != len(units) {
			t.Fatalf("%x: length %d", units, Length(text))
		}
	}
}

func TestCodePointsCountsPairsOnceAndLoneSurrogatesOnce(t *testing.T) {
	cases := []struct {
		units []uint16
		want  int
	}{
		{[]uint16{0xD83D, 0xDE00}, 1},
		{[]uint16{0xD800, 0xD800}, 2},
		{[]uint16{0x65, 0x301}, 2},
		{[]uint16{0xD83D, 0xDE00, 0xD83D, 0xDE00, 0xD83D, 0xDE00}, 3},
	}
	for _, c := range cases {
		if got := CodePoints(FromUnits(c.units)); got != c.want {
			t.Errorf("%x: %d code points, want %d", c.units, got, c.want)
		}
	}
}

func TestToNumberRoundsRadixDigitsOnce(t *testing.T) {
	for _, raw := range []string{
		"0x1000000000000081",
		"0o100000000000000000201",
		"0b1000000000000000000000000000000000000000000000000000010000001",
	} {
		const want = float64(1152921504606847232)
		if got := ToNumber(raw); got != want {
			t.Errorf("Number(%q) = %.0f, want %.0f", raw, got, want)
		}
	}
}
