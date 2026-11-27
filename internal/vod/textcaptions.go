package vod

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding/unicode"

	"lantern/internal/jsstring"
)

const (
	captionWhitespace = `[\x09-\x0d\x20\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]`
	captionTime       = `((?:[0-9]{1,3}:)?[0-9]{1,2}:[0-9]{2}[.,][0-9]{1,3})`
)

var (
	captionBlocks = regexp.MustCompile(`\n{2,}`)
	captionTiming = regexp.MustCompile(`^` + captionWhitespace + `*` + captionTime + captionWhitespace + `+-->` + captionWhitespace + `+` + captionTime + `([^\n\r\x{2028}\x{2029}]*)$`)
	captionHeader = regexp.MustCompile(`^WEBVTT(?:[ \t][^\n\r\x{2028}\x{2029}]*)?$`)
)

type captionCue struct {
	start, end float64
	settings   string
	lines      []string
}

func captionWord(line, word string) bool {
	suffix, starts := strings.CutPrefix(line, word)
	if !starts {
		return false
	}
	_, size := utf8.DecodeRuneInString(suffix)
	return jsstring.Trim(suffix[:size]) == ""
}

func captionSeconds(value string) float64 {
	var seconds float64
	for _, component := range strings.Split(strings.Replace(value, ",", ".", 1), ":") {
		part, _ := strconv.ParseFloat(component, 64)
		seconds = seconds*60 + part
	}
	return seconds
}

func captionStamp(seconds float64) string {
	millis := int64(math.Max(0, Round(seconds*1000)))
	return fmt.Sprintf("%02d:%02d:%02d.%03d", millis/3600000, millis/60000%60, millis/1000%60, millis%1000)
}

func parseTextCaptions(text string, srt bool) ([]string, []captionCue, error) {
	malformed := &Failure{Status: 409, Message: "This caption file could not be read safely, so it is not shown."}
	text = strings.ReplaceAll(strings.ReplaceAll(strings.TrimPrefix(text, "\ufeff"), "\r\n", "\n"), "\r", "\n")
	var header []string
	var cues []captionCue
	for i, raw := range captionBlocks.Split(text, -1) {
		if jsstring.Trim(raw) == "" {
			continue
		}
		lines := strings.Split(raw, "\n")
		if jsstring.Trim(lines[len(lines)-1]) == "" {
			lines = lines[:len(lines)-1]
		}
		if !srt {
			switch {
			case i == 0:
				if !captionHeader.MatchString(lines[0]) {
					return nil, nil, malformed
				}
				continue
			case captionWord(lines[0], "NOTE"):
				continue
			case captionWord(lines[0], "STYLE") || captionWord(lines[0], "REGION"):
				if len(cues) == 0 {
					header = append(header, strings.Join(lines, "\n"), "")
				}
				continue
			}
		}
		timing := 0
		for timing < len(lines) && !strings.Contains(lines[timing], "-->") {
			timing++
		}
		if timing == len(lines) || timing > 1 {
			if srt {
				return nil, nil, malformed
			}
			continue
		}
		fields := captionTiming.FindStringSubmatch(lines[timing])
		if fields == nil {
			return nil, nil, malformed
		}
		if len(cues) >= 20000 {
			return nil, nil, &Failure{Status: 409, Message: "This caption file has too many cues to show safely."}
		}
		cue := captionCue{start: captionSeconds(fields[1]), end: captionSeconds(fields[2]), lines: lines[timing+1:]}
		if !srt {
			cue.settings = jsstring.Trim(fields[3])
		}
		for index, line := range cue.lines {
			cue.lines[index] = strings.ReplaceAll(line, "-->", "→")
		}
		cues = append(cues, cue)
	}
	return header, cues, nil
}

func textCaptions(data []byte, srt, sidecar bool) ([]string, []captionCue, error) {
	text, err := unicode.UTF8.NewDecoder().String(string(data))
	if err != nil {
		return nil, nil, err
	}
	if sidecar {
		text = strings.TrimPrefix(text, "\ufeff")
	}
	return parseTextCaptions(text, srt)
}

func appendCaption(lines []string, cue captionCue, from, to float64) []string {
	timing := captionStamp(from) + " --> " + captionStamp(to)
	if cue.settings != "" {
		timing += " " + cue.settings
	}
	lines = append(lines, timing)
	lines = append(lines, cue.lines...)
	return append(lines, "")
}

func ClipTextCaptions(data []byte, srt, sidecar bool, start, end float64) ([]byte, error) {
	header, cues, err := textCaptions(data, srt, sidecar)
	if err != nil {
		return nil, err
	}
	lines := append([]string{"WEBVTT", ""}, header...)
	for _, cue := range cues {
		from, to := math.Max(start, cue.start)-start, math.Min(end, cue.end)-start
		if Round(to*1000) <= Round(from*1000) {
			continue
		}
		lines = appendCaption(lines, cue, from, to)
	}
	return []byte(strings.Join(lines, "\n") + "\n"), nil
}

type PartText struct {
	Start, Duration float64
	Data            []byte
	SRT, Sidecar    bool
}

func MergePartText(pieces []PartText) ([]byte, error) {
	lines := []string{"WEBVTT", ""}
	hasHeader := false
	for _, piece := range pieces {
		header, cues, err := textCaptions(piece.Data, piece.SRT, piece.Sidecar)
		if err != nil {
			return nil, err
		}
		if !hasHeader && len(header) > 0 {
			lines = append(lines, header...)
			hasHeader = true
		}
		lastMillis := math.Floor((piece.Start+piece.Duration)*1000) / 1000
		for _, cue := range cues {
			from, to := math.Max(0, cue.start), math.Min(piece.Duration, cue.end)
			if Round(to*1000) <= Round(from*1000) {
				continue
			}
			a, b := piece.Start+from, math.Min(piece.Start+to, lastMillis)
			if Round(b*1000) > Round(a*1000) {
				lines = appendCaption(lines, cue, a, b)
			}
		}
	}
	return []byte(strings.Join(lines, "\n") + "\n"), nil
}
