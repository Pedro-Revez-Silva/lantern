package jsjson

import (
	"errors"
	"strconv"
	"unicode/utf8"

	"lantern/internal/jsstring"
)

var ErrSyntax = errors.New("not valid JSON text")

func Parse(text string) (any, error) {
	return parse(text, false)
}

func ParseWithDiagnostics(text string) (any, error) {
	return parse(text, true)
}

func parse(text string, diagnostics bool) (any, error) {
	p := parser{text: text, diagnostics: diagnostics}
	p.skipSpace()
	value, err := p.value()
	if err != nil {
		return nil, err
	}
	p.skipSpace()
	if p.at < len(p.text) {
		return nil, p.syntax("Unexpected non-whitespace character after JSON", p.at)
	}
	return value, nil
}

type parser struct {
	text        string
	at          int
	diagnostics bool
}

func (p *parser) skipSpace() {
	for p.at < len(p.text) {
		switch p.text[p.at] {
		case ' ', '\t', '\n', '\r':
			p.at++
		default:
			return
		}
	}
}

func (p *parser) value() (any, error) {
	if p.at >= len(p.text) {
		return nil, p.unexpected()
	}
	c := p.text[p.at]
	switch {
	case c == '{':
		return p.object()
	case c == '[':
		return p.array()
	case c == '"':
		return p.string()
	case c == '-' || (c >= '0' && c <= '9'):
		return p.number()
	}
	for _, literal := range []struct {
		word  string
		value any
	}{{"true", true}, {"false", false}, {"null", nil}} {
		if c == literal.word[0] {
			for i := range len(literal.word) {
				if !p.consume(literal.word[i]) {
					return nil, p.unexpected()
				}
			}
			return literal.value, nil
		}
	}
	return nil, p.unexpected()
}

func (p *parser) object() (any, error) {
	p.at++
	object := NewObject()
	p.skipSpace()
	if p.consume('}') {
		return object, nil
	}
	keyError := "Expected property name or '}' in JSON"
	for {
		p.skipSpace()
		if p.at >= len(p.text) || p.text[p.at] != '"' {
			return nil, p.syntax(keyError, p.at)
		}
		key, err := p.string()
		if err != nil {
			return nil, err
		}
		p.skipSpace()
		if !p.consume(':') {
			return nil, p.syntax("Expected ':' after property name in JSON", p.at)
		}
		p.skipSpace()
		value, err := p.value()
		if err != nil {
			return nil, err
		}
		object.Set(key, value)
		p.skipSpace()
		if p.consume('}') {
			return object, nil
		}
		if !p.consume(',') {
			return nil, p.syntax("Expected ',' or '}' after property value in JSON", p.at)
		}
		keyError = "Expected double-quoted property name in JSON"
	}
}

func (p *parser) array() (any, error) {
	p.at++
	items := []any{}
	p.skipSpace()
	if p.consume(']') {
		return items, nil
	}
	for {
		p.skipSpace()
		value, err := p.value()
		if err != nil {
			return nil, err
		}
		items = append(items, value)
		p.skipSpace()
		if p.consume(']') {
			return items, nil
		}
		if !p.consume(',') {
			return nil, p.syntax("Expected ',' or ']' after array element in JSON", p.at)
		}
	}
}

func (p *parser) consume(c byte) bool {
	if p.at < len(p.text) && p.text[p.at] == c {
		p.at++
		return true
	}
	return false
}

func (p *parser) string() (string, error) {
	p.at++
	var units []uint16
	for {
		if p.at >= len(p.text) {
			return "", p.syntax("Unterminated string in JSON", p.at)
		}
		c := p.text[p.at]
		switch {
		case c == '"':
			p.at++
			return jsstring.FromUnits(units), nil
		case c < 0x20:
			return "", p.syntax("Bad control character in string literal in JSON", p.at)
		case c == '\\':
			unit, err := p.escape()
			if err != nil {
				return "", err
			}
			units = append(units, unit)
		case c < utf8.RuneSelf:
			units = append(units, uint16(c))
			p.at++
		default:
			_, size := jsstring.DecodeRune(p.text[p.at:])
			units = append(units, jsstring.Units(p.text[p.at:p.at+size])...)
			p.at += size
		}
	}
}

func (p *parser) escape() (uint16, error) {
	p.at++
	if p.at >= len(p.text) {
		return 0, p.unexpected()
	}
	c := p.text[p.at]
	if c >= utf8.RuneSelf {
		if r, _ := jsstring.DecodeRune(p.text[p.at:]); r > 0xff {
			return 0, p.unexpected()
		}
	}
	p.at++
	switch c {
	case '"', '\\', '/':
		return uint16(c), nil
	case 'b':
		return '\b', nil
	case 'f':
		return '\f', nil
	case 'n':
		return '\n', nil
	case 'r':
		return '\r', nil
	case 't':
		return '\t', nil
	case 'u':
		start := p.at
		for range 4 {
			if p.at == len(p.text) || !isHexDigit(p.text[p.at]) {
				return 0, p.syntax("Bad Unicode escape in JSON", p.at)
			}
			p.at++
		}
		value, _ := strconv.ParseUint(p.text[start:p.at], 16, 16)
		return uint16(value), nil
	}
	return 0, p.syntax("Bad escaped character in JSON", p.at-1)
}

func isHexDigit(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

func (p *parser) number() (any, error) {
	start := p.at
	p.consume('-')
	switch {
	case p.consume('0'):
		if p.at < len(p.text) && p.text[p.at] >= '0' && p.text[p.at] <= '9' {
			return nil, p.unexpected()
		}
	case p.digits() == 0:
		return nil, p.syntax("No number after minus sign in JSON", p.at)
	}
	if p.consume('.') && p.digits() == 0 {
		return nil, p.syntax("Unterminated fractional number in JSON", p.at)
	}
	if p.consume('e') || p.consume('E') {
		if !p.consume('+') {
			p.consume('-')
		}
		if p.digits() == 0 {
			return nil, p.syntax("Exponent part is missing a number in JSON", p.at)
		}
	}
	value, err := strconv.ParseFloat(p.text[start:p.at], 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return nil, ErrSyntax
	}
	return value, nil
}

func (p *parser) digits() int {
	start := p.at
	for p.at < len(p.text) && p.text[p.at] >= '0' && p.text[p.at] <= '9' {
		p.at++
	}
	return p.at - start
}
