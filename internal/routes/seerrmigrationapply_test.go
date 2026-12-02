package routes

import (
	"slices"
	"testing"
)

func TestGroupedSeerrRequestsUseActiveDecisionsAndKeepAllSourceStatuses(t *testing.T) {
	members := []seerrPlannedRequest{
		{request: &seerrRequestSource{Kind: "series", Status: "declined", Quality: "4k", CreatedAt: "2023", UpdatedAt: "2026"}, imported: []int{9}},
		{request: &seerrRequestSource{Kind: "series", Status: "failed", Quality: "4k", CreatedAt: "2024", UpdatedAt: "2025"}, imported: []int{1, 2}, reviewer: "trusted"},
		{request: &seerrRequestSource{Kind: "series", Status: "completed", Quality: "standard", CreatedAt: "2025", UpdatedAt: "2025"}, imported: []int{2, 3}, reviewer: "trusted"},
		{request: &seerrRequestSource{Kind: "series", Status: "pending", Quality: "standard", CreatedAt: "2025", UpdatedAt: "2025"}, imported: []int{0}},
	}
	result := groupSeerrRequests(members)
	if result.state != "pending" || result.quality != "both" || result.reviewer != "" ||
		result.requestedAt != "2023" || result.updatedAt != "2026" ||
		!slices.Equal(result.seasons, []int{0, 1, 2, 3}) ||
		!slices.Equal(result.statuses, []string{"completed", "declined", "failed", "pending"}) {
		t.Fatalf("unexpected grouped request %#v", result)
	}
	approved := groupSeerrRequests(members[:3])
	if approved.state != "approved" || approved.reviewer != "trusted" || !slices.Equal(approved.seasons, []int{1, 2, 3}) {
		t.Fatalf("unexpected approved group %#v", approved)
	}
	declined := groupSeerrRequests(members[:1])
	if declined.state != "declined" || declined.quality != "4k" || !slices.Equal(declined.seasons, []int{9}) {
		t.Fatalf("unexpected declined group %#v", declined)
	}
}
