package routes

import (
	"math"
	"regexp"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/tvsource"
)

const (
	tvInvalidMode      = "LANTERN_IPTV_VIDEO_MODE has an unsupported value. Set it to adaptive or copy, then restart Lantern."
	tvInvalidTimeshift = "LANTERN_IPTV_TIMESHIFT_MINUTES has an unsupported value. Use a whole number of minutes from 0 (off) to 30, then restart Lantern. Pause and rewind stay off until then."
	tvInvalidGroups    = "Live TV tuner groups are misconfigured. An administrator must correct LANTERN_IPTV_TUNER_GROUPS and restart Lantern."
)

var tvTimeshiftPattern = regexp.MustCompile(`^(?:0|[1-9]\d?)$`)

type tvTunerStats struct {
	VideoMode      string            `json:"videoMode"`
	VideoModeError *string           `json:"videoModeError"`
	Limit          int               `json:"limit"`
	Used           int               `json:"used"`
	Viewers        int               `json:"viewers"`
	CacheBytes     float64           `json:"cacheBytes"`
	CacheLimit     float64           `json:"cacheLimit"`
	Timeshift      tvTimeshiftStats  `json:"timeshift"`
	Channels       []any             `json:"channels"`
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

func (g *tvRefresh) tunerStatus() tvTunerStats {
	opt := g.keys.tv
	limit := api.Number(opt.Tuners)
	if limit == 0 || math.IsNaN(limit) {
		limit = 2
	}
	stats := tvTunerStats{
		Limit: int(min(16, max(1, math.Floor(limit)))), CacheLimit: 512 * 1048576, Channels: []any{},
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
	if raw := jsstring.Trim(opt.TimeshiftMinutes); raw != "" {
		if minutes := api.Number(raw); !tvTimeshiftPattern.MatchString(raw) || minutes > 30 {
			problem := tvInvalidTimeshift
			stats.Timeshift.Error = &problem
		} else {
			stats.Timeshift.MaximumSeconds = int(minutes) * 60
		}
	}
	groups, err := tvsource.TunerGroups(opt.TunerGroups)
	if err != nil {
		problem := tvInvalidGroups + " Problem: " + err.Error() + "."
		stats.Groups.State, stats.Groups.Error = "invalid", &problem
	} else if len(groups) > 0 {
		stats.Groups.State, stats.Groups.Groups = "configured", groups
	}
	return stats
}
