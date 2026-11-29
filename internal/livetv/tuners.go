package livetv

import (
	"encoding/json"
	"math"
	"net/url"
	"regexp"
	"strings"
	"unicode"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/origin"
)

const InvalidGroups = "Live TV tuner groups are misconfigured. An administrator must correct LANTERN_IPTV_TUNER_GROUPS and restart Lantern."

type TunerGroup struct {
	ID    string
	Limit int
}

type TunerPolicy struct {
	Limit  int
	Groups map[origin.Origin]TunerGroup
}

var tunerGroupID = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)

func ParseTuners(tuners, groups string) (TunerPolicy, error) {
	n := api.Number(jsstring.Trim(tuners))
	if n == 0 || math.IsNaN(n) {
		n = 2
	}
	policy := TunerPolicy{Limit: int(max(1, min(16, math.Floor(n))))}
	if jsstring.Trim(groups) == "" {
		return policy, nil
	}
	var entries []json.RawMessage
	if len(groups) > 16384 || json.Unmarshal([]byte(groups), &entries) != nil || len(entries) < 1 || len(entries) > 16 {
		return policy, api.Fail(503, InvalidGroups)
	}
	policy.Groups = map[origin.Origin]TunerGroup{}
	ids := map[string]bool{}
	for _, value := range entries {
		var fields map[string]json.RawMessage
		var entry struct {
			ID      string
			Name    string
			Tuners  float64
			Origins []string
		}
		if json.Unmarshal(value, &fields) != nil || len(fields) != 4 || fields["id"] == nil ||
			fields["name"] == nil || fields["origins"] == nil || fields["tuners"] == nil ||
			json.Unmarshal(value, &entry) != nil || !tunerGroupID.MatchString(entry.ID) ||
			ids[entry.ID] || !groupName(entry.Name) || entry.Tuners < 1 || entry.Tuners > 16 ||
			entry.Tuners != math.Trunc(entry.Tuners) || len(entry.Origins) < 1 || len(entry.Origins) > 16 {
			return policy, api.Fail(503, InvalidGroups)
		}
		ids[entry.ID] = true
		for _, raw := range entry.Origins {
			host, ok := groupOrigin(raw)
			if !ok || policy.Groups[host].ID != "" {
				return policy, api.Fail(503, InvalidGroups)
			}
			policy.Groups[host] = TunerGroup{ID: entry.ID, Limit: int(entry.Tuners)}
		}
	}
	return policy, nil
}

func groupName(value string) bool {
	return value != "" && jsstring.Trim(value) == value && jsstring.Length(value) <= 80 &&
		strings.IndexFunc(value, func(r rune) bool { return unicode.IsControl(r) || r == 0x2028 || r == 0x2029 }) < 0
}

func groupOrigin(raw string) (origin.Origin, bool) {
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.User != nil || (u.Path != "" && u.Path != "/") ||
		jsstring.Length(raw) > 512 || strings.ContainsAny(raw, "?#@\\") || strings.IndexFunc(raw, unicode.IsSpace) >= 0 {
		return origin.Origin{}, false
	}
	host, err := origin.Canonical(u.Scheme, u.Host)
	return host, err == nil
}

func (p TunerPolicy) Group(address string) TunerGroup {
	u, err := url.Parse(address)
	if err != nil || u == nil {
		return TunerGroup{}
	}
	canonical, _ := origin.Canonical(u.Scheme, u.Host)
	return p.Groups[canonical]
}
