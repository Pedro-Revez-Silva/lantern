package api

import (
	"math"
	"regexp"
	"slices"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

type Check func(any) (any, bool)

type Field struct {
	Name     string
	Check    Check
	Optional bool
}

func Shape(body any, fields ...Field) (*jsjson.Object, error) {
	input, ok := body.(*jsjson.Object)
	if !ok {
		return nil, invalidFields()
	}
	output := jsjson.NewObject()
	for _, field := range fields {
		value, present := input.Get(field.Name)
		if !present && field.Optional {
			continue
		}
		if !present {
			return nil, invalidFields()
		}
		checked, ok := field.Check(value)
		if !ok {
			return nil, invalidFields()
		}
		output.Set(field.Name, checked)
	}
	return output, nil
}

func StrictShape(body any, fields ...Field) (*jsjson.Object, error) {
	input, ok := body.(*jsjson.Object)
	if !ok {
		return nil, invalidFields()
	}
	for _, key := range input.Keys() {
		if !slices.ContainsFunc(fields, func(field Field) bool { return field.Name == key }) {
			return nil, invalidFields()
		}
	}
	return Shape(body, fields...)
}

func Boolean() Check {
	return func(value any) (any, bool) {
		flag, ok := value.(bool)
		return flag, ok
	}
}

type TextRule func(string) (string, bool)

func Text(rules ...TextRule) Check {
	return func(value any) (any, bool) {
		text, ok := value.(string)
		if !ok {
			return nil, false
		}
		for _, rule := range rules {
			if text, ok = rule(text); !ok {
				return nil, false
			}
		}
		return text, true
	}
}

func Trim(text string) (string, bool) {
	return jsstring.Trim(text), true
}

func Length(minimum, maximum int) TextRule {
	return func(text string) (string, bool) {
		count := jsstring.CodePoints(text)
		return text, count >= minimum && count <= maximum
	}
}

func Matches(pattern *regexp.Regexp) TextRule {
	return func(text string) (string, bool) {
		return text, pattern.MatchString(text)
	}
}

func OneOf(values ...string) Check {
	return func(value any) (any, bool) {
		text, ok := value.(string)
		return text, ok && slices.Contains(values, text)
	}
}

func Integer(minimum, maximum float64) Check {
	return func(value any) (any, bool) {
		number, ok := value.(float64)
		if !ok || math.IsInf(number, 0) || number != math.Trunc(number) || math.Abs(number) > 1<<53-1 {
			return nil, false
		}
		return number, number >= minimum && number <= maximum
	}
}

func Nullable(check Check) Check {
	return func(value any) (any, bool) {
		if value == nil {
			return nil, true
		}
		return check(value)
	}
}
