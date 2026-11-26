package parity

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"reflect"
	"sort"
	"strconv"
	"strings"
)

func compare(spec Spec, request Request, a, b observed, nameA, nameB string) ([]string, []string) {
	var differences, known []string
	differ := func(format string, args ...any) {
		differences = append(differences, fmt.Sprintf(format, args...))
	}
	if a.err != nil || b.err != nil {
		if a.err != nil {
			differ("%s failed: %v", nameA, a.err)
		}
		if b.err != nil {
			differ("%s failed: %v", nameB, b.err)
		}
		return differences, nil
	}
	if request.expectsDifferentStatuses() {
		if a.status != request.StatusA || b.status != request.StatusB {
			differ("status: %s=%d %s=%d, the request file expects %d and %d", nameA, a.status, nameB, b.status, request.StatusA, request.StatusB)
		}
		return differences, nil
	}
	if a.status != b.status {
		differ("status: %s=%d %s=%d", nameA, a.status, nameB, b.status)
	}
	if request.Status != 0 {
		for _, side := range []struct {
			name   string
			status int
		}{{nameA, a.status}, {nameB, b.status}} {
			if side.status != request.Status {
				differ("status: %s=%d, the request file expects %d", side.name, side.status, request.Status)
			}
		}
	}
	for _, rule := range spec.Headers {
		left, right := maskedValues(rule, a), maskedValues(rule, b)
		same := reflect.DeepEqual(left, right)
		if expected, ok := request.knownDifference(rule.Name); ok {
			if same {
				differ("header %s: the known difference (%s) did not occur", rule.Name, expected.Reason)
			} else {
				known = append(known, fmt.Sprintf("header %s: %s=%s %s=%s (%s)", rule.Name, nameA, showHeader(rule.Name, left), nameB, showHeader(rule.Name, right), expected.Reason))
			}
			continue
		}
		if !same {
			differ("header %s: %s=%s %s=%s", rule.Name, nameA, showHeader(rule.Name, left), nameB, showHeader(rule.Name, right))
		}
		if rule.Required && len(left) == 0 && len(right) == 0 {
			differ("header %s: required, but absent on both sides", rule.Name)
		}
	}
	rules := append(append([]FieldRule(nil), request.Fields...), spec.Fields...)
	masks := append(append([]BodyMask(nil), spec.BodyMasks...), request.BodyMasks...)
	for _, line := range compareBodies(request.Compare, rules, masks, a, b, nameA, nameB) {
		differ("body%s", line)
	}
	return differences, known
}

func maskedValues(rule HeaderRule, side observed) []string {
	values := side.header.Values(rule.Name)
	if rule.mask == nil {
		return values
	}
	masked := make([]string, len(values))
	for i, value := range values {
		masked[i] = rule.mask.ReplaceAllString(value, "<masked>")
	}
	return masked
}

func compareBodies(mode BodyComparison, rules []FieldRule, masks []BodyMask, a, b observed, nameA, nameB string) []string {
	summary := func() []string {
		return []string{fmt.Sprintf(": length %d sha256 %s vs length %d sha256 %s", a.length, a.digest[:12], b.length, b.digest[:12])}
	}
	switch mode {
	case CompareNone:
		return nil
	case CompareLength:
		if a.length != b.length {
			return summary()
		}
		return nil
	case CompareBytes:
		if a.digest != b.digest {
			return summary()
		}
		return nil
	}
	if isJSON(a) && isJSON(b) && a.complete && b.complete {
		left, errA := decodeJSON(a.body)
		right, errB := decodeJSON(b.body)
		var lines []string
		for _, side := range []struct {
			name string
			err  error
		}{{nameA, errA}, {nameB, errB}} {
			if errors.Is(side.err, errTrailingData) {
				lines = append(lines, fmt.Sprintf(" $: %s has data after the JSON value", side.name))
			}
		}
		if len(lines) > 0 {
			return lines
		}
		if errA == nil && errB == nil {
			diffJSON(nil, left, right, rules, &lines)
			lines = append(lines, missingMatches(rules, left, nameA)...)
			lines = append(lines, missingMatches(rules, right, nameB)...)
			return lines
		}
	}
	if len(masks) > 0 && a.complete && b.complete {
		left, right := masked(a.body, masks), masked(b.body, masks)
		if !bytes.Equal(left, right) {
			return []string{fmt.Sprintf(" after masks: length %d sha256 %s vs length %d sha256 %s", len(left), digest(left), len(right), digest(right))}
		}
		return nil
	}
	if a.digest != b.digest {
		return summary()
	}
	return nil
}

