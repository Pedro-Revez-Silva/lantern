package jsdate

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"lantern/internal/jsstring"
)

var sourceISO = regexp.MustCompile(`^([+-][0-9]{6}|[0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[Tt]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:\.([0-9]+))?)?([Zz]|[+-][0-9]{2}:?[0-9]{2})?)?$`)

const sourceLegacySeparator = `(?: *[-/.,] *| +)`

var sourceLegacyDate = regexp.MustCompile(`^([0-9]{1,6})` + sourceLegacySeparator + `([0-9]{1,2})(?:` + sourceLegacySeparator + `([0-9]{1,6}))?$`)
var sourceLegacyClock = regexp.MustCompile(`(?:^| +)([0-9]+):([0-9]*)(?::([0-9]*)(?:\.([0-9]+))?)?(?: *(am|pm))?(?: *(gmt|utc|ut|z|est|edt|cst|cdt|mst|mdt|pst|pdt))?(?: *([+-][0-9]{1,4}(?::[0-9]{1,2})?))?(?: *(gmt|utc|ut|z|est|edt|cst|cdt|mst|mdt|pst|pdt))?(?:$| +)`)
var sourceLegacyName = regexp.MustCompile(`[a-z]+`)
var sourceLegacyTrailingZone = regexp.MustCompile(` *(gmt|utc|ut|z|est|edt|cst|cdt|mst|mdt|pst|pdt)$`)
var sourceComment = regexp.MustCompile(`\([^()]*\)`)

var sourceZoneHours = map[string]int{
	"est": -5, "edt": -4, "cst": -6, "cdt": -5,
	"mst": -7, "mdt": -6, "pst": -8, "pdt": -7,
}

func ParseSourceTimestamp(text string) (float64, bool) {
	if value, valid := Parse(text); valid {
		return value, true
	}
	if match := sourceISO.FindStringSubmatch(text); match != nil && match[1] != "-000000" {
		year, month, day := atoi(match[1], 0), atoi(match[2], 1), atoi(match[3], 1)
		hour, minute, second := atoi(match[4], 0), atoi(match[5], 0), atoi(match[6], 0)
		millis := atoi((match[7] + "000")[:3], 0)
		if hour == 24 && strings.Trim(match[7], "0") != "" {
			return 0, false
		}
		offset, valid := sourceZoneOffset(match[8], true)
		if !valid {
			return 0, false
		}
		return sourceDateInstant(year, month, day, hour, minute, second, millis, offset, match[4] != "" && match[8] == "")
	}
	return parseSourceLegacy(text)
}

func sourceZoneOffset(zone string, iso bool) (int, bool) {
	if zone == "" || zone == "Z" || zone == "z" {
		return 0, true
	}
	digits := zone[1:]
	hour, minute := 0, 0
	if h, m, colon := strings.Cut(digits, ":"); colon {
		hour, minute = atoi(h, 0), atoi(m, 0)
		if minute > 59 {
			return 0, false
		}
	} else if len(digits) > 2 {
		hour, minute = atoi(digits[:len(digits)-2], 0), atoi(digits[len(digits)-2:], 0)
	} else {
		hour = atoi(digits, 0)
	}
	if iso && (hour > 23 || minute > 59) {
		return 0, false
	}
	offset := hour*60 + minute
	if zone[0] == '-' {
		offset = -offset
	}
	return offset, true
}

func sourceDateInstant(year, month, day, hour, minute, second, millis, offset int, local bool) (float64, bool) {
	if month < 1 || month > 12 || day < 1 || day > 31 || hour > 24 || minute > 59 || second > 59 ||
		(hour == 24 && (minute != 0 || second != 0 || millis != 0)) {
		return 0, false
	}
	days := daysFromCivil(int64(year), int64(month), 1) + int64(day-1)
	value := days*msPerDay + int64(hour)*3600000 + int64(minute)*60000 + int64(second)*1000 + int64(millis)
	if local {
		wall := time.UnixMilli(value)
		_, before := wall.Add(-24 * time.Hour).In(time.Local).Zone()
		candidate := value - int64(before)*1000
		if _, at := time.UnixMilli(candidate).In(time.Local).Zone(); at != before {
			_, after := wall.Add(24 * time.Hour).In(time.Local).Zone()
			later := value - int64(after)*1000
			if _, at := time.UnixMilli(later).In(time.Local).Zone(); at == after {
				candidate = later
			}
		}
		return clip(float64(candidate))
	}
	return clip(float64(value - int64(offset)*60000))
}

