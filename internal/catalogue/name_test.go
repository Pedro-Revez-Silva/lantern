package catalogue

import (
	"encoding/json"
	"os"
	"testing"
	"unicode/utf8"

	"lantern/internal/jsstring"
)

func TestNameKeysMatchNode(t *testing.T) {
	raw, err := os.ReadFile("testdata/node-name-keys.json")
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Unicode    string `json:"unicode"`
		CodePoints []struct {
			CP  rune     `json:"cp"`
			Key []uint16 `json:"key"`
		} `json:"codePoints"`
		Sequences []struct {
			Input []uint16 `json:"input"`
			Key   []uint16 `json:"key"`
		} `json:"sequences"`
	}
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	if data.Unicode != nameUnicode || len(data.CodePoints) < 20000 || len(data.Sequences) < 3000 {
		t.Fatalf("case file for Unicode %s with %d code points; the table is for %s", data.Unicode, len(data.CodePoints), nameUnicode)
	}
	listed := map[rune]bool{}
	for _, c := range data.CodePoints {
		listed[c.CP] = true
		want := string(c.CP)
		if c.Key != nil {
			want = jsstring.FromUnits(c.Key)
		}
		if got := NameKey(string(c.CP)); got != want {
			t.Errorf("U+%04X: %q, Node %q", c.CP, got, want)
		}
	}
	for cp := rune(0); cp <= utf8.MaxRune; cp++ {
		if listed[cp] || (cp >= 0xD800 && cp <= 0xDFFF) {
			continue
		}
		if got := NameKey(string(cp)); got != string(cp) {
			t.Errorf("U+%04X: Node leaves it unchanged, Go gives %q", cp, got)
		}
	}
	for i, c := range data.Sequences {
		input, want := jsstring.FromUnits(c.Input), jsstring.FromUnits(c.Key)
		if got := NameKey(input); got != want {
			t.Errorf("sequence %d (%d units): %q, Node %q", i, len(c.Input), got, want)
		}
	}
}

func TestNamesCompareInUTF16Order(t *testing.T) {
	if CompareNames("\U0001F600", "�") >= 0 {
		t.Fatal("an astral character must sort before U+FFFD in UTF-16 order")
	}
	if CompareNames("Éclair", "eclair") <= 0 || CompareNames("Eclair", "eclair") >= 0 || CompareNames("Same", "Same") != 0 {
		t.Fatal("equal keys must fall back to the names in UTF-16 order")
	}
}

func TestTheLatinShortcutMatchesFullDecomposition(t *testing.T) {
	var runes []rune
	for r := range latinBases {
		runes = append(runes, r)
	}
	runes = append(runes, 'a', ' ', 'Z')
	for _, a := range runes {
		for _, b := range runes {
			name := string([]rune{a, b})
			fast, ok := latinKey(name)
			if !ok {
				t.Fatalf("%q has no shortcut", name)
			}
			if slow := withoutMarks(decompose(name)); fast != slow {
				t.Fatalf("%q: shortcut %q, full decomposition %q", name, fast, slow)
			}
		}
	}
}
