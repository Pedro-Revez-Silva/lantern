package jsdate

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	msPerDay    = 86400000
	maxInstant  = 8.64e15
	familyShape = `^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})$`
	dateShape   = `^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$`
	utcShape    = `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$`
)

var (
	family       = regexp.MustCompile(familyShape)
	zonedSQLite  = regexp.MustCompile(`^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})$`)
	dateOnly     = regexp.MustCompile(dateShape)
	utcString    = regexp.MustCompile(utcShape)
	legacyDay    = regexp.MustCompile(`^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$`)
	monthNames   = []string{"Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"}
	ErrTimeRange = errors.New("jsdate: the time value is outside the range a JavaScript Date holds")
)

func Known(text string) bool {
	if match := dateOnly.FindStringSubmatch(text); match != nil {
		month, day := atoi(match[2], 1), atoi(match[3], 1)
		return match[1][0] != '0' && month >= 1 && month <= 12 && day >= 1 && day <= 31
	}
	if match := utcString.FindStringSubmatch(text); match != nil {
		day, hour, minute, second := atoi(match[1], 0), atoi(match[4], 0), atoi(match[5], 0), atoi(match[6], 0)
		return match[3][0] != '0' && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 && second <= 59
	}
	if match := legacyDay.FindStringSubmatch(text); match != nil {
		return legacyMonth(match[2]) != 0
	}
	return family.MatchString(text) || zonedSQLite.MatchString(text)
}

func atoi(text string, fallback int) int {
	if text == "" {
		return fallback
	}
	n, _ := strconv.Atoi(text)
	return n
}

func clip(instant float64) (float64, bool) {
	if math.Abs(instant) > maxInstant {
		return 0, false
	}
	return instant, true
}

func parseDate(match []string) (float64, bool) {
	number := func(i, fallback int) int {
		if match[i] == "" {
			return fallback
		}
		n, _ := strconv.Atoi(match[i])
		return n
	}
	year, month, day := number(1, 0), number(2, 1), number(3, 1)
	if month < 1 || month > 12 || day < 1 || day > 31 {
		return 0, false
	}
	return clip(float64((daysFromCivil(int64(year), int64(month), 1) + int64(day-1)) * msPerDay))
}

func parseUTCString(match []string) (float64, bool) {
	day, _ := strconv.Atoi(match[1])
	month := 0
	for i, name := range monthNames {
		if name == match[2] {
			month = i + 1
		}
	}
	year, _ := strconv.Atoi(match[3])
	switch {
	case year < 50:
		year += 2000
	case year < 100:
		year += 1900
	}
	hour, _ := strconv.Atoi(match[4])
	minute, _ := strconv.Atoi(match[5])
	second, _ := strconv.Atoi(match[6])
	if day < 1 || day > 31 || hour > 24 || minute > 59 || second > 59 || hour == 24 && (minute != 0 || second != 0) {
		return 0, false
	}
	days := daysFromCivil(int64(year), int64(month), 1) + int64(day-1)
	return clip(float64(days*msPerDay + int64(hour)*3600000 + int64(minute)*60000 + int64(second)*1000))
}

func legacyMonth(text string) int {
	return slices.IndexFunc(monthNames, func(name string) bool { return strings.EqualFold(name, text) }) + 1
}

func parseLegacyDay(match []string) (float64, bool) {
	day, month, year := atoi(match[1], 0), legacyMonth(match[2]), atoi(match[3], 0)
	if day < 1 || day > 31 || month == 0 {
		return 0, false
	}
	switch {
	case year < 50:
		year += 2000
	case year < 100:
		year += 1900
	}
	localMidnight := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	_, previous := localMidnight.Add(-24 * time.Hour).In(time.Local).Zone()
	first := localMidnight.Add(-time.Duration(previous) * time.Second)
	if _, offset := first.In(time.Local).Zone(); offset == previous {
		return clip(float64(first.UnixMilli()))
	}
	_, next := localMidnight.Add(24 * time.Hour).In(time.Local).Zone()
	second := localMidnight.Add(-time.Duration(next) * time.Second)
	if _, offset := second.In(time.Local).Zone(); offset == next {
		return clip(float64(second.UnixMilli()))
	}
	return clip(float64(first.UnixMilli()))
}

