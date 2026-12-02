package routes

import (
	"cmp"
	"slices"
	"strings"

	"lantern/internal/jsstring"
)

type tunerOccupancy struct {
	key, channel, source, group string
	viewers                     int
	created                     int64
	release                     float64
	protected, closing          bool
}

type tunerSnapshot struct {
	now    int64
	limit  int
	slots  []tunerOccupancy
	groups map[string]int
}

const (
	tunerAllowed          = ""
	tunerReserveRefusal   = "A scheduled recording starting soon needs the free tuner, so this channel can’t start now. Watch a channel that is already playing, or try again after the recording starts."
	tunerIncomplete       = "Lantern could not check upcoming recordings, so new live channels are paused by the tuner policy. Watch a channel that is already playing, or ask an administrator to review the schedule."
	tunerPreemptedMessage = "A scheduled recording needed this channel’s tuner, so live TV stopped. Choose Retry when you want to try again; it may still be busy."
)

func tunerSource(s liveSource) string {
	if s.policyKey != "" {
		return s.policyKey
	}
	return s.key
}

func tunerKey(s liveSource) string { return tunerSource(s) + ":" + s.channel }

func (s tunerSnapshot) valid(candidate liveSource) bool {
	if !tunerInstant(s.now) || s.limit < 1 || s.limit > 16 || len(s.slots) > 64 || len(s.groups) > 16 ||
		!tunerText(candidate.channel) || !tunerText(tunerSource(candidate)) || !s.validGroup(candidate.group.ID) {
		return false
	}
	for id, limit := range s.groups {
		if !tunerText(id) || limit < 1 || limit > 16 {
			return false
		}
	}
	keys := make(map[string]bool)
	sources := make(map[[2]string]bool)
	for _, slot := range s.slots {
		identity := [2]string{slot.channel, slot.source}
		_, validRelease := cleanupRevision(slot.release)
		if !tunerText(slot.key) || !tunerText(slot.channel) || !tunerText(slot.source) ||
			keys[slot.key] || sources[identity] || !s.validGroup(slot.group) ||
			slot.viewers < 0 || slot.viewers > 256 || !tunerInstant(slot.created) ||
			slot.release != 0 && (!validRelease || slot.release <= float64(s.now) || slot.closing) ||
			slot.channel == candidate.channel && slot.source == tunerSource(candidate) && slot.group != candidate.group.ID {
			return false
		}
		keys[slot.key], sources[identity] = true, true
	}
	return true
}

func (s tunerSnapshot) validGroup(group string) bool {
	return group == "" || tunerText(group) && (s.groups == nil || s.groups[group] != 0)
}

func tunerText(text string) bool {
	return text != "" && len(jsstring.Units(text)) <= 512 && !strings.ContainsRune(text, 0)
}

func tunerInstant(value int64) bool { return value >= 0 && value <= 1<<53-1 }

