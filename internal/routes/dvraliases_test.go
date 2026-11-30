package routes

import (
	"testing"

	"lantern/internal/nodepath"
)

func TestRecordingAliasesPreserveOnlyTheEmptyRecordingOrSection(t *testing.T) {
	for path, want := range map[string]bool{
		"/api/recordings/":              false,
		"/api/recordings//":             true,
		"/api/recordings//id/master":    true,
		"/api/recordings/id//master":    true,
		"/api/recordings/id//":          true,
		"/api/recordings/id/track//key": false,
		"/api/recordings/id/schedule/":  false,
		"/api/recording-edits//preview": false,
	} {
		normalized, _ := nodepath.APIPath(path)
		if got := recordingEmptyComponent(normalized); got != want {
			t.Errorf("recordingEmptyComponent(%q) = %v, want %v", path, got, want)
		}
	}
}
