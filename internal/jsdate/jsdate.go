package jsdate

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

const (
	msPerDay    = 86400000
	maxInstant  = 8.64e15
	familyShape = `^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$`
)

var (
	family       = regexp.MustCompile(familyShape)
	ErrTimeRange = errors.New("jsdate: the time value is outside the range a JavaScript Date holds")
)

func Known(text string) bool {
	return family.MatchString(text)
}

func Parse(text string) (float64, bool) {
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
		zm, _ := strconv.Atoi(zone[4:6])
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