func parseSourceLegacy(input string) (float64, bool) {
	word := jsstring.Trim(input)
	for sourceComment.MatchString(word) {
		word = sourceComment.ReplaceAllString(word, " ")
	}
	word = strings.ToLower(strings.Join(strings.FieldsFunc(word, func(r rune) bool {
		return unicode.IsSpace(r) || r == '\uFEFF'
	}), " "))
	hour, minute, second, millis, offset := 0, 0, 0, 0, 0
	local := true
	if clock := sourceLegacyClock.FindStringSubmatch(word); clock != nil {
		word = strings.Replace(word, clock[0], " ", 1)
		hour, minute, second = atoi(clock[1], 0), atoi(clock[2], 0), atoi(clock[3], 0)
		millis = atoi((clock[4] + "000")[:3], 0)
		if clock[5] != "" {
			if hour > 12 {
				return 0, false
			}
			hour %= 12
			if clock[5] == "pm" {
				hour += 12
			}
		}
		local = clock[6] == "" && clock[7] == "" && clock[8] == ""
		offset = sourceZoneHours[clock[6]] * 60
		if clock[7] != "" {
			var valid bool
			offset, valid = sourceZoneOffset(clock[7], false)
			if !valid {
				return 0, false
			}
		}
		if clock[8] != "" {
			offset = sourceZoneHours[clock[8]] * 60
		}
	} else if zone := sourceLegacyTrailingZone.FindStringSubmatch(word); zone != nil {
		word = strings.TrimSuffix(word, zone[0])
		local, offset = false, sourceZoneHours[zone[1]]*60
	}
	year, month, day, valid := parseSourceLegacyDay(strings.TrimSpace(word))
	if !valid {
		return 0, false
	}
	return sourceDateInstant(year, month, day, hour, minute, second, millis, offset, local)
}

func parseSourceLegacyDay(word string) (int, int, int, bool) {
	year, month, day := 2001, 1, 1
	if match := sourceLegacyDate.FindStringSubmatch(word); match != nil {
		a, b := atoi(match[1], 0), atoi(match[2], 0)
		if a > 31 || a == 0 || len(match[1]) >= 4 {
			year, month, day = a, b, atoi(match[3], 1)
		} else {
			month, day, year = a, b, atoi(match[3], 2001)
		}
	} else if names := sourceLegacyName.FindAllStringIndex(word, -1); len(names) != 0 {
		return parseSourceNamedDay(word, names)
	} else {
		n, err := strconv.Atoi(word)
		if err != nil || n < 0 || n >= 1000000 {
			return 0, 0, 0, false
		}
		switch {
		case n == 0:
			year = 2000
		case n <= 12:
			month = n
		case n <= 31:
			return 0, 0, 0, false
		default:
			year = n
		}
	}
	return sourceLegacyYear(year), month, day, true
}

func parseSourceNamedDay(word string, names [][]int) (int, int, int, bool) {
	month := 0
	var text strings.Builder
	end := 0
	for _, bounds := range names {
		start := bounds[0]
		text.WriteString(word[end:start])
		end = bounds[1]
		name := word[start:end]
		if len(name) >= 3 && legacyMonth(name[:3]) != 0 {
			if month != 0 {
				return 0, 0, 0, false
			}
			month = legacyMonth(name[:3])
			text.WriteByte(' ')
		} else if strings.IndexAny(word[:start], "0123456789") >= 0 ||
			(end < len(word) && word[end] >= '0' && word[end] <= '9') {
			return 0, 0, 0, false
		}
	}
	text.WriteString(word[end:])
	digits := strings.Trim(text.String(), " ,./-")
	if month == 0 {
		return parseSourceLegacyDay(digits)
	}
	fields := strings.FieldsFunc(digits, func(r rune) bool { return strings.ContainsRune(" ,./-", r) })
	if len(fields) == 0 || len(fields) > 3 || strings.Contains(word, "--") {
		return 0, 0, 0, false
	}
	numbers := []int{}
	for _, field := range fields {
		n, err := strconv.Atoi(field)
		if err != nil || n < 0 || n >= 1000000 {
			return 0, 0, 0, false
		}
		numbers = append(numbers, n)
	}
	year, day := numbers[0], 1
	if year > 0 && year <= 31 {
		day, year = year, 2001
		if len(numbers) > 1 {
			year = numbers[1]
		}
	} else if len(numbers) > 1 {
		day = numbers[1]
	}
	return sourceLegacyYear(year), month, day, true
}

func sourceLegacyYear(year int) int {
	switch {
	case year < 50:
		return year + 2000
	case year < 100:
		return year + 1900
	default:
		return year
	}
}
