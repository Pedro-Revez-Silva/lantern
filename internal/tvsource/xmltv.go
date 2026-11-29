package tvsource

import (
	"encoding/xml"
	"errors"
	"io"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"lantern/internal/jsdate"
	"lantern/internal/jsstring"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

type Guide struct {
	Channels   []GuideChannel
	Programmes []Programme
}

type GuideChannel struct {
	ID   string
	Name string
}

type Programme struct {
	GuideID     string
	Title       string
	Description string
	Start       string
	End         *string
	DeclaredEnd *string
	Category    string
	Ratings     []Rating
	Evidence    *Evidence
}

type Rating struct {
	System string `json:"system"`
	Value  string `json:"value"`
}

type element struct {
	name     xml.Name
	attrs    []xml.Attr
	children []element
	text     string
}

var (
	entityDeclaration = regexp.MustCompile(`(?i)<!ENTITY\b`)
	xmlContent        = regexp.MustCompile(`(?s)<!--.*?-->|<!\[CDATA\[.*?\]\]>|&`)
	validEntity       = regexp.MustCompile(`^&(?:[\w]{1,20}|#(?:[0-9]*|x[0-9a-fA-F]*));`)
	textEntity        = regexp.MustCompile(`(?i)&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);`)
	tvTime            = regexp.MustCompile(`^(\d{8}(?:\d{2}){0,3})(?:\s*([+-]\d{4}|UTC|GMT|BST|CET|CEST|EST|EDT|PST|PDT|JST))?$`)
	offsetMinutes     = map[string]int{"": 0, "UTC": 0, "GMT": 0, "BST": 60, "CET": 60, "CEST": 120, "EST": -300, "EDT": -240, "PST": -480, "PDT": -420, "JST": 540}
	plainEntity       = map[string]string{"amp": "&", "lt": "<", "gt": ">", "quot": `"`, "apos": "'"}
	invalidXML        = errors.New("invalid XMLTV document")
)

func ParseGuide(text string) (Guide, error) {
	var guide Guide
	if jsstring.Length(text) > GuideBytes || entityDeclaration.MatchString(text) {
		return guide, invalidXML
	}
	text = xmlContent.ReplaceAllStringFunc(text, func(m string) string {
		if m == "&" {
			return "&amp;"
		}
		if strings.HasPrefix(m, "<!--") {
			return ""
		}
		return m
	})
	text = strings.TrimPrefix(text, "\uFEFF")
	decoder := guideXML{Decoder: xml.NewDecoder(strings.NewReader(text)), source: text}
	decoder.CharsetReader = func(_ string, source io.Reader) (io.Reader, error) { return source, nil }
	names := make(map[string]bool)
	foundRoot, foundTV := false, false
	var programmes []element
	for {
		token, raw, err := decoder.next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return guide, invalidXML
		}
		start, ok := token.(xml.StartElement)
		if !ok {
			if data, ok := token.(xml.CharData); ok && jsstring.Trim(string(data)) != "" {
				return guide, invalidXML
			}
			continue
		}
		isTV := start.Name == (xml.Name{Local: "tv"})
		selfClosing := strings.HasSuffix(raw, "/>")
		if !uniqueAttrs(start.Attr) || (isTV && foundTV) || (!selfClosing && foundRoot) {
			return guide, invalidXML
		}
		foundRoot = foundRoot || !selfClosing
		content := len(start.Attr) > 0
		for {
			token, _, err := decoder.next()
			if err != nil {
				return guide, invalidXML
			}
			if end, ok := token.(xml.EndElement); ok {
				if end.Name != start.Name {
					return guide, invalidXML
				}
				break
			}
			if chars, ok := token.(xml.CharData); ok {
				content = content || jsstring.Trim(string(chars)) != ""
			}
			child, ok := token.(xml.StartElement)
			if !ok {
				continue
			}
			content = true
			node, err := readElement(decoder, child, 0, isTV)
			if err != nil {
				return guide, err
			}
			if !isTV || child.Name.Space != "" {
				continue
			}
			switch child.Name.Local {
			case "channel":
				id, name := xmlText(node.attr("id")), clipped(node.value("display-name"), 200)
				if id == "" || jsstring.Length(id) > 512 || names[id] {
					return guide, invalidXML
				}
				addGuideChannel(&guide, names, id, name)
			case "programme":
				programmes = append(programmes, node)
				if len(programmes) > 100000 {
					return guide, invalidXML
				}
			}
			if len(names) > 10000 {
				return guide, invalidXML
			}
		}
		foundTV = foundTV || isTV && content
	}
	if !foundTV {
		return guide, invalidXML
	}
	for _, node := range programmes {
		programme, valid, err := xmlProgramme(node)
		if err != nil {
			return guide, err
		}
		if !valid {
			continue
		}
		if !names[programme.GuideID] {
			addGuideChannel(&guide, names, programme.GuideID, "")
			if len(names) > 10000 {
				return guide, invalidXML
			}
		}
		guide.Programmes = append(guide.Programmes, programme)
	}
	collator := collate.New(language.English)
	sort.SliceStable(guide.Programmes, func(i, j int) bool {
		a, b := guide.Programmes[i], guide.Programmes[j]
		if order := collator.CompareString(a.GuideID, b.GuideID); order != 0 {
			return order < 0
		}
		return a.Start < b.Start
	})
	for i := 0; i+1 < len(guide.Programmes); i++ {
		p, next := &guide.Programmes[i], guide.Programmes[i+1]
		if p.End == nil && p.GuideID == next.GuideID && p.Start < next.Start {
			p.End = &next.Start
		}
	}
	return guide, nil
}

func addGuideChannel(guide *Guide, names map[string]bool, id, name string) {
	if name == "" {
		name = id
	}
	names[id] = true
	guide.Channels = append(guide.Channels, GuideChannel{ID: id, Name: name})
}

