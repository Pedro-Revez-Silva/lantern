package routes

import (
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/tvsource"
)

const (
	tvInvalidMode      = "LANTERN_IPTV_VIDEO_MODE has an unsupported value. Set it to adaptive or copy, then restart Lantern."
	tvInvalidTimeshift = "LANTERN_IPTV_TIMESHIFT_MINUTES has an unsupported value. Use a whole number of minutes from 0 (off) to 30, then restart Lantern. Pause and rewind stay off until then."
	tvInvalidGroups    = "Live TV tuner groups are misconfigured. An administrator must correct LANTERN_IPTV_TUNER_GROUPS and restart Lantern."
)

type tvTunerStats struct {
	VideoMode      string            `json:"videoMode"`
	VideoModeError *string           `json:"videoModeError"`
	Limit          int               `json:"limit"`
	Used           int               `json:"used"`
	Viewers        int               `json:"viewers"`
	CacheBytes     float64           `json:"cacheBytes"`
	CacheLimit     float64           `json:"cacheLimit"`
	Timeshift      tvTimeshiftStats  `json:"timeshift"`
	Channels       []tvTunerChannel  `json:"channels"`
	Groups         tvTunerGroupStats `json:"tunerGroups"`
	ProviderHLS    any               `json:"providerHls"`
}

type tvTimeshiftStats struct {
	MaximumSeconds int     `json:"maximumSeconds"`
	Error          *string `json:"error"`
}

type tvTunerGroupStats struct {
	State        string                `json:"state"`
	Error        *string               `json:"error"`
	Groups       []tvsource.TunerGroup `json:"groups"`
	FallbackUsed int                   `json:"fallbackUsed"`
}

type tvTunerChannel struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Viewers    int     `json:"viewers"`
	Mode       string  `json:"mode"`
	VideoMode  any     `json:"videoMode"`
	State      string  `json:"state"`
	TunerGroup *string `json:"tunerGroup"`
	Programme  any     `json:"programme"`
	Timeshift  any     `json:"timeshift"`
}

func (g *tvRefresh) tunerStatus() tvTunerStats {
	opt := g.keys.tv
	policy := g.tuners.policy
	stats := tvTunerStats{
		Limit: policy.Limit, CacheLimit: 512 * 1048576, Channels: []tvTunerChannel{},
		Groups: tvTunerGroupStats{State: "not-configured", Groups: []tvsource.TunerGroup{}},
	}
	if megabytes := api.Number(opt.CacheMB); megabytes > 0 {
		stats.CacheLimit = megabytes * 1048576
	}
	switch value := jsstring.Trim(opt.VideoMode); value {
	case "":
		stats.VideoMode = "adaptive"
	case "adaptive", "copy":
		stats.VideoMode = value
	default:
		problem := tvInvalidMode
		stats.VideoMode, stats.VideoModeError = "invalid", &problem
	}
	if minutes := tvTimeshiftMinutes(opt.TimeshiftMinutes); minutes < 0 {
		problem := tvInvalidTimeshift
		stats.Timeshift.Error = &problem
	} else {
		stats.Timeshift.MaximumSeconds = minutes * 60
	}
	if err := g.tuners.policyErr; err != nil {
		problem := tvInvalidGroups + " Problem: " + err.Error() + "."
		stats.Groups.State, stats.Groups.Error = "invalid", &problem
	} else if len(policy.Groups) > 0 {
		stats.Groups.State, stats.Groups.Groups = "configured", slices.Clone(policy.Groups)
	}
	g.tuners.mu.Lock()
	viewers := make(map[*liveSlot]int)
	archives := make([]*liveArchive, 0, len(g.tuners.slots))
	transports := make([]*liveTransport, 0, len(g.tuners.slots))
	for _, session := range g.tuners.sessions {
		viewers[session.slot]++
	}
	for _, slot := range g.tuners.slots {
		captures := len(slot.captures)
		stats.Viewers += captures
		channel := tvTunerChannel{ID: slot.source.channel, Viewers: viewers[slot] + captures, Mode: "provider", State: "connected"}
		if slot.transport != nil && slot.source.programme != 0 {
			channel.Programme = slot.source.programme
		}
		if slot.ctx.Err() != nil {
			channel.State = "stopping"
		}
		if id := slot.source.group.ID; id != "" {
			channel.TunerGroup = &id
			for i := range stats.Groups.Groups {
				if stats.Groups.Groups[i].ID == id {
					stats.Groups.Groups[i].Used++
				}
			}
		} else {
			stats.Groups.FallbackUsed++
		}
		stats.Channels = append(stats.Channels, channel)
		archives = append(archives, slot.shift)
		transports = append(transports, slot.transport)
	}
	stats.Used = len(g.tuners.slots)
	stats.Viewers += len(g.tuners.sessions)
	g.tuners.mu.Unlock()
	for i, archive := range archives {
		if transport := transports[i]; transport != nil {
			channel := &stats.Channels[i]
			state, size := transport.status()
			channel.Mode, channel.VideoMode = "native", transport.mode
			if channel.State != "stopping" {
				channel.State = state
			}
			stats.CacheBytes += float64(size)
			channel.Timeshift = transport.Facts()
			continue
		}
		if archive == nil {
			continue
		}
		if owner, ok := archive.ShiftArchive.(interface{ Facts() livetv.ShiftFacts }); ok {
			facts := owner.Facts()
			stats.Channels[i].Timeshift = facts
			stats.CacheBytes += float64(facts.RetainedBytes)
		}
	}
	slices.SortFunc(stats.Channels, func(a, b tvTunerChannel) int { return strings.Compare(a.ID, b.ID) })
	return stats
}

func (stats *tvTunerStats) resolveChannelNames(q recordingQueries) error {
	for i := range stats.Channels {
		channel := &stats.Channels[i]
		row, err := firstRow(q, "SELECT name FROM tv_channels WHERE id=?", channel.ID)
		if err != nil {
			return err
		}
		if name, ok := row["name"].Text(); ok {
			channel.Name = name
		} else {
			channel.Name = "Unavailable channel"
		}
	}
	return nil
}
