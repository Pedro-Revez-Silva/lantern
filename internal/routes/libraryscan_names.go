package routes

import (
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"lantern/internal/catalogue"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/nodepath"
)

const scanLetters = `\pL\x{88f}\x{c5c}\x{cdc}\x{1c89}-\x{1c8a}\x{a7cb}-\x{a7cf}\x{a7d2}\x{a7d4}\x{a7da}-\x{a7dc}\x{a7f1}` +
	`\x{105c0}-\x{105f3}\x{10940}-\x{10959}\x{10d4a}-\x{10d65}\x{10d6f}-\x{10d85}\x{10ec2}-\x{10ec7}` +
	`\x{11380}-\x{11389}\x{1138b}\x{1138e}\x{11390}-\x{113b5}\x{113b7}\x{113d1}\x{113d3}\x{11bc0}-\x{11be0}\x{11db0}-\x{11ddb}` +
	`\x{13460}-\x{143fa}\x{16100}-\x{1611d}\x{16d40}-\x{16d6c}\x{16ea0}-\x{16eb8}\x{16ebb}-\x{16ed3}\x{16ff2}-\x{16ff3}` +
	`\x{187f8}-\x{187ff}\x{18cff}\x{18d09}-\x{18d1e}\x{18d80}-\x{18df2}\x{1e5d0}-\x{1e5ed}\x{1e5f0}\x{1e6c0}-\x{1e6de}` +
	`\x{1e6e0}-\x{1e6e2}\x{1e6e4}-\x{1e6e5}\x{1e6e7}-\x{1e6ed}\x{1e6f0}-\x{1e6f4}\x{1e6fe}-\x{1e6ff}\x{2b73a}-\x{2b73f}` +
	`\x{2cea2}-\x{2cead}\x{2ebf0}-\x{2ee5d}\x{323b0}-\x{33479}`
const scanNumbers = `\pN\x{10d40}-\x{10d49}\x{116d0}-\x{116e3}\x{11bf0}-\x{11bf9}\x{11de0}-\x{11de9}\x{16130}-\x{16139}` +
	`\x{16d70}-\x{16d79}\x{16ff4}-\x{16ff6}\x{1ccf0}-\x{1ccf9}\x{1e5f1}-\x{1e5fa}`
const scanNonAlphanumeric = `[^` + scanLetters + scanNumbers + `]*`

const scanSpace = `[\x09-\x0d\x20\x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]`

var (
	scanMarker          = regexp.MustCompile(`[ ._-](?:[sS][0-9]{1,3}[ ._-]*[eE][0-9]{1,4}|[0-9]{1,3}[xX][0-9]{1,4})`)
	scanSE              = regexp.MustCompile(`(?:^|[^A-Za-z0-9])(?:[sS]([0-9]{1,3})[ ._-]*[eE]([0-9]{1,4})|([0-9]{1,3})[xX]([0-9]{1,4}))`)
	scanMoreEpisodes    = regexp.MustCompile(`^` + scanNonAlphanumeric + `(?:[eE]|[-\x{2010}-\x{2015}\x{2212}])` + scanNonAlphanumeric + `[` + scanNumbers + `]`)
	scanSeason          = regexp.MustCompile(`(?:^|[^A-Za-z0-9])(?:[sS][0-9]{1,3}|[sS][eE][aA][sS][oO][nN][ ._-]+[0-9]{1,3})(?:$|[^A-Za-z0-9])`)
	scanYear            = regexp.MustCompile(`[ (._-]((?:19|20)[0-9]{2})(?:[ )._-]|$)`)
	scanDate            = regexp.MustCompile(`(?:19|20)[0-9]{2}(?:-[0-9]{2}-[0-9]{2}|\.[0-9]{2}\.[0-9]{2})`)
	scanDateVersion     = regexp.MustCompile(`^[ ._-]*[vV][0-9]`)
	scanAbsolute        = regexp.MustCompile(` - ([0-9]+)`)
	scanResolution      = regexp.MustCompile(`^[pPiI](?:$|[^a-zA-Z])`)
	scanCoordinateRange = regexp.MustCompile(`(?i)^` + scanSpace + `*(?:[-~&+,]|and` + scanSpace + `|to` + scanSpace + `)` + scanSpace + `*[0-9]|^[vV][0-9]|^[.,][0-9]`)
	scanCoordinatePack  = regexp.MustCompile(`(?:^|[^a-zA-Z])(?:[Bb][Aa][Tt][Cc][Hh]|[Cc][Oo][Mm][Pp][Ll][Ee][Tt][Ee])(?:$|[^a-zA-Z])`)
	scanPrefixTags      = regexp.MustCompile(`^(?:` + scanSpace + `*\[[^\]]*\])+`)
	scanSuffixTags      = regexp.MustCompile(`(?:\[[^\]]*\])+$`)
	scanGroupExtension  = regexp.MustCompile(`\.(?:[Mm][Kk][Vv]|[Mm][Pp]4|[Mm]4[Vv]|[Ww][Ee][Bb][Mm]|[Mm][Oo][Vv])$`)
	scanCoordinateYear  = regexp.MustCompile(`(?:^|[ (-])((?:19|20)[0-9]{2})\)?` + scanSpace + `*$`)
	scanSpaces          = regexp.MustCompile(scanSpace + `+`)
	scanNamePart        = strings.NewReplacer(".", " ", "_", " ")
)

