package jsjson

import (
	"errors"
	"strconv"
	"unicode/utf8"

	"lantern/internal/jsstring"
)

var ErrSyntax = errors.New("not valid JSON text")

func Parse(text string) (any, error) {
	p := parser{text: text}
	p.skipSpace()
	value, err := p.value()
	if err != nil {
		return nil, err
	}
	p.skipSpace()
	if p.at < len(p.text) {
		return nil, ErrSyntax
	}
	return value, nil
}

type parser struct {
	text string
	at   int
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
		return nil, ErrSyntax
	}
	switch c := p.text[p.at]; {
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
		if len(p.text)-p.at >= len(literal.word) && p.text[p.at:p.at+len(literal.word)] == literal.word {
			p.at += len(literal.word)
			return literal.value, nil
		}
	}
	return nil, ErrSyntax
}

func (p *parser) object() (any, error) {
	p.at++
	object := NewObject()
	p.skipSpace()
	if p.consume('}') {
		return object, nil
	}
	for {
		p.skipSpace()
		if p.at >= len(p.text) || p.text[p.at] != '"' {
			return nil, ErrSyntax
		}
		key, err := p.string()
		if err != nil {
			return nil, err
		}
		p.skipSpace()
		if !p.consume(':') {
			return nil, ErrSyntax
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
			return nil, ErrSyntax
		}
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
			return nil, ErrSyntax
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
			return "", ErrSyntax
		}
		c := p.text[p.at]
		switch {
		case c == '"':
			p.at++
			return jsstring.FromUnits(units), nil
		case c < 0x20:
			return "", ErrSyntax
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
		return 0, ErrSyntax
	}
	c := p.text[p.at]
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
		if len(p.text)-p.at < 4 {
			return 0, ErrSyntax
		}
		value, err := strconv.ParseUint(p.text[p.at:p.at+4], 16, 16)
		if err != nil || !hexDigits(p.text[p.at:p.at+4]) {
			return 0, ErrSyntax
		}
		p.at += 4
		return uint16(value), nil
	}
	return 0, ErrSyntax
}

func hexDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') && !(c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

func (p *parser) number() (any, error) {
	start := p.at
	p.consume('-')
	switch {
	case p.consume('0'):
	case p.digits() == 0:
		return nil, ErrSyntax
	}
	if p.consume('.') && p.digits() == 0 {
		return nil, ErrSyntax
	}
	if p.consume('e') || p.consume('E') {
		if !p.consume('+') {
			p.consume('-')
		}
		if p.digits() == 0 {
			return nil, ErrSyntax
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
