package routes

import (
	"fmt"
	"strings"
	"testing"

	"lantern/internal/jsjson"
)

func TestHistorySourceTimeMatchesJellyfinPrecision(t *testing.T) {
	for timestamp, expected := range map[string]string{
		"2025-03-02T10:20:30.1234567+01:00": "2025-03-02T09:20:30.123Z",
		"2024-02-29T23:59:59-05:30":         "2024-03-01T05:29:59.000Z",
		"2025-02-29T23:59:59Z":              "",
		"2025-03-02T10:20:30.12345678Z":     "",
		"2025-03-02T10:20:30":               "",
		"2025-03-02T10:20:30+15:00":         "",
	} {
		_, at, valid := parseHistorySourceTime(timestamp)
		if expected == "" {
			if valid {
				t.Errorf("accepted %q", timestamp)
			}
			continue
		}
		if result := scanISO(at); !valid || result != expected {
			t.Errorf("%q = %s, %v; want %s", timestamp, result, valid, expected)
		}
	}
}

func TestHistorySourceDistinguishesConflictingCopiesAndAbsentState(t *testing.T) {
	one := `{"Id":"first","Type":"Movie","ProviderIds":{"TmDb":"00071"},"UserData":{"Played":true,"LastPlayedDate":"0001-01-01T00:00:00Z"}}`
	two := strings.ReplaceAll(one, "first", "second")
	conflict := strings.ReplaceAll(two, `"Type":"Movie"`, `"Type":"Movie","Name":"Different"`)
	absent := `{"Id":"third","Type":"Movie","ProviderIds":{"TmDb":71}}`
	raw, err := jsjson.Parse(fmt.Sprintf(`{"Items":[%s,%s,%s,%s,%s],"TotalRecordCount":7}`, one, one, two, conflict, absent))
	if err != nil {
		t.Fatal(err)
	}
	snapshot, server, err := parseHistoryUpload(raw, "Active viewer", now)
	if err != nil {
		t.Fatal(err)
	}
	if server != "unspecified" || !snapshot.Partial || snapshot.Total != 5 || snapshot.Ignored != 1 || len(snapshot.Items) != 2 {
		t.Fatalf("unexpected normalized page: %#v %s", snapshot, server)
	}
	first, second := snapshot.Items[0], snapshot.Items[1]
	if first.LastPlayedAt != nil || first.Problem != nil || arrText(first.IDs, "tmdb") != "71" || first.Key == second.Key {
		t.Fatalf("unexpected source state: %#v", first)
	}
	if second.Problem != "This source item appears more than once with different values." {
		t.Fatalf("conflicting duplicate: %#v", second)
	}
	stored, err := loadHistorySnapshot(seerrJSON(snapshot))
	if err != nil || seerrJSON(stored) != seerrJSON(snapshot) {
		t.Fatalf("snapshot did not survive storage: %#v %v", stored, err)
	}
}
