package jsunicode

import (
	"encoding/json"
	"os"
	"testing"
	"unicode/utf8"

	"lantern/internal/jsstring"
)

type codePoint struct {
	CP        rune     `json:"cp"`
	Key       []uint16 `json:"key"`
	NFD       []uint16 `json:"nfd"`
	NFDKey    []uint16 `json:"nfdKey"`
	Cased     bool     `json:"cased"`
	Ignorable bool     `json:"ignorable"`
	Deferred  bool     `json:"deferred"`
}

func load(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(err)
	}
}

func textOr(units []uint16, fallback string) string {
	if units == nil {
		return fallback
	}
	return jsstring.FromUnits(units)
}

func sigmaProbes(c string) (bool, bool) {
	lower := ToLower(c)
	return ToLower("AΣ"+c) == "aσ"+lower, ToLower("A"+c+"Σ") == "a"+lower+"ς"
}

func TestEveryCodePointMatchesNode(t *testing.T) {
	var data struct {
		About struct {
			Unicode string `json:"unicode"`
		} `json:"about"`
		CodePoints []codePoint `json:"codePoints"`
	}
	load(t, "testdata/node-codepoints.json", &data)
	if data.About.Unicode != NodeUnicode || len(data.CodePoints) < 20000 {
		t.Fatalf("case file for Unicode %s with %d code points; the table is for %s", data.About.Unicode, len(data.CodePoints), NodeUnicode)
	}
	listed := map[rune]bool{}
	for _, c := range data.CodePoints {
		listed[c.CP] = true
		text := string(c.CP)
		if Deferred(text) != c.Deferred {
			t.Errorf("U+%04X: deferred %v, want %v", c.CP, Deferred(text), c.Deferred)
		}
		if c.Deferred {
			continue
		}
		if got, want := UsernameKey(text), textOr(c.Key, text); got != want {
			t.Errorf("U+%04X: key %q, Node %q", c.CP, got, want)
		}
		if gotCased, gotIgnorable := sigmaProbes(text); gotCased != c.Cased || gotIgnorable != c.Ignorable {
			t.Errorf("U+%04X: final sigma probes %v %v, Node %v %v", c.CP, gotCased, gotIgnorable, c.Cased, c.Ignorable)
		}
		if c.NFD != nil && !Deferred(textOr(c.NFD, "")) {
			if got, want := UsernameKey(textOr(c.NFD, "")), textOr(c.NFDKey, ""); got != want {
				t.Errorf("U+%04X decomposed: key %q, Node %q", c.CP, got, want)
			}
		}
	}
	for cp := rune(0); cp <= utf8.MaxRune; cp++ {
		if listed[cp] || (cp >= 0xD800 && cp <= 0xDFFF) {
			continue
		}
		text := string(cp)
		if UsernameKey(text) != text || Deferred(text) {
			t.Errorf("U+%04X: Node leaves it unchanged, Go gives %q", cp, UsernameKey(text))
		}
		if gotCased, gotIgnorable := sigmaProbes(text); gotCased || gotIgnorable {
			t.Errorf("U+%04X: Node treats it as neither cased nor case-ignorable", cp)
		}
	}
}

func TestSequencesMatchNode(t *testing.T) {
	var data struct {
		Unicode string `json:"unicode"`
		Cases   []struct {
			Kind  string   `json:"kind"`
			Input []uint16 `json:"input"`
			Key   []uint16 `json:"key"`
		} `json:"cases"`
	}
	load(t, "testdata/node-sequences.json", &data)
	if data.Unicode != NodeUnicode {
		t.Fatalf("sequences from Unicode %s; the table is for %s", data.Unicode, NodeUnicode)
	}
	kinds := map[string]int{}
	deferredCount := 0
	for i, c := range data.Cases {
		input := jsstring.FromUnits(c.Input)
		if Deferred(input) {
			deferredCount++
			continue
		}
		kinds[c.Kind]++
		if got, want := UsernameKey(input), jsstring.FromUnits(c.Key); got != want {
			t.Errorf("case %d (%s, %d units): Go %q, Node %q", i, c.Kind, len(c.Input), got, want)
		}
	}
	for _, kind := range []string{"compatibility", "combining", "hangul", "normalised", "surrogates", "casing", "whitespace", "random"} {
		if kinds[kind] == 0 {
			t.Errorf("no %s case was checked", kind)
		}
	}
	if deferredCount == 0 || deferredCount > len(data.Cases)/4 {
		t.Errorf("%d of %d cases deferred", deferredCount, len(data.Cases))
	}
}

func TestToUpperFollowsNodes17Mapping(t *testing.T) {
	for in, want := range map[string]string{"eng": "ENG", "straße": "STRASSE", "ǆ": "Ǆ", "ﬀ": "FF", "ŉ": "ʼN", "ΐ": "\u0399\u0308\u0301", "ı": "I", "ǰ": "J̌", "ⓐ": "Ⓐ", "𐐨": "𐐀", "ß-x": "SS-X"} {
		if got := ToUpper(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
	if len(upperTable) != 1580 {
		t.Fatalf("the table has %d entries; Node 24.22.3 with Unicode 17.0 has 1580", len(upperTable))
	}
}

func TestToUpperKeepsLoneSurrogatesAsNodeDoes(t *testing.T) {
	for _, units := range [][]uint16{{0x61, 0xD800}, {0xDC00, 0x63, 0x0327}, {0x77, 0xD800, 0x6B}} {
		upper := make([]uint16, len(units))
		for i, u := range units {
			upper[i] = u
			if u >= 'a' && u <= 'z' {
				upper[i] = u - 32
			}
		}
		if got, want := ToUpper(jsstring.FromUnits(units)), jsstring.FromUnits(upper); got != want {
			t.Errorf("%x: %x, Node %x", units, jsstring.Units(got), upper)
		}
	}
}

func TestEveryDeferredCharactersKeyStillNeedsADeferredCharacter(t *testing.T) {
	var data struct {
		CodePoints []codePoint `json:"codePoints"`
	}
	load(t, "testdata/node-codepoints.json", &data)
	checked := 0
	for _, c := range data.CodePoints {
		if !c.Deferred {
			continue
		}
		checked++
		key := textOr(c.Key, string(c.CP))
		if !Deferred(key) {
			t.Errorf("U+%04X: Node's key %q has no deferred character, so a native spelling could reach the account a handed-over spelling counts in Node", c.CP, key)
		}
	}
	if checked < 50 {
		t.Fatalf("only %d deferred code points checked", checked)
	}
}
