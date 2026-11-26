package routes

import (
	"net/http"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestCountsInMessagesAreGroupedLikeNodesGroupDigits(t *testing.T) {
	for value, node := range map[float64]string{
		0: "0", 999: "999", 1000: "1,000", 50000: "50,000", 50001: "50,001", 123456: "123,456", 1234567: "1,234,567",
		2147483648: "2,147,483,648", 9007199254740991: "9,007,199,254,740,991", 1152921504606846976: "1,152,921,504,606,847,000", 1e21: "1e+21", 1234.5678: "1,234.5,678",
	} {
		if got := groupedInteger(value); got != node {
			t.Errorf("groupedInteger(%v) = %q; Node's groupDigits gives %q", value, got, node)
		}
	}
}

func TestHistoryExportCountsEveryMethodNodesApiRoutes(t *testing.T) {
	f := newFixture(t)
	for _, method := range []string{http.MethodPost, http.MethodHead, http.MethodDelete, http.MethodPatch} {
		if status, _ := f.send(method, "/api/history-export", ownerToken, ""); status != http.StatusTeapot {
			t.Fatalf("%s history-export answered %d; it is counted and then left to Node", method, status)
		}
	}
	if status, _ := f.send(http.MethodGet, "/api/history-export", ownerToken, ""); status != http.StatusOK {
		t.Fatalf("the fifth export answered %d", status)
	}
	if status, _ := f.send(http.MethodPut, "/api/history-export", ownerToken, ""); status != http.StatusTeapot {
		t.Fatalf("PUT answered %d; Node's API never sees PUT, so Go must not count it", status)
	}
	if status, _ := f.send(http.MethodGet, "/api/history-export", ownerToken, ""); status != http.StatusOK {
		t.Fatalf("the sixth export answered %d", status)
	}
	if status, _ := f.send(http.MethodGet, "/api/history-export", ownerToken, ""); status != http.StatusTooManyRequests {
		t.Fatalf("the seventh export answered %d; history-export allows six a minute across methods", status)
	}
}

func TestHistoryExportLeavesTimesOnlyNodeCanParseToNode(t *testing.T) {
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, age_rating) VALUES ('film', 'Film', 10)")
	storetest.Exec(t, f.raw, "INSERT INTO history_imports (id,profile_id,preview_id,server_key,source_key,label,digest,imported_at,progress,favorites,kept,summary) VALUES ('i','owner','p','k','s','Old','d',1,1,0,0,'{}')")
	storetest.Exec(t, f.raw, "INSERT INTO history_import_entries (profile_id,source_key,source_item,kind,import_id,title_id,item_id,position,duration,completed,play_count,source_last_played_at,imported_at) VALUES ('owner','s','a','progress','i','film','film',1,2,1,1,'2024-05-01T10:00:00.000Z',1700000000000)")
	if status, body := f.send(http.MethodGet, "/api/history-export", ownerToken, ""); status != http.StatusOK || !strings.Contains(body, `"sourceLastPlayedAt":"2024-05-01T10:00:00.000Z"`) {
		t.Fatalf("export answered %d %s", status, body)
	}
	storetest.Exec(t, f.raw, "UPDATE history_import_entries SET source_last_played_at='May 1 2024'")
	if status, _ := f.send(http.MethodGet, "/api/history-export", ownerToken, ""); status != http.StatusTeapot {
		t.Fatalf("an imported time only V8's legacy date parser reads was answered natively (%d)", status)
	}
}

func TestAnImportTheExportDoesNotIncludeCannotSendItToNode(t *testing.T) {
	f := scopedCatalogue(t)
	storetest.Exec(t, f.raw, "INSERT INTO history_imports (id,profile_id,preview_id,server_key,source_key,label,digest,imported_at,progress,favorites,kept,summary) VALUES ('i','member','p','k','s','Old','d',1,1,0,0,'{}')")
	storetest.Exec(t, f.raw, "INSERT INTO history_import_entries (profile_id,source_key,source_item,kind,import_id,title_id,item_id,position,duration,completed,play_count,source_last_played_at,imported_at) VALUES ('member','s','a','progress','i','alpha','alpha',1,2,1,1,'May 1 2024',1700000000000)")
	if status, body := f.send(http.MethodGet, "/api/history-export", memberToken, ""); status != http.StatusOK || !strings.Contains(body, `"importedRecords":[]`) {
		t.Fatalf("answered %d %s; the hidden title's import is outside the export, so Go answers it as Node does", status, body)
	}
}