type scanNumber struct {
	season, episode, index int
}

type scanCoordinateName struct {
	sourceCoordinate
	index int
}

func scanDigitAt(name string, index int) bool {
	return index >= 0 && index < len(name) && '0' <= name[index] && name[index] <= '9'
}

func scanASCIIWord(c byte) bool {
	return 'A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9'
}

func scanNameNumber(name string, mixed bool) *scanNumber {
	var number *scanNumber
	from := 0
	for from < len(name) {
		match := scanSE.FindStringSubmatchIndex(name[from:])
		if match == nil {
			break
		}
		start, end := from+match[0], from+match[1]
		leadingWord := start == from && from > 0 && scanASCIIWord(name[from-1]) && scanASCIIWord(name[start])
		if leadingWord || scanDigitAt(name, end) {
			from = start + 1
			continue
		}
		if number != nil || mixed || scanMoreEpisodes.MatchString(name[end:]) || scanSeason.MatchString(name[:start]+" "+name[end:]) {
			return nil
		}
		season, episode := 2, 4
		if match[season] < 0 {
			season, episode = 6, 8
		}
		s, _ := strconv.Atoi(name[from+match[season] : from+match[season+1]])
		e, _ := strconv.Atoi(name[from+match[episode] : from+match[episode+1]])
		number = &scanNumber{season: s, episode: e, index: start}
		from = end
	}
	return number
}

func scanNameCoordinate(name string) (*scanCoordinateName, bool) {
	var found []scanCoordinateName
	var dates [][2]int
	for _, match := range scanDate.FindAllStringIndex(name, -1) {
		start, end := match[0], match[1]
		raw := name[start:end]
		if scanDigitAt(name, start-1) || scanDigitAt(name, end) {
			continue
		}
		coordinate, err := parseCoordinate("date", strings.ReplaceAll(raw, ".", "-"))
		if err != nil || scanDateVersion.MatchString(name[end:]) {
			return nil, true
		}
		dates = append(dates, [2]int{start, end})
		found = append(found, scanCoordinateName{coordinate, start})
	}
	for _, match := range scanAbsolute.FindAllStringSubmatchIndex(name, -1) {
		start, end := match[0], match[1]
		before, _ := utf8.DecodeLastRuneInString(name[:start])
		if start == 0 || jsstring.Trim(string(before)) == "" {
			continue
		}
		inDate := false
		for _, span := range dates {
			inDate = inDate || span[0] <= start+3 && start+3 < span[1]
		}
		tail := name[end:]
		if inDate || scanResolution.MatchString(tail) {
			continue
		}
		if scanCoordinateRange.MatchString(tail) {
			return nil, true
		}
		next, _ := utf8.DecodeRuneInString(tail)
		if tail != "" && next != '[' && next != '(' && jsstring.Trim(string(next)) != "" {
			continue
		}
		digits := name[match[2]:match[3]]
		value, _ := strconv.Atoi(digits)
		if len(digits) < 2 || len(digits) > 4 || len(digits) == 4 && value >= 1900 && value <= 2099 {
			continue
		}
		found = append(found, scanCoordinateName{sourceCoordinate{Kind: "absolute", Value: strconv.Itoa(value)}, start})
	}
	if len(found) == 0 {
		return nil, false
	}
	if len(found) != 1 || scanCoordinatePack.MatchString(name) || scanSeason.MatchString(name) {
		return nil, true
	}
	return &found[0], true
}

func scanNamePrefix(raw string) string {
	return jsstring.Trim(scanSpaces.ReplaceAllString(scanNamePart.Replace(raw), " "))
}

func scanCoordinateSeries(name string, coordinate *scanCoordinateName) (string, int) {
	prefix := scanNamePart.Replace(scanPrefixTags.ReplaceAllString(name[:coordinate.index], ""))
	year := 0
	if match := scanCoordinateYear.FindStringSubmatchIndex(prefix); match != nil {
		year, _ = strconv.Atoi(prefix[match[2]:match[3]])
		prefix = prefix[:match[0]]
	}
	prefix = strings.TrimRightFunc(prefix, func(r rune) bool {
		return r == '-' || r == '(' || jsstring.Trim(string(r)) == ""
	})
	return catalogue.LibraryNameKey(scanNamePrefix(prefix)), year
}

func scanGroupLabel(name string) string {
	label := scanGroupExtension.ReplaceAllString(name, "")
	return jsunicode.ToLower(jsstring.Trim(scanSuffixTags.ReplaceAllString(label, "")))
}

func scanExtension(name string) string {
	return strings.ToLower(nodepath.Ext(name))
}
