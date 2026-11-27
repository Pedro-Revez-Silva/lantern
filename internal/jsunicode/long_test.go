package jsunicode

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"testing"

	"lantern/internal/jsstring"
)

type longCase struct {
	Kind  string   `json:"kind"`
	Input []uint16 `json:"input"`
	NFC   []uint16 `json:"nfc"`
	NFD   []uint16 `json:"nfd"`
	NFKC  []uint16 `json:"nfkc"`
	NFKD  []uint16 `json:"nfkd"`
	Key   []uint16 `json:"key"`
	Lower []uint16 `json:"lower"`
	Upper []uint16 `json:"upper"`
}

func longCases(t *testing.T) []longCase {
	t.Helper()
	file, err := os.Open("testdata/node-long-sequences.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	unzipped, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Node    string     `json:"node"`
		Unicode string     `json:"unicode"`
		Cases   []longCase `json:"cases"`
	}
	if err := json.NewDecoder(unzipped).Decode(&data); err != nil {
		t.Fatal(err)
	}
	if data.Node != "v24.22.3" || data.Unicode != NodeUnicode || len(data.Cases) < 3000 {
		t.Fatalf("cases from Node %s, Unicode %s, %d cases", data.Node, data.Unicode, len(data.Cases))
	}
	return data.Cases
}

func TestLongNonStarterRunsNormaliseAsNodeDoes(t *testing.T) {
	kinds := map[string]int{}
	for i, c := range longCases(t) {
		input := jsstring.FromUnits(c.Input)
		if Deferred(input) {
			continue
		}
		kinds[c.Kind]++
		for _, check := range []struct {
			name string
			got  string
			want []uint16
		}{
			{"NFC", NFC(input), c.NFC},
			{"NFD", NFD(input), c.NFD},
			{"NFKC", NFKC(input), c.NFKC},
			{"NFKD", NFKD(input), c.NFKD},
			{"username key", UsernameKey(input), c.Key},
			{"toLowerCase", ToLower(input), c.Lower},
			{"toUpperCase", ToUpper(input), c.Upper},
		} {
			if want := jsstring.FromUnits(check.want); check.got != want {
				t.Errorf("case %d (%s, %d units): %s differs from Node", i, c.Kind, len(c.Input), check.name)
			}
		}
	}
	for _, kind := range []string{"long-run", "long-mixed", "reorder-compose", "buffer", "sigma", "surrogates", "upper", "whitespace", "maximum", "random"} {
		if kinds[kind] == 0 {
			t.Errorf("no %s case was checked", kind)
		}
	}
}

func TestAThirtyOneMarkUsernameKeepsNodesKeyWithoutAJoiner(t *testing.T) {
	input := "a" + string(make([]rune, 0))
	for range 31 {
		input += "́"
	}
	key := UsernameKey(input)
	for _, r := range key {
		if r == 0x034F {
			t.Fatal("the key carries a combining grapheme joiner Node never inserts")
		}
	}
	if len([]rune(key)) != 31 {
		t.Fatalf("%d code points; Node composes the first mark and keeps 30", len([]rune(key)))
	}
}
