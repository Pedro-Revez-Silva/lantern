package jsjson

import (
	"errors"
	"fmt"

	"lantern/internal/jsstring"
)

func (p *parser) syntax(message string, at int) error {
	if !p.diagnostics {
		return ErrSyntax
	}
	prefix := jsstring.Units(p.text[:at])
	line, column := 1, 1
	for i, unit := range prefix {
		switch unit {
		case '\r':
			line, column = line+1, 1
		case '\n':
			if i == 0 || prefix[i-1] != '\r' {
				line++
			}
			column = 1
		default:
			column++
		}
	}
	return fmt.Errorf("%s at position %d (line %d column %d)", message, len(prefix), line, column)
}

func (p *parser) unexpected() error {
	if !p.diagnostics {
		return ErrSyntax
	}
	if p.at == len(p.text) {
		return errors.New("Unexpected end of JSON input")
	}
	switch token := p.text[p.at]; {
	case token >= '0' && token <= '9' || token == '-':
		return p.syntax("Unexpected number in JSON", p.at)
	case token == '"':
		return p.syntax("Unexpected string in JSON", p.at)
	}
	switch p.text {
	case "undefined", "NaN", "Infinity", "[object Object]":
		return fmt.Errorf("\"%s\" is not valid JSON", p.text)
	}
	units := jsstring.Units(p.text)
	at := len(jsstring.Units(p.text[:p.at]))
	token := jsstring.WellFormed(jsstring.FromUnits(units[at : at+1]))
	start, end := 0, len(units)
	if end > 20 {
		start, end = max(0, at-10), min(end, at+10)
	}
	context := "\"" + jsstring.WellFormed(jsstring.FromUnits(units[start:end])) + "\""
	if start > 0 {
		context = "..." + context
	}
	if end < len(units) {
		context += "..."
	}
	return fmt.Errorf("Unexpected token '%s', %s is not valid JSON", token, context)
}
