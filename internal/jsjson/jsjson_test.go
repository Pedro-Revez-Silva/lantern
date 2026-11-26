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
	Uint8 []struct {
		Bytes    []int  `json:"bytes"`
		JS       string `json:"js"`
		InObject string `json:"inObject"`
	} `json:"uint8"`
	Undefined []struct {
		Name string `json:"name"`
		JS   string `json:"js"`
	} `json:"undefined"`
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

type labelled struct {
	Label any `json:"label"`
	After int `json:"after"`
}

func TestUint8ArraysMatchJSONStringify(t *testing.T) {
	cases := loadCases(t).Uint8
	if len(cases) == 0 {
		t.Fatal("no Uint8Array cases")
	}
	for _, c := range cases {
		bytes := make(Uint8Array, len(c.Bytes))
		for i, b := range c.Bytes {
			bytes[i] = byte(b)
		}
		alone, _ := Marshal(bytes)
		inside, _ := Marshal(labelled{Label: bytes, After: 1})
		if string(alone) != c.JS || string(inside) != c.InObject {
			t.Errorf("%v: got %s and %s, Node wrote %s and %s", c.Bytes, alone, inside, c.JS, c.InObject)
		}
	}
}

func TestUndefinedMatchesJSONStringify(t *testing.T) {
	unset := Optional[int]{}
	build := map[string]func() any{
		"object property": func() any {
			object := NewObject()
			object.Set("a", unset)
			object.Set("b", 1.0)
			object.Set("c", unset)
			return object
		},
		"only property": func() any {
			object := NewObject()
			object.Set("a", unset)
			return object
		},
		"array element": func() any { return []any{unset, 1.0, unset} },
		"nested": func() any {
			inner := NewObject()
			inner.Set("x", unset)
			inner.Set("y", 2.0)
			outer := NewObject()
			outer.Set("list", []any{unset, inner})
			outer.Set("z", unset)
			return outer
		},
	}
	cases := loadCases(t).Undefined
	if len(cases) != len(build) {
		t.Fatalf("%d Node cases for %d Go builders", len(cases), len(build))
	}
	for _, c := range cases {
		got, err := Marshal(build[c.Name]())
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != c.JS {
			t.Errorf("%s: got %s, Node wrote %s", c.Name, got, c.JS)
		}
	}
}

type unexportedPart struct {
	Visible string        `json:"visible"`
	Later   Optional[int] `json:"later"`
	Set     Optional[int] `json:"set"`
	Dynamic any           `json:"dynamic"`
	Bytes   Uint8Array    `json:"bytes"`
	List    []any         `json:"list"`
	secret  string
}

type withUnexportedPart struct {
	unexportedPart
	After bool `json:"after"`
}

func TestEmbeddedUnexportedStructsSpreadTheirExportedFields(t *testing.T) {
	object := NewObject()
	object.Set("k", 1.0)
	value := withUnexportedPart{
		unexportedPart: unexportedPart{Visible: "v", Set: Some(2), Dynamic: object, Bytes: Uint8Array{7}, List: []any{Optional[int]{}, "x"}, secret: "no"},
		After:          true,
	}
	for _, candidate := range []any{value, &value} {
		got, err := Marshal(candidate)
		if err != nil {
			t.Fatal(err)
		}
		if want := `{"visible":"v","set":2,"dynamic":{"k":1},"bytes":{"0":7},"list":[null,"x"],"after":true}`; string(got) != want {
			t.Fatalf("got  %s\nwant %s", got, want)
		}
	}
}

type withUnexportedPointer struct {
	*unexportedPart
	After bool `json:"after"`
}

func TestEmbeddedStructPointersSpreadLikeTheirStructs(t *testing.T) {
	got, err := Marshal(withUnexportedPointer{unexportedPart: &unexportedPart{Visible: "v"}, After: true})
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"visible":"v","dynamic":null,"bytes":{},"list":[],"after":true}`; string(got) != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
	got, err = Marshal(withUnexportedPointer{After: true})
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"after":true}`; string(got) != want {
		t.Fatalf("a nil embedded pointer: got %s, want %s", got, want)
	}
}
