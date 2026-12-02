package jsdate

import (
	"testing"
	"time"
)

func TestSourceTimestampMatchesNodeDateParse(t *testing.T) {
	localAt := func(month time.Month, day, hour, minute, second int) string {
		return time.Date(2024, month, day, hour, minute, second, 0, time.Local).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	for raw, expected := range map[string]string{
		"2024-06-02T03:04:05.1234567Z":  "2024-06-02T03:04:05.123Z",
		"2024-06-02T03:04:05+0100":      "2024-06-02T02:04:05.000Z",
		"2024-06-02t03:04:05z":          "2024-06-02T03:04:05.000Z",
		"2024-06-02T03:04:05":           localAt(time.June, 2, 3, 4, 5),
		"2024-06T03:04:05Z":             "2024-06-01T03:04:05.000Z",
		"2024T03:04:05Z":                "2024-01-01T03:04:05.000Z",
		"2024-06-02 03:04:05":           localAt(time.June, 2, 3, 4, 5),
		"2024-6-2 03:04:05":             localAt(time.June, 2, 3, 4, 5),
		"2024-06-02 03:004:05Z":         "2024-06-02T03:04:05.000Z",
		"2024-06-02 003:04:0005Z":       "2024-06-02T03:04:05.000Z",
		"2024-06-02 03:04:05 +0000 UTC": "2024-06-02T03:04:05.000Z",
		"2024-06-02 03:04:05 +0100 UTC": "2024-06-02T03:04:05.000Z",
		"2024-06-02 03:04:05 +0000 PST": "2024-06-02T11:04:05.000Z",
		"2024-06-02 03:04:05+01:00":     "2024-06-02T02:04:05.000Z",

		"2024-06-02 03:04:05 PST":           "2024-06-02T11:04:05.000Z",
		"2024-06-02 03:04:05 UTC":           "2024-06-02T03:04:05.000Z",
		"2024-06-02 ":                       localAt(time.June, 2, 0, 0, 0),
		"6/2/2024":                          localAt(time.June, 2, 0, 0, 0),
		"Jun 2, 2024":                       localAt(time.June, 2, 0, 0, 0),
		"Jun 2024":                          localAt(time.June, 1, 0, 0, 0),
		"2024-Jun-2":                        localAt(time.June, 2, 0, 0, 0),
		"Sun Jun 02 2024 03:04:05 GMT+0100": "2024-06-02T02:04:05.000Z",
		"0000-06-02":                        "0000-06-02T00:00:00.000Z",
		"+012345-06-02T03:04:05Z":           "+012345-06-02T03:04:05.000Z",
		"2024-06-02T03:04:05Z ":             "",
		"2024-06-02T24:00:00.0007Z":         "",
		"2024-06-02 03:04:05+1:90":          "",
		"2024-06-02 3::5":                   localAt(time.June, 2, 3, 0, 5),
		"2024-06-02 3: Z":                   "2024-06-02T03:00:00.000Z",
		"Jun2,2024":                         localAt(time.June, 2, 0, 0, 0),
		"2024Jun2":                          localAt(time.June, 2, 0, 0, 0),
		"2024-Jun--2":                       "",
		"2024----06--02":                    "",
	} {
		ms, valid := ParseSourceTimestamp(raw)
		if expected == "" {
			if valid {
				t.Errorf("accepted %q", raw)
			}
			continue
		}
		result, err := ISOString(ms)
		if !valid || err != nil || result != expected {
			t.Errorf("%q = %s, %v, %v; want %s", raw, result, valid, err, expected)
		}
	}
}
