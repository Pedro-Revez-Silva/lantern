package jsdate

import (
	"encoding/json"
	"os"
	"testing"
)

func TestParseMatchesNodeOnTheTimestampFamily(t *testing.T) {
	var cases [][2]any
	for _, name := range []string{"testdata/parse.json", "testdata/parse-extra.json"} {
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		var more [][2]any
		if err := json.Unmarshal(raw, &more); err != nil {
			t.Fatal(err)
		}
		cases = append(cases, more...)
	}
	failures, known := 0, 0
	for _, c := range cases {
		text := c[0].(string)
		if !Known(text) {
			if _, ok := Parse(text); ok {
				t.Errorf("Parse(%q) answers for a string outside the family", text)
			}
			continue
		}
		known++
		got, ok := Parse(text)
		want, valid := c[1].(float64)
		if ok != valid || (ok && got != want) {
			failures++
			if failures < 20 {
				t.Errorf("Parse(%q) = %v, %v; Node gives %v", text, got, ok, c[1])
			}
		}
	}
	if known < 33000 {
		t.Fatalf("only %d Node cases fall in the family", known)
	}
	if failures > 0 {
		t.Errorf("%d of %d cases differ", failures, len(cases))
	}
}

func TestISOStringMatchesNode(t *testing.T) {
	cases := map[float64]string{
		0:               "1970-01-01T00:00:00.000Z",
		-1:              "1969-12-31T23:59:59.999Z",
		1.5:             "1970-01-01T00:00:00.001Z",
		-0.5:            "1970-01-01T00:00:00.000Z",
		8.64e15:         "+275760-09-13T00:00:00.000Z",
		-8.64e15:        "-271821-04-20T00:00:00.000Z",
		-62167219200000: "0000-01-01T00:00:00.000Z",
		-62198755200000: "-000001-01-01T00:00:00.000Z",
		253402300800000: "+010000-01-01T00:00:00.000Z",
		1709251200000:   "2024-03-01T00:00:00.000Z",
	}
	for instant, want := range cases {
		got, err := ISOString(instant)
		if err != nil || got != want {
			t.Errorf("ISOString(%v) = %q, %v; want %q", instant, got, err, want)
		}
	}
	if _, err := ISOString(1e16); err == nil {
		t.Error("an instant beyond the Date range formats; Node throws a RangeError")
	}
}

func TestZonedSQLiteTimestampMatchesNodeDateParse(t *testing.T) {
	for input, want := range map[string]string{
		"2024-12-01 23:59:59.1234567Z":      "2024-12-01T23:59:59.123Z",
		"2024-12-01 23:59:59.1234567-0530":  "2024-12-02T05:29:59.123Z",
		"2024-12-01 23:59:59.1234567-05:30": "2024-12-02T05:29:59.123Z",
		"2024-12-01 24:00:00.0000007Z":      "2024-12-02T00:00:00.000Z",
		"0001-04-01 23:59:59.999999-01:00":  "2001-01-05T00:59:59.999Z",
		"0001-01-01 01:00:00+00:00":         "2001-01-01T01:00:00.000Z",
	} {
		ms, known := Parse(input)
		value, err := ISOString(ms)
		if !known || err != nil || value != want {
			t.Errorf("%s = %s (%v, %v), want %s", input, value, known, err, want)
		}
	}
}