func masked(body []byte, masks []BodyMask) []byte {
	for _, mask := range masks {
		body = mask.pattern.ReplaceAll(body, []byte("<masked>"))
	}
	return body
}

func digest(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])[:12]
}

func isJSON(side observed) bool {
	media, _, err := mime.ParseMediaType(side.header.Get("Content-Type"))
	return err == nil && (media == "application/json" || strings.HasSuffix(media, "+json"))
}

var errTrailingData = errors.New("data after the JSON value")

func decodeJSON(body []byte) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return nil, errTrailingData
	}
	return value, nil
}

func missingMatches(rules []FieldRule, document any, side string) []string {
	var lines []string
	for _, rule := range rules {
		if rule.match != nil && !present(document, rule.steps) {
			lines = append(lines, fmt.Sprintf(" %s: required by a match rule, but missing on %s", rule.Path, side))
		}
	}
	return lines
}

func present(value any, steps []string) bool {
	if len(steps) == 0 {
		return true
	}
	switch node := value.(type) {
	case map[string]any:
		for key, child := range node {
			if (steps[0] == "*" || steps[0] == key) && present(child, steps[1:]) {
				return true
			}
		}
	case []any:
		for i, child := range node {
			if (steps[0] == "*" || steps[0] == strconv.Itoa(i)) && present(child, steps[1:]) {
				return true
			}
		}
	}
	return false
}

func diffJSON(path []string, a, b any, rules []FieldRule, lines *[]string) {
	if rule, ok := ruleFor(path, rules); ok {
		if rule.match == nil {
			return
		}
		for _, value := range []any{a, b} {
			text, isText := value.(string)
			if !isText || !rule.match.MatchString(text) {
				*lines = append(*lines, fmt.Sprintf(" %s: %s does not match %s", display(path), show(path, value), rule.Match))
			}
		}
		return
	}
	switch left := a.(type) {
	case map[string]any:
		right, ok := b.(map[string]any)
		if !ok {
			break
		}
		for _, key := range unionKeys(left, right) {
			l, inA := left[key]
			r, inB := right[key]
			child := append(append([]string(nil), path...), key)
			if inA != inB {
				if rule, ruled := ruleFor(child, rules); !ruled || rule.match != nil {
					*lines = append(*lines, fmt.Sprintf(" %s: present only on one side (%s vs %s)", display(child), presence(child, inA, l), presence(child, inB, r)))
				}
				continue
			}
			diffJSON(child, l, r, rules, lines)
		}
		return
	case []any:
		right, ok := b.([]any)
		if !ok {
			break
		}
		if len(left) != len(right) {
			*lines = append(*lines, fmt.Sprintf(" %s: %d items vs %d items", display(path), len(left), len(right)))
			return
		}
		for i := range left {
			diffJSON(append(append([]string(nil), path...), strconv.Itoa(i)), left[i], right[i], rules, lines)
		}
		return
	}
	if !reflect.DeepEqual(a, b) {
		*lines = append(*lines, fmt.Sprintf(" %s: %s vs %s", display(path), show(path, a), show(path, b)))
	}
}

func ruleFor(path []string, rules []FieldRule) (FieldRule, bool) {
	for _, rule := range rules {
		if len(rule.steps) != len(path) {
			continue
		}
		matched := true
		for i, step := range rule.steps {
			if step != "*" && step != path[i] {
				matched = false
				break
			}
		}
		if matched {
			return rule, true
		}
	}
	return FieldRule{}, false
}

func unionKeys(a, b map[string]any) []string {
	keys := make([]string, 0, len(a)+len(b))
	for key := range a {
		keys = append(keys, key)
	}
	for key := range b {
		if _, seen := a[key]; !seen {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	return keys
}

func display(path []string) string {
	if len(path) == 0 {
		return "$"
	}
	return "$." + strings.Join(path, ".")
}

func presence(path []string, present bool, value any) string {
	if !present {
		return "absent"
	}
	return show(path, value)
}

func render(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		return fmt.Sprint(value)
	}
	if len(encoded) > 120 {
		return string(encoded[:117]) + "..."
	}
	return string(encoded)
}
