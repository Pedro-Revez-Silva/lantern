package routes

import (
	"encoding/json"
	"fmt"
	"math"
	"regexp"

	"lantern/internal/api"
	"lantern/internal/jsstring"
)

const (
	tvInvalidProgrammeSelection = "Live TV programme selections are misconfigured. An administrator must correct LANTERN_IPTV_PROGRAM_SELECTIONS and restart Lantern."
	tvStaleProgrammeSelection   = "This channel’s programme selection no longer matches its source. An administrator must review it in TV settings."
	tvProgrammeProvider         = "A programme selection applies only to raw MPEG transport stream channels. An administrator must review it in TV settings."
)

var tvChannelID = regexp.MustCompile(`^tv-[a-f0-9]{24}$`)
var tvRevisionID = regexp.MustCompile(`^[a-f0-9]{32}$`)

type tvSelection struct {
	entries map[string]tvSelectionEntry
	problem string
}

type tvSelectionEntry struct {
	programme int
	revision  string
}

func parseTVSelection(raw string) tvSelection {
	if jsstring.Trim(raw) == "" {
		return tvSelection{}
	}
	invalid := func(problem string) tvSelection { return tvSelection{problem: problem} }
	if len(raw) > 32768 {
		return invalid("the setting exceeds 32768 bytes")
	}
	var entries any
	if json.Unmarshal([]byte(raw), &entries) != nil {
		return invalid("the setting is not valid JSON")
	}
	list, ok := entries.([]any)
	if !ok || len(list) > 256 {
		return invalid("the setting must be an array of at most 256 selections")
	}
	selection := tvSelection{entries: make(map[string]tvSelectionEntry)}
	for i, raw := range list {
		where := fmt.Sprintf("selection %d", i+1)
		entry, ok := raw.(map[string]any)
		if !ok {
			return invalid(where + " must be an object")
		}
		idValue, idOK := entry["channelId"]
		revValue, revOK := entry["sourceRevision"]
		numValue, numOK := entry["programmeId"]
		if len(entry) != 3 || !(idOK && revOK && numOK) {
			return invalid(where + " must contain exactly channelId, sourceRevision and programmeId")
		}
		id, ok := idValue.(string)
		if !ok || !tvChannelID.MatchString(id) {
			return invalid(where + " channelId must be a Lantern channel id")
		}
		revision, ok := revValue.(string)
		if !ok || !tvRevisionID.MatchString(revision) {
			return invalid(where + " sourceRevision must be the 32-character revision shown in TV settings")
		}
		programme, ok := numValue.(float64)
		if !ok || programme < 1 || programme > 65535 || programme != math.Trunc(programme) {
			return invalid(where + " programmeId must be an integer MPEG programme number from 1 to 65535")
		}
		if _, exists := selection.entries[id]; exists {
			return invalid(where + " repeats another selection’s channel")
		}
		selection.entries[id] = tvSelectionEntry{int(programme), revision}
	}
	return selection
}

func (s tvSelection) binding(channel string) string {
	if s.problem != "" {
		return ":programme-selection=invalid"
	}
	if entry, found := s.entries[channel]; found {
		return fmt.Sprintf(":programme=%d:%s", entry.programme, entry.revision)
	}
	return ""
}

func verifyTVProgramme(q recordingQueries, channel, address string, entry tvSelectionEntry) error {
	salt, err := currentTVSourceSalt(q)
	if err != nil {
		return err
	}
	revision := tvProgrammeSourceRevision(channel, address, salt)
	if salt == nil || revision == nil || *revision != entry.revision {
		return api.Fail(409, tvStaleProgrammeSelection)
	}
	return nil
}
