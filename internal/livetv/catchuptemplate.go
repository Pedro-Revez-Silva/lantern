package livetv

import (
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

type CatchupHint struct{ Mode, Source, Days string }

func CatchupDeclaration(attrs map[string]string) (CatchupHint, bool) {
	mode, hadMode := attrs["catchup"]
	if !hadMode {
		mode, hadMode = attrs["catchup-type"]
	}
	source, hadSource := attrs["catchup-source"]
	days, hadDays := attrs["catchup-days"]
	bounded := func(s string, limit int) string {
		if jsstring.Length(s) > limit {
			return "\x00"
		}
		return jsstring.Trim(s)
	}
	return CatchupHint{bounded(mode, 32), bounded(source, 2048), bounded(days, 8)}, hadMode || hadSource || hadDays
}

type CatchupTemplate struct {
	mode, source string
	days         int
}

func (t CatchupTemplate) Binding() string {
	raw, _ := jsjson.Marshal([]any{t.mode, t.source, t.days})
	return string(raw)
}

var (
	catchupDays        = regexp.MustCompile(`^[1-9][0-9]?$`)
	catchupReplacement = regexp.MustCompile(`(\$?)\{([^{}]*)\}`)
	catchupFormat      = regexp.MustCompile(`^[YmdHMS\-:._/]{1,32}$`)
	catchupDivider     = regexp.MustCompile(`^[1-9][0-9]{0,4}$`)
)

type catchupToken struct {
	kind, format string
	divisor      float64
}

func catchupSubstitution(dollar bool, raw string) (catchupToken, bool) {
	name, argument, hasArg := strings.Cut(raw, ":")
	if !dollar && (name == "duration" || name == "offset") {
		if !hasArg {
			return catchupToken{kind: name, divisor: 1}, name == "duration"
		}
		n, err := strconv.Atoi(argument)
		return catchupToken{kind: name, divisor: float64(n)}, err == nil && n <= 86400 && catchupDivider.MatchString(argument)
	}
	if !dollar && len(name) == 1 && strings.Contains("YmdHMS", name) {
		return catchupToken{kind: "part", format: name}, !hasArg
	}
	var kind string
	if dollar {
		switch name {
		case "start", "end":
			kind = name
		case "now", "timestamp":
			kind = "now"
		}
	} else {
		switch name {
		case "utc":
			kind = "start"
		case "utcend":
			kind = "end"
		case "lutc":
			kind = "now"
		}
	}
	return catchupToken{kind: kind, format: argument}, kind != "" && (!hasArg || catchupFormat.MatchString(argument))
}

func catchupTokens(text string) ([]catchupToken, bool) {
	found := catchupReplacement.FindAllStringSubmatch(text, -1)
	tokens := make([]catchupToken, 0, len(found))
	for _, match := range found {
		token, ok := catchupSubstitution(match[1] == "$", match[2])
		if !ok {
			return nil, false
		}
		tokens = append(tokens, token)
	}
	return tokens, !strings.ContainsAny(catchupReplacement.ReplaceAllString(text, ""), "{}")
}

func (t CatchupTemplate) Mode() string { return t.mode }
func (t CatchupTemplate) Days() int    { return t.days }

func (t CatchupTemplate) Substitutions() []string {
	values := catchupReplacement.FindAllString(t.source, -1)
	slices.Sort(values)
	return slices.Compact(values)
}

func ParseCatchup(hint CatchupHint, liveAddress string) (CatchupTemplate, bool) {
	template, reason := ReviewCatchupTemplate(hint, liveAddress)
	return template, reason == ""
}

func ReviewCatchupTemplate(hint CatchupHint, liveAddress string) (CatchupTemplate, string) {
	if hint.Mode == "\x00" || hint.Source == "\x00" || hint.Days == "\x00" {
		return CatchupTemplate{}, "This channel’s catch-up declaration is too long."
	}
	mode := strings.ToLower(hint.Mode)
	switch mode {
	case "":
		return CatchupTemplate{}, "This channel’s playlist declares catch-up details without a catch-up mode."
	case "default", "append":
	default:
		return CatchupTemplate{}, "This channel declares a catch-up mode Lantern does not support yet. Only default and append templates are supported."
	}
	days, _ := strconv.Atoi(hint.Days)
	if !catchupDays.MatchString(hint.Days) || days > 30 {
		return CatchupTemplate{}, "This channel does not declare a catch-up window of 1 to 30 whole days."
	}
	if hint.Source == "" {
		return CatchupTemplate{}, "This channel declares catch-up without an archive template."
	}
	tokens, ok := catchupTokens(hint.Source)
	if !ok {
		return CatchupTemplate{}, "This channel’s archive template uses a substitution Lantern does not support. Nothing was expanded."
	}
	var starts bool
	for _, token := range tokens {
		starts = starts || token.kind == "start" || token.kind == "offset" || token.kind == "part"
	}
	if !starts {
		return CatchupTemplate{}, "This channel’s archive template does not include the programme start time."
	}
	if mode == "append" && liveAddress == "" {
		return CatchupTemplate{}, "This channel has no current address to append to."
	}
	template := CatchupTemplate{mode: mode, source: hint.Source, days: days}
	sample, err := template.Expand(liveAddress, 1700000000000, 1700003600000, 1700007200000, false)
	if err == nil {
		if u, err := address(sample, nil); err == nil && u != nil {
			return template, ""
		}
	}
	return CatchupTemplate{}, "This channel’s archive template does not form an HTTP or HTTPS address."
}

func catchupResolution(format string) int {
	for i, marker := range []string{"S", "M", "H", "d", "m", "Y"} {
		if strings.Contains(format, marker) {
			return i
		}
	}
	return -1
}

func catchupBoundary(seconds float64, level int, up bool) float64 {
	if level < 4 {
		unit := [...]float64{1, 60, 3600, 86400}[level]
		boundary := math.Floor(seconds/unit) * unit
		if up && boundary < seconds {
			boundary += unit
		}
		return boundary
	}
	instant := time.Unix(int64(seconds), 0).UTC()
	month := instant.Month()
	if level == 5 {
		month = time.January
	}
	base := time.Date(instant.Year(), month, 1, 0, 0, 0, 0, time.UTC)
	if up && float64(base.Unix()) < seconds {
		if level == 5 {
			base = base.AddDate(1, 0, 0)
		} else {
			base = base.AddDate(0, 1, 0)
		}
	}
	return float64(base.Unix())
}

func catchupUTC(seconds float64, format string) string {
	t := time.Unix(int64(seconds), 0).UTC()
	var out strings.Builder
	for _, c := range format {
		switch c {
		case 'Y':
			out.WriteString(strconv.Itoa(t.Year()))
		case 'm':
			fmt.Fprintf(&out, "%02d", t.Month())
		case 'd':
			fmt.Fprintf(&out, "%02d", t.Day())
		case 'H':
			fmt.Fprintf(&out, "%02d", t.Hour())
		case 'M':
			fmt.Fprintf(&out, "%02d", t.Minute())
		case 'S':
			fmt.Fprintf(&out, "%02d", t.Second())
		default:
			out.WriteRune(c)
		}
	}
	return out.String()
}

func (t CatchupTemplate) Expand(live string, startMS, endMS, nowMS int64, inward bool) (string, error) {
	start, end, now := math.Floor(float64(startMS)/1000), math.Floor(float64(endMS)/1000), math.Floor(float64(nowMS)/1000)
	tokens, ok := catchupTokens(t.source)
	if !ok {
		return "", CatchupMalformed
	}
	latest := start
	if inward {
		var startLevel, endLevel int
		var parts string
		for _, token := range tokens {
			switch {
			case token.kind == "part":
				parts += token.format
			case token.format != "" && (token.kind == "start" || token.kind == "end"):
				level := catchupResolution(token.format)
				if level < 0 {
					return "", CatchupAlignment
				}
				if token.kind == "start" {
					startLevel = max(startLevel, level)
				} else {
					endLevel = max(endLevel, level)
				}
			}
		}
		startLevel = max(startLevel, catchupResolution(parts))
		start = catchupBoundary(math.Ceil(float64(startMS)/1000), startLevel, true)
		end = catchupBoundary(end, endLevel, false)
		latest = start
		instant := float64(nowMS) / 1000
		for _, token := range tokens {
			if token.kind == "offset" {
				latest = max(latest, instant-math.Floor((instant-start)/token.divisor)*token.divisor)
			}
		}
		if latest >= end {
			return "", CatchupAlignment
		}
		for _, token := range tokens {
			if token.kind == "duration" && math.Floor((end-latest)/token.divisor) < 1 {
				return "", CatchupAlignment
			}
		}
	}
	round := math.Ceil
	instant := now
	if inward {
		round = math.Floor
		instant = float64(nowMS) / 1000
	}
	index := 0
	expanded := catchupReplacement.ReplaceAllStringFunc(t.source, func(_ string) string {
		token := tokens[index]
		index++
		switch token.kind {
		case "duration":
			return jsjson.FormatNumber(round((end - latest) / token.divisor))
		case "offset":
			return jsjson.FormatNumber(round((instant - start) / token.divisor))
		case "part":
			return catchupUTC(start, token.format)
		}
		value := now
		switch token.kind {
		case "start":
			value = start
		case "end":
			value = end
		}
		if token.format != "" {
			return catchupUTC(value, token.format)
		}
		return jsjson.FormatNumber(value)
	})
	if t.mode == "append" {
		expanded = live + expanded
	}
	return expanded, nil
}

func (p *Provider) CatchupAddress(raw string, base *url.URL) (string, bool) {
	target, err := address(raw, base)
	if err != nil || !p.source.Allowed(target) {
		return "", false
	}
	return target.String(), true
}
