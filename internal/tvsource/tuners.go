package tvsource

import (
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
)

type TunerGroup struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Limit int    `json:"limit"`
	Used  int    `json:"used"`
}

type TunerPolicy struct {
	Limit   int
	Groups  []TunerGroup
	origins map[string]TunerGroup
}

func ParseTuners(tuners, raw string) (TunerPolicy, error) {
	limit := api.Number(tuners)
	if limit == 0 || math.IsNaN(limit) {
		limit = 2
	}
	groups, origins, err := tunerGroups(raw)
	return TunerPolicy{Limit: int(min(16, max(1, math.Floor(limit)))), Groups: groups, origins: origins}, err
}

func (p TunerPolicy) Group(target *url.URL) TunerGroup {
	if target == nil {
		return TunerGroup{}
	}
	return p.origins[origin(target)]
}

var (
	tunerGroupID      = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)
	tunerGroupControl = regexp.MustCompile(`[\x00-\x1f\x7f-\x9f\x{2028}\x{2029}]`)
	tunerGroupOrigin  = regexp.MustCompile(`(?i)^https?://[^/]+/?$`)
)

func tunerGroups(raw string) ([]TunerGroup, map[string]TunerGroup, error) {
	groups := []TunerGroup{}
	if jsstring.Trim(raw) == "" {
		return groups, nil, nil
	}
	if len(raw) > 16384 {
		return nil, nil, fmt.Errorf("the setting exceeds 16384 bytes")
	}
	var body any
	if json.Unmarshal([]byte(raw), &body) != nil {
		return nil, nil, fmt.Errorf("the setting is not valid JSON")
	}
	config, ok := body.([]any)
	if !ok || len(config) < 1 || len(config) > 16 {
		return nil, nil, fmt.Errorf("the setting must be an array of 1 to 16 groups")
	}
	ids := make(map[string]bool)
	origins := make(map[string]TunerGroup)
	for i, item := range config {
		where := fmt.Sprintf("group %d", i+1)
		group, ok := item.(map[string]any)
		if !ok {
			return nil, nil, fmt.Errorf("%s must be an object", where)
		}
		idRaw, hasID := group["id"]
		nameRaw, hasName := group["name"]
		tunersRaw, hasTuners := group["tuners"]
		originsRaw, hasOrigins := group["origins"]
		if len(group) != 4 || !(hasID && hasName && hasTuners && hasOrigins) {
			return nil, nil, fmt.Errorf("%s must contain exactly id, name, origins and tuners", where)
		}
		id, ok := idRaw.(string)
		if !ok || !tunerGroupID.MatchString(id) {
			return nil, nil, fmt.Errorf("%s id must be 1-32 lowercase letters, digits or inner hyphens", where)
		}
		if ids[id] {
			return nil, nil, fmt.Errorf("%s id duplicates another group", where)
		}
		name, ok := nameRaw.(string)
		if !ok || name == "" || name != jsstring.Trim(name) || jsstring.Length(name) > 80 || tunerGroupControl.MatchString(name) {
			return nil, nil, fmt.Errorf("%s name must be 1-80 printable characters", where)
		}
		limit, ok := tunersRaw.(float64)
		if !ok || limit < 1 || limit > 16 || limit != math.Trunc(limit) {
			return nil, nil, fmt.Errorf("%s tuners must be an integer from 1 to 16", where)
		}
		addresses, ok := originsRaw.([]any)
		if !ok || len(addresses) == 0 || len(addresses) > 16 {
			return nil, nil, fmt.Errorf("%s origins must list 1 to 16 origins", where)
		}
		entry := TunerGroup{ID: id, Name: name, Limit: int(limit)}
		for j, raw := range addresses {
			address, ok := raw.(string)
			if !ok || !tunerGroupOrigin.MatchString(address) || jsstring.Length(address) > 512 ||
				len(jsFields(address)) != 1 || address != jsstring.Trim(address) ||
				strings.ContainsAny(address, "?#@\\") || tunerGroupControl.MatchString(address) {
				return nil, nil, fmt.Errorf("%s origin %d must be an exact HTTP(S) origin", where, j+1)
			}
			target, err := httpURL(address, nil)
			if err != nil || target.Path != "/" || target.User != nil || target.RawQuery != "" || target.Fragment != "" {
				return nil, nil, fmt.Errorf("%s origin %d must be an exact HTTP(S) origin", where, j+1)
			}
			key := origin(target)
			if origins[key].ID != "" {
				return nil, nil, fmt.Errorf("%s origin %d is already assigned to a group", where, j+1)
			}
			origins[key] = entry
		}
		ids[id] = true
		groups = append(groups, entry)
	}
	return groups, origins, nil
}