type guideXML struct {
	*xml.Decoder
	source string
}

func (d guideXML) next() (xml.Token, string, error) {
	offset := d.InputOffset()
	token, err := d.RawToken()
	if err != nil {
		return token, "", err
	}
	raw := d.source[offset:d.InputOffset()]
	if chars, ok := token.(xml.CharData); ok && !strings.HasPrefix(raw, "<![CDATA[") {
		text := string(chars)
		for pos := strings.IndexByte(text, '&'); pos >= 0; pos = strings.IndexByte(text, '&') {
			entity := validEntity.FindString(text[pos:])
			if entity == "" {
				return nil, "", invalidXML
			}
			text = text[pos+len(entity):]
		}
	}
	return token, raw, nil
}

func readElement(d guideXML, start xml.StartElement, depth int, retain bool) (element, error) {
	item := element{name: start.Name, attrs: start.Attr}
	if depth > 128 || !uniqueAttrs(start.Attr) {
		return item, invalidXML
	}
	var text strings.Builder
	var discarded bool
	for {
		token, raw, err := d.next()
		if err != nil {
			return item, invalidXML
		}
		switch child := token.(type) {
		case xml.EndElement:
			if child.Name != start.Name {
				return item, invalidXML
			}
			item.text = text.String()
			if discarded && len(item.children) == 0 {
				item.children = []element{{}}
			}
			return item, nil
		case xml.StartElement:
			keep := retain && depth < 2
			next, err := readElement(d, child, depth+1, keep)
			if err != nil {
				return item, err
			}
			if keep {
				item.children = append(item.children, next)
			} else {
				discarded = true
			}
		case xml.CharData:
			if retain {
				part := string(child)
				if !strings.HasPrefix(raw, "<![CDATA[") {
					part = jsstring.Trim(part)
				}
				text.WriteString(part)
			}
		}
	}
}

func uniqueAttrs(attrs []xml.Attr) bool {
	if len(attrs) < 2 {
		return true
	}
	seen := make(map[xml.Name]bool, len(attrs))
	for _, attr := range attrs {
		if seen[attr.Name] {
			return false
		}
		seen[attr.Name] = true
	}
	return true
}

func (e element) attr(name string) string {
	for _, attr := range e.attrs {
		if attr.Name == (xml.Name{Local: name}) {
			return jsstring.Trim(attr.Value)
		}
	}
	return ""
}

func (e element) value(name string) string {
	for _, child := range e.children {
		if child.name == (xml.Name{Local: name}) {
			return child.valueText()
		}
	}
	return ""
}

func (e element) valueText() string {
	if e.text == "" && (len(e.children) > 0 || len(e.attrs) > 0) {
		return "[object Object]"
	}
	return xmlText(e.text)
}

func xmlText(text string) string {
	return textEntity.ReplaceAllStringFunc(text, func(raw string) string {
		key := raw[1 : len(raw)-1]
		if plain := plainEntity[key]; plain != "" {
			return plain
		}
		var code uint64
		if strings.HasPrefix(key, "#x") {
			code, _ = strconv.ParseUint(key[2:], 16, 32)
		} else if strings.HasPrefix(key, "#") {
			code, _ = strconv.ParseUint(key[1:], 10, 32)
		}
		if code == 0 || code > 0x10ffff {
			return raw
		}
		if code >= 0xD800 && code <= 0xDFFF {
			return jsstring.FromUnits([]uint16{uint16(code)})
		}
		return string(rune(code))
	})
}

func parseTVTime(input string) string {
	match := tvTime.FindStringSubmatch(jsstring.Trim(input))
	if match == nil {
		return ""
	}
	components := match[1] + strings.Repeat("0", 14-len(match[1]))
	date, err := time.Parse("20060102150405", components)
	if err != nil || date.Year() < 1970 {
		return ""
	}
	offset, ok := offsetMinutes[match[2]]
	if !ok {
		tz := match[2]
		hours, _ := strconv.Atoi(tz[1:3])
		minutes, _ := strconv.Atoi(tz[3:5])
		if hours > 23 || minutes > 59 {
			return ""
		}
		offset = hours*60 + minutes
		if tz[0] == '-' {
			offset = -offset
		}
	}
	date = date.Add(-time.Duration(offset) * time.Minute)
	iso, _ := jsdate.ISOString(float64(date.UnixMilli()))
	return iso
}

func xmlProgramme(e element) (Programme, bool, error) {
	p := Programme{
		GuideID: xmlText(e.attr("channel")), Title: clipped(e.value("title"), 300),
		Start: parseTVTime(e.attr("start")), Ratings: []Rating{},
	}
	if jsstring.Length(p.GuideID) > 512 {
		return p, false, invalidXML
	}
	if p.Start == "" || p.Title == "" || p.GuideID == "" {
		return p, false, nil
	}
	if stop := e.attr("stop"); stop != "" {
		end := parseTVTime(stop)
		if end == "" || end <= p.Start {
			return p, false, nil
		}
		p.End, p.DeclaredEnd = &end, &end
	}
	p.Description, p.Category = clipped(e.value("desc"), 3000), clipped(e.value("category"), 100)
	for _, child := range e.children {
		if child.name != (xml.Name{Local: "rating"}) {
			continue
		}
		r := Rating{child.attr("system"), jsstring.Trim(child.value("value"))}
		p.Ratings = append(p.Ratings, r)
		if jsstring.Length(r.System) > 100 || jsstring.Length(r.Value) > 100 || len(p.Ratings) > 32 {
			return p, false, invalidXML
		}
	}
	p.Evidence = episodeEvidence(e.children)
	return p, true, nil
}