func Parse(text string) (float64, bool) {
	if !Known(text) {
		return 0, false
	}
	if match := dateOnly.FindStringSubmatch(text); match != nil {
		return parseDate(match)
	}
	if match := utcString.FindStringSubmatch(text); match != nil {
		return parseUTCString(match)
	}
	if match := legacyDay.FindStringSubmatch(text); match != nil {
		return parseLegacyDay(match)
	}
	if zonedSQLite.MatchString(text) {
		return parseSourceLegacy(text)
	}
	match := family.FindStringSubmatch(text)
	if match == nil {
		return 0, false
	}
	number := func(i int) int {
		n, _ := strconv.Atoi(match[i])
		return n
	}
	year, month, day := number(1), number(2), number(3)
	hour, minute, second := number(4), number(5), number(6)
	fraction := match[7]
	if month < 1 || month > 12 || day < 1 || day > 31 || hour > 24 || minute > 59 || second > 59 {
		return 0, false
	}
	if hour == 24 && (minute != 0 || second != 0 || strings.Trim(fraction, "0") != "") {
		return 0, false
	}
	millis := 0
	if fraction != "" {
		millis, _ = strconv.Atoi((fraction + "00")[:3])
	}
	offset := 0
	if zone := match[8]; zone != "Z" {
		zh, _ := strconv.Atoi(zone[1:3])
		zm, _ := strconv.Atoi(zone[len(zone)-2:])
		if zh > 23 || zm > 59 {
			return 0, false
		}
		offset = zh*60 + zm
		if zone[0] == '-' {
			offset = -offset
		}
	}
	days := daysFromCivil(int64(year), int64(month), 1) + int64(day-1)
	instant := float64(days*msPerDay + int64(hour)*3600000 + int64(minute)*60000 + int64(second)*1000 + int64(millis) - int64(offset)*60000)
	if math.Abs(instant) > maxInstant {
		return 0, false
	}
	return instant, true
}

func ISOString(instant float64) (string, error) {
	if math.IsNaN(instant) || math.IsInf(instant, 0) || math.Abs(instant) > maxInstant {
		return "", ErrTimeRange
	}
	ms := int64(math.Trunc(instant))
	days := floorDiv(ms, msPerDay)
	within := ms - days*msPerDay
	year, month, day := civilFromDays(days)
	clock := fmt.Sprintf("-%02d-%02dT%02d:%02d:%02d.%03dZ", month, day, within/3600000, within/60000%60, within/1000%60, within%1000)
	switch {
	case year < 0:
		return fmt.Sprintf("-%06d", -year) + clock, nil
	case year > 9999:
		return fmt.Sprintf("+%06d", year) + clock, nil
	}
	return fmt.Sprintf("%04d", year) + clock, nil
}

func floorDiv(a, b int64) int64 {
	q := a / b
	if (a%b != 0) && ((a < 0) != (b < 0)) {
		q--
	}
	return q
}

func daysFromCivil(y, m, d int64) int64 {
	if m <= 2 {
		y--
	}
	era := floorDiv(y, 400)
	yoe := y - era*400
	mp := (m + 9) % 12
	doy := (153*mp+2)/5 + d - 1
	doe := yoe*365 + yoe/4 - yoe/100 + doy
	return era*146097 + doe - 719468
}

func civilFromDays(z int64) (int64, int64, int64) {
	z += 719468
	era := floorDiv(z, 146097)
	doe := z - era*146097
	yoe := (doe - doe/1460 + doe/36524 - doe/146096) / 365
	y := yoe + era*400
	doy := doe - (365*yoe + yoe/4 - yoe/100)
	mp := (5*doy + 2) / 153
	d := doy - (153*mp+2)/5 + 1
	m := mp + 3
	if m > 12 {
		m -= 12
	}
	if m <= 2 {
		y++
	}
	return y, m, d
}
