package tvsource

import (
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/jsstring"

	"golang.org/x/text/unicode/norm"
)

type Coordinates struct {
	Status       string `json:"status"`
	Season       *int   `json:"season"`
	SeasonTotal  *int   `json:"seasonTotal"`
	Episode      *int   `json:"episode"`
	EpisodeTotal *int   `json:"episodeTotal"`
	Part         *int   `json:"part"`
	PartTotal    *int   `json:"partTotal"`
}

type Identifier struct {
	System string `json:"system"`
	Value  string `json:"value"`
}

type Evidence struct {
	Newness     string       `json:"newness"`
	Premiere    bool         `json:"premiere"`
	Coordinates Coordinates  `json:"coordinates"`
	OnScreen    *string      `json:"onScreen"`
	Identifiers []Identifier `json:"identifiers"`
	Unsupported int          `json:"unsupported"`
	Notes       []string     `json:"notes"`
}

var (
	coordinateField    = regexp.MustCompile(`^(\d{1,5})(?:/(\d{1,5}))?$`)
	onScreenText       = regexp.MustCompile(`^[\p{L}\p{N} .,:;#/()'’+&-]+$`)
	identifierPatterns = map[string]*regexp.Regexp{
		"dd_progid":      regexp.MustCompile(`^(?:EP|SH|MV|SP)\d{8}\.?\d{4}$`),
		"thetvdb.com":    regexp.MustCompile(`^(?:series|episode)/\d{1,10}$`),
		"themoviedb.org": regexp.MustCompile(`^movie/\d{1,10}$`),
		"imdb.com":       regexp.MustCompile(`^title/tt\d{7,10}$`),
	}
)

func episodeEvidence(nodes []element) *Evidence {
	e := Evidence{Newness: "unknown", Coordinates: Coordinates{Status: "absent"}, Identifiers: []Identifier{}, Notes: []string{}}
	var numbers []element
	var newLabel, malformedNew, repeat, malformedRepeat bool
	for _, node := range nodes {
		if node.name.Space != "" {
			continue
		}
		switch node.name.Local {
		case "episode-num":
			numbers = append(numbers, node)
		case "new":
			if node.text == "" && len(node.children) == 0 && len(node.attrs) == 0 {
				newLabel = true
			} else {
				malformedNew = true
			}
		case "previously-shown":
			repeat = true
			malformedRepeat = malformedRepeat || node.text != "" || len(node.children) != 0
		case "premiere":
			e.Premiere = true
		}
	}
	if len(numbers) == 0 && !newLabel && !malformedNew && !repeat && !e.Premiere {
		return nil
	}
	e.episodeNumbers(numbers)
	if malformedNew {
		e.note("malformed-new")
	}
	if malformedRepeat {
		e.note("malformed-previously-shown")
	}
	switch {
	case repeat && (newLabel || malformedNew):
		e.Newness = "conflicting"
	case newLabel && !malformedNew:
		e.Newness = "new"
	case repeat:
		e.Newness = "repeat"
	}
	return &e
}

func (e *Evidence) note(note string) {
	if len(e.Notes) < 8 && !slices.Contains(e.Notes, note) {
		e.Notes = append(e.Notes, note)
	}
}

func (e *Evidence) episodeNumbers(numbers []element) {
	if len(numbers) > 16 {
		e.note("too-many-episode-numbers")
		e.Coordinates.Status = "invalid"
		e.Unsupported = len(numbers)
		return
	}
	var valid, invalid, conflicting, conflictingLabel bool
	var values [6]int
	for _, node := range numbers {
		system := jsstring.Trim(clipped(node.attr("system"), 100))
		if system == "" {
			system = "onscreen"
		}
		text := xmlText(node.text)
		if len(node.children) != 0 || node.text == "" && len(node.attrs) != 0 {
			text = "\x00"
		}
		if jsstring.Length(text) > 200 {
			e.Unsupported++
			e.note("long-episode-number")
			invalid = invalid || system == "xmltv_ns"
			continue
		}
		switch system {
		case "xmltv_ns":
			coordinates, ok := parseCoordinates(text)
			if !ok {
				invalid = true
			} else {
				conflicting = conflicting || valid && values != coordinates
				valid, values = true, coordinates
			}
		case "onscreen":
			label := strings.Join(jsFields(norm.NFKC.String(text)), " ")
			if jsstring.Length(label) > 32 || strings.Contains(label, "://") || !onScreenText.MatchString(label) {
				e.note("unsupported-onscreen")
			} else if e.OnScreen != nil && *e.OnScreen != label {
				conflictingLabel = true
			} else {
				e.OnScreen = &label
			}
		default:
			e.addIdentifier(system, jsstring.Trim(text))
		}
	}
	switch {
	case valid && (invalid || conflicting):
		e.Coordinates.Status = "conflicting"
	case valid && values != [6]int{}:
		e.Coordinates = coordinatesDTO(values)
	case invalid:
		e.Coordinates.Status = "invalid"
	}
	if conflictingLabel {
		e.OnScreen = nil
		e.note("conflicting-onscreen")
	}
}

func (e *Evidence) addIdentifier(system, value string) {
	if pattern := identifierPatterns[system]; pattern == nil {
		e.Unsupported++
	} else if !pattern.MatchString(value) {
		e.Unsupported++
		e.note("malformed-identifier")
	} else if id := (Identifier{system, value}); len(e.Identifiers) < 8 && !slices.Contains(e.Identifiers, id) {
		e.Identifiers = append(e.Identifiers, id)
	}
}

func jsFields(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool { return jsstring.Trim(string(r)) == "" })
}

func parseCoordinates(s string) ([6]int, bool) {
	var result [6]int
	s = strings.Join(jsFields(s), "")
	fields := strings.Split(s, ".")
	if s == "" || len(s) > 40 || len(fields) != 3 {
		return result, false
	}
	for i, field := range fields {
		if field == "" {
			continue
		}
		match := coordinateField.FindStringSubmatch(field)
		if match == nil {
			return result, false
		}
		index, _ := strconv.Atoi(match[1])
		total, _ := strconv.Atoi(match[2])
		if match[2] != "" && index >= total {
			return result, false
		}
		result[i*2], result[i*2+1] = index+1, total
	}
	return result, true
}

func coordinatesDTO(values [6]int) Coordinates {
	var numbers [6]*int
	for i := range values {
		if values[i] != 0 {
			numbers[i] = &values[i]
		}
	}
	return Coordinates{"listed", numbers[0], numbers[1], numbers[2], numbers[3], numbers[4], numbers[5]}
}
