package routes

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type upgradeIntent struct {
	Goal                  string   `json:"goal"`
	MinHeight             float64  `json:"minHeight"`
	MaxHeight             *float64 `json:"maxHeight"`
	DynamicRange          string   `json:"dynamicRange"`
	MinAudioChannels      float64  `json:"minAudioChannels"`
	Sources               []string `json:"sources"`
	TargetEdition         *string  `json:"targetEdition"`
	AcceptProviderEdition bool     `json:"acceptProviderEdition"`
	minAudioLabel         string
}

type upgradeFacts struct {
	Width          float64  `json:"width"`
	Height         float64  `json:"height"`
	NominalHeight  int      `json:"nominalHeight"`
	DynamicRange   string   `json:"dynamicRange"`
	Transfer       any      `json:"transfer"`
	VideoCodec     string   `json:"videoCodec"`
	AudioChannels  int      `json:"audioChannels"`
	AudioLanguages []string `json:"audioLanguages"`
	Duration       float64  `json:"duration"`
}

var (
	upgradeTransfer = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	upgradeDolby    = regexp.MustCompile(`(?i)dovi|dolby vision`)
	upgradeLanguage = regexp.MustCompile(`^[a-z]{2,3}(?:[-_][a-z]{2,4})?$`)
	upgradeCodec    = regexp.MustCompile(`[^a-zA-Z0-9]`)
)

func inspectUpgradeFacts(metadata any) (upgradeFacts, error) {
	out := upgradeFacts{DynamicRange: "sdr", AudioLanguages: []string{}}
	streams, _ := vod.Optional(metadata, "streams").([]any)
	var video any
	for _, stream := range streams {
		switch vod.Optional(stream, "codec_type") {
		case "video":
			if video == nil && !vod.Truthy(vod.Optional(vod.Optional(stream, "disposition"), "attached_pic")) {
				video = stream
			}
		case "audio":
			channels, ok := vod.Optional(stream, "channels").(float64)
			if ok && math.Trunc(channels) == channels && channels > float64(out.AudioChannels) && channels < float64(math.MaxInt) {
				out.AudioChannels = int(channels)
			}
			language := strings.ToLower(releaseString(vod.Optional(vod.Optional(stream, "tags"), "language"), ""))
			if len(out.AudioLanguages) < 8 && upgradeLanguage.MatchString(language) && !slices.Contains(out.AudioLanguages, language) {
				out.AudioLanguages = append(out.AudioLanguages, language)
			}
		}
	}
	if video == nil {
		return out, api.Fail(409, "A valid video stream is required.")
	}
	out.Width, out.Height = api.Number(vod.Optional(video, "width")), api.Number(vod.Optional(video, "height"))
	if !(out.Width > 0 && out.Height > 0) || out.Width > 20000 || out.Height > 20000 {
		return out, api.Fail(409, "Valid video dimensions are required.")
	}
	out.NominalHeight = int(vod.ResolutionHeight(out.Width, out.Height))
	transfer, ok := vod.Optional(video, "color_transfer").(string)
	if ok && upgradeTransfer.MatchString(transfer) {
		out.Transfer = transfer
		if transfer == "smpte2084" || transfer == "arib-std-b67" {
			out.DynamicRange = "hdr"
		}
	}
	sideData, _ := vod.Optional(video, "side_data_list").([]any)
	for _, entry := range sideData {
		if upgradeDolby.MatchString(releaseString(vod.Optional(entry, "side_data_type"), "")) {
			out.DynamicRange = "hdr"
		}
	}
	codec := upgradeCodec.ReplaceAllString(releaseString(vod.Optional(video, "codec_name"), "video"), "")
	out.VideoCodec = codec[:min(20, len(codec))]
	duration := api.Number(vod.Optional(vod.Optional(metadata, "format"), "duration"))
	if !vod.Truthy(duration) {
		duration = api.Number(vod.Optional(video, "duration"))
	}
	if duration > 0 && duration < 1e6 {
		out.Duration = math.Floor(duration*1000+0.5) / 1000
	}
	return out, nil
}