func tunerReservation(s tunerSnapshot, captures []dvrForecast, candidate liveSource) string {
	if !s.valid(candidate) || len(captures) > 2000 {
		return tunerIncomplete
	}
	groups := make(map[[2]string]string)
	for _, slot := range s.slots {
		groups[[2]string{slot.channel, slot.source}] = slot.group
	}
	ids := make(map[string]bool)
	now := float64(s.now)
	end := now + 1
	for _, row := range captures {
		identity := [2]string{row.channel, row.source}
		group, assigned := groups[identity]
		_, starts := cleanupRevision(row.start)
		_, ends := cleanupRevision(row.end)
		_, created := cleanupRevision(row.created)
		_, priority := cleanupRevision(row.priority)
		if !tunerText(row.id) || ids[row.id] || !tunerText(row.channel) || !tunerText(row.source) ||
			!s.validGroup(row.group) || !starts || !ends || row.end <= row.start || !created || !priority || row.priority > 100 ||
			assigned && group != row.group {
			return tunerIncomplete
		}
		ids[row.id], groups[identity] = true, row.group
		end = max(end, row.end)
	}
	if group, assigned := groups[[2]string{candidate.channel, tunerSource(candidate)}]; assigned && group != candidate.group.ID {
		return tunerIncomplete
	}
	if len(captures) == 0 {
		return tunerAllowed
	}
	occupied := slices.Clone(captures)
	for index, slot := range s.slots {
		if slot.channel == candidate.channel && slot.source == tunerSource(candidate) {
			return tunerAllowed
		}
		release := slot.release
		if release == 0 {
			release = end
		}
		occupied = append(occupied, dvrForecast{
			id: "\x00occupied:" + string(rune(index)), channel: slot.channel, source: slot.source, group: slot.group,
			start: now, end: release, created: float64(slot.created), priority: 100, active: true,
		})
	}
	original := forecastDVR(occupied, s.limit, s.groups, now)
	occupied = append(occupied, dvrForecast{
		id: "\x00candidate", channel: candidate.channel, source: tunerSource(candidate), group: candidate.group.ID,
		start: now, end: end, created: now, priority: 100, active: true,
	})
	proposed := forecastDVR(occupied, s.limit, s.groups, now)
	for _, row := range captures {
		before, wasPossible := original[row.id]
		after, isPossible := proposed[row.id]
		if !row.active && row.end > now && wasPossible && (!isPossible || after > before) {
			return tunerReserveRefusal
		}
	}
	return tunerAllowed
}

type tunerPreemption struct {
	kind string
	keys []string
}

func tunerCapturePlan(s tunerSnapshot, candidate liveSource) tunerPreemption {
	if !s.valid(candidate) {
		return tunerPreemption{kind: "incomplete"}
	}
	group := candidate.group.ID
	groupUsed := 0
	for _, slot := range s.slots {
		if slot.channel == candidate.channel && slot.source == tunerSource(candidate) {
			if slot.closing {
				return tunerPreemption{kind: "wait", keys: []string{slot.key}}
			}
			return tunerPreemption{kind: "share"}
		}
		if slot.group == group {
			groupUsed++
		}
	}
	globalNeed, groupNeed := max(0, len(s.slots)-s.limit+1), 0
	if group != "" && s.groups != nil {
		groupNeed = max(0, groupUsed-s.groups[group]+1)
	}
	need := max(globalNeed, groupNeed)
	if need == 0 {
		return tunerPreemption{kind: "available"}
	}
	var closing []string
	var eligible []tunerOccupancy
	for _, slot := range s.slots {
		switch {
		case slot.closing && (globalNeed > 0 || groupNeed > 0 && slot.group == group):
			closing = append(closing, slot.key)
		case !slot.closing && !slot.protected:
			eligible = append(eligible, slot)
		}
	}
	if len(closing) > 0 {
		slices.SortFunc(closing, compareTunerKeys)
		return tunerPreemption{kind: "wait", keys: closing}
	}
	slices.SortFunc(eligible, func(a, b tunerOccupancy) int {
		return cmp.Or(cmp.Compare(a.viewers, b.viewers), cmp.Compare(a.created, b.created), compareTunerKeys(a.key, b.key))
	})
	chosen := make(map[string]bool)
	for _, slot := range eligible {
		if len(chosen) < groupNeed && slot.group == group {
			chosen[slot.key] = true
		}
	}
	if len(chosen) < groupNeed || len(eligible) < need {
		return tunerPreemption{kind: "protected"}
	}
	for _, slot := range eligible {
		if len(chosen) >= need {
			break
		}
		chosen[slot.key] = true
	}
	var victims []string
	for _, slot := range eligible {
		if chosen[slot.key] {
			victims = append(victims, slot.key)
		}
	}
	return tunerPreemption{kind: "preempt", keys: victims}
}

func compareTunerKeys(a, b string) int {
	return slices.Compare(jsstring.Units(a), jsstring.Units(b))
}
