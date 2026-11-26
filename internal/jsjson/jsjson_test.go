package jsjson

import (
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"os"
	"testing"

	"lantern/internal/jsstring"
)

type nodeCases struct {
	Node    string `json:"node"`
	Numbers []struct {
		Bits string `json:"bits"`
		JS   string `json:"js"`
	} `json:"numbers"`
	Strings []struct {
		Units []uint16 `json:"units"`
		JS    string   `json:"js"`
	} `json:"strings"`
	Roundtrip []struct {
		Text  string  `json:"text"`
		JS    *string `json:"js"`
		Error bool    `json:"error"`
	} `json:"roundtrip"`
	Spread []struct {
		Text string `json:"text"`
		JS   string `json:"js"`
	} `json:"spread"`
}

func loadCases(t *testing.T) nodeCases {
	t.Helper()
	raw, err := os.ReadFile("testdata/node-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases nodeCases
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Numbers) == 0 || len(cases.Strings) == 0 || len(cases.Roundtrip) == 0 {
		t.Fatal("the Node case file is empty")
	}
	return cases
}

func TestNumbersMatchJSONStringify(t *testing.T) {
	for _, c := range loadCases(t).Numbers {
		raw, err := hex.DecodeString(c.Bits)
		if err != nil {
			t.Fatal(err)
		}
		value := math.Float64frombits(binary.BigEndian.Uint64(raw))
		got, err := Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != c.JS {
			t.Errorf("%v (bits %s): got %s, Node wrote %s", value, c.Bits, got, c.JS)
		}
	}
}

func TestStringsMatchJSONStringify(t *testing.T) {
	for _, c := range loadCases(t).Strings {
		got, err := Marshal(jsstring.FromUnits(c.Units))
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != c.JS {
			t.Errorf("units %x: got %s, Node wrote %s", c.Units, got, c.JS)
		}
	}
}

func TestParseThenStringifyMatchesNode(t *testing.T) {
	for _, c := range loadCases(t).Roundtrip {
		value, err := Parse(c.Text)
		if c.Error {
			if err == nil {
				t.Errorf("%q: Node's JSON.parse rejects it, Parse accepted it", c.Text)
			}
			continue
		}
		if err != nil {
			t.Errorf("%q: %v", c.Text, err)
			continue
		}
		got, err := Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if c.JS == nil || string(got) != *c.JS {
			t.Errorf("%q: got %s, Node wrote %v", c.Text, got, *c.JS)
		}
	}
}

func TestSpreadMatchesObjectSpread(t *testing.T) {
	for _, c := range loadCases(t).Spread {
		source, err := Parse(c.Text)
		if err != nil {
			t.Fatal(err)
		}
		target := NewObject()
		Spread(target, source)
		target.Set("subtitleLanguage", "fr")
		target.Set("3", "three")
		got, err := Marshal(target)
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != c.JS {
			t.Errorf("{...%s}: got %s, Node wrote %s", c.Text, got, c.JS)
		}
	}
}

type inner struct {
	Name string `json:"name"`
}

type ordered struct {
	Zebra     int              `json:"zebra"`
	Apple     string           `json:"apple"`
	Missing   Optional[string] `json:"missing"`
	Present   Optional[*int]   `json:"present"`
	Null      *string          `json:"null"`
	Nested    inner            `json:"nested"`
	List      []inner          `json:"list"`
	Empty     []string         `json:"empty"`
	Dynamic   any              `json:"dynamic"`
	Ignored   string           `json:"-"`
	untagged  string
	Untagged2 string
}

func TestStructsKeepFieldOrderAndOmitOnlyUndefined(t *testing.T) {
	object := NewObject()
	object.Set("b", 1.0)
	object.Set("1", true)
	got, err := Marshal(ordered{
		Zebra:     14,
		Apple:     "<&>",
		Present:   Some[*int](nil),
		Nested:    inner{Name: "x"},
		List:      []inner{{Name: "a"}, {Name: "b"}},
		Dynamic:   object,
		Ignored:   "no",
		untagged:  "no",
		Untagged2: "no",
	})
	if err != nil {
		t.Fatal(err)
	}
	want := `{"zebra":14,"apple":"<&>","present":null,"null":null,"nested":{"name":"x"},"list":[{"name":"a"},{"name":"b"}],"empty":[],"dynamic":{"1":true,"b":1}}`
	if string(got) != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestMapsAreRefused(t *testing.T) {
	if _, err := Marshal(map[string]int{"a": 1}); err == nil {
		t.Fatal("a Go map has no defined key order and must be refused")
	}
}

func TestDuplicateKeysKeepTheirFirstPosition(t *testing.T) {
	value, err := Parse(`{"a":1,"b":2,"a":3}`)
	if err != nil {
		t.Fatal(err)
	}
	got, _ := Marshal(value)
	if string(got) != `{"a":3,"b":2}` {
		t.Fatalf("got %s", got)
	}
}

type Base struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type extended struct {
	Base
	Disabled bool `json:"disabled"`
}

func TestEmbeddedStructsSpreadTheirFieldsFirst(t *testing.T) {
	got, err := Marshal(extended{Base: Base{ID: "p", Name: "n"}, Disabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"id":"p","name":"n","disabled":true}` {
		t.Fatalf("got %s", got)
	}
}