func upgradeChannelLabel(value any) string {
	n := api.Number(value)
	switch {
	case n >= 8:
		return "7.1"
	case n >= 6:
		return "5.1"
	case value == 2.0:
		return "Stereo"
	case value == 1.0:
		return "Mono"
	default:
		if array, ok := value.([]any); ok {
			text, _ := api.ArrayString(array)
			return text + " channels"
		}
		return api.JSString(value) + " channels"
	}
}

type upgradeContext struct {
	title, episode media.Row
	original       string
	intent         upgradeIntent
	facts          upgradeFacts
	edition        string
}

func upgradeIntentProblems(c upgradeContext, policy downloadJobPolicy) []string {
	i, f := c.intent, c.facts
	problems := []string{}
	if policy.Audio == "blocked" {
		problems = append(problems, policy.Reasons...)
	}
	if i.MaxHeight != nil && *i.MaxHeight < i.MinHeight {
		problems = append(problems, "The maximum resolution must not be below the minimum.")
	}
	seen := map[string]bool{}
	for _, source := range i.Sources {
		if seen[source] {
			problems = append(problems, "Choose each source type once.")
			break
		}
		seen[source] = true
	}
	if i.Goal == "quality" {
		if i.TargetEdition != nil {
			problems = append(problems, "A quality upgrade keeps the current cut; choose “Switch edition” instead.")
		}
		if i.MinHeight <= float64(f.NominalHeight) {
			problems = append(problems, fmt.Sprintf("The current version is already %dp. Choose a minimum above it.", f.NominalHeight))
		}
		if c.edition != "" && !i.AcceptProviderEdition {
			problems = append(problems, fmt.Sprintf("The current version is reviewed as %s. A quality upgrade must keep that cut, which only a provider edition assertion can indicate. Accept provider edition assertions, or review the label first.", versionEditions[c.edition]))
		}
	} else {
		if i.TargetEdition == nil {
			problems = append(problems, "Choose the edition to switch to.")
		} else if c.edition == *i.TargetEdition {
			problems = append(problems, fmt.Sprintf("The current version is already reviewed as %s.", versionEditions[c.edition]))
		}
		if !i.AcceptProviderEdition {
			problems = append(problems, "An edition switch can only be found from provider-declared edition evidence. Accept provider edition assertions to continue.")
		}
		if i.MinHeight < float64(f.NominalHeight) {
			problems = append(problems, fmt.Sprintf("An upgrade never lowers quality: the current version is %dp.", f.NominalHeight))
		}
	}
	if policy.MaxHeight != nil && i.MinHeight > api.Number(policy.MaxHeight) {
		problems = append(problems, fmt.Sprintf("The title’s acquisition policy caps resolution at %sp. Change that policy first.", api.JSString(policy.MaxHeight)))
	}
	return problems
}

type upgradeRefused string

func (e upgradeRefused) Error() string { return string(e) }

func (c upgradeContext) verifyIncoming(f upgradeFacts, advertised any) error {
	i := c.intent
	refuse := func(format string, args ...any) error {
		return upgradeRefused(fmt.Sprintf(format, args...) + " The download was kept; nothing was imported.")
	}
	switch {
	case advertised != nil && float64(f.NominalHeight) < api.Number(advertised):
		return refuse("The actual video is %dp, below the release’s %sp label.", f.NominalHeight, api.JSString(advertised))
	case float64(f.NominalHeight) < i.MinHeight || i.MaxHeight != nil && float64(f.NominalHeight) > *i.MaxHeight:
		return refuse("The actual video is %dp, outside the reviewed range.", f.NominalHeight)
	case f.NominalHeight < c.facts.NominalHeight || i.Goal == "quality" && f.NominalHeight == c.facts.NominalHeight:
		return refuse("The actual video is %dp, not above the current %dp.", f.NominalHeight, c.facts.NominalHeight)
	case i.DynamicRange != "either" && f.DynamicRange != i.DynamicRange:
		return refuse("The actual video is %s; the review requires %s.", strings.ToUpper(f.DynamicRange), strings.ToUpper(i.DynamicRange))
	case float64(f.AudioChannels) < i.MinAudioChannels:
		minimum := i.minAudioLabel
		if minimum == "" {
			minimum = upgradeChannelLabel(i.MinAudioChannels)
		}
		return refuse("The actual audio is %s; the review requires at least %s.", upgradeChannelLabel(float64(f.AudioChannels)), minimum)
	}
	return nil
}
