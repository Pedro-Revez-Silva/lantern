package routes

import (
	"net/http"

	"lantern/internal/api"
)

func All() []api.Route {
	return []api.Route{
		{Group: "preferences", Method: http.MethodGet, Path: "preferences", Tables: preferenceTables, Handle: readPreferences},
		{Group: "preferences", Method: http.MethodPost, Path: "preferences", Tables: preferenceTables, Handle: savePreferences},
		{Group: "household", Method: http.MethodGet, Path: "household", Tables: householdTables, Handle: household},
		{Group: "history", Method: http.MethodGet, Path: "history", Tables: historyTables, Handle: viewingHistory},
		{Group: "accounts", Method: http.MethodGet, Path: "manage/accounts", Tables: accountTables, Handle: managedAccounts},
		{Group: "pairing-code", Method: http.MethodGet, Path: "tv-pairing/...code", Except: []string{"tv-pairing/status"}, Tables: pairingTables, Handle: pairingCode},
		{Group: "taste-read", Method: http.MethodGet, Path: "recommendations/:title/feedback", Tables: feedbackTables, Handle: recommendationFeedback},
		{Group: "issues", Method: http.MethodGet, Path: "issues", Tables: issueTables, Handle: mediaIssues},
		{Group: "issues", Method: http.MethodPost, Path: "issues", Tables: issueTables, Handle: reportIssue},
		{Group: "issues", Method: http.MethodPost, Path: "issues/...issue", Tables: issueTables, Handle: commentIssue},
		{Group: "watchlist", Method: http.MethodPost, Path: "list/:title/*", Tables: watchlistTables, Handle: toggleWatchlist},
		{Group: "watchlist", Method: http.MethodPost, Path: "titles/:title/watch-later", Tables: watchlistTables, Handle: setWatchLater},
	}
}
