package routes

import (
	"net/http"
	"slices"
	"testing"
)

func TestManualClassificationChangesRestrictedProfilesCatalogue(t *testing.T) {
	f := scopedCatalogue(t)
	verifyCatalogue := func(ids ...string) {
		t.Helper()
		page := decode[cataloguePage](t, f, "/api/catalogue/page", memberToken)
		if !slices.Equal(pageIDs(page), ids) {
			t.Fatalf("catalogue = %v, want %v", pageIDs(page), ids)
		}
	}
	verifyCatalogue("echo", "bravo")
	status, body := f.send(http.MethodPatch, "/api/titles/bravo", memberToken, `{"ageRating":18}`)
	expect(t, status, body, 403, `{"error":"This action requires the household owner."}`)
	status, body = f.send(http.MethodPatch, "/api/titles/bravo", ownerToken, `{"ageRating":14}`)
	expect(t, status, body, 200, `{"ok":true}`)
	verifyCatalogue("echo")
	status, body = f.send(http.MethodPatch, "/api/titles/bravo", ownerToken, `{"ageRating":8}`)
	expect(t, status, body, 200, `{"ok":true}`)
	verifyCatalogue("echo", "bravo")
	status, body = f.send(http.MethodPatch, "/api/titles/bravo", ownerToken, `{"ageRating":null}`)
	expect(t, status, body, 200, `{"ok":true}`)
	verifyCatalogue("echo")
	var locked int
	if err := f.raw.QueryRow("SELECT age_locked FROM title_overrides WHERE title_id='bravo'").Scan(&locked); err != nil || locked != 1 {
		t.Fatalf("override %d, %v", locked, err)
	}
}
