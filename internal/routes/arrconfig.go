package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

var (
	arrTargetID = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	arrAPIKey   = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)
)

type arrProblem struct {
	ID      string `json:"id"`
	Problem string `json:"problem"`
}

type arrAddress struct {
	scheme, host, path string
	port               int
}

func (a arrAddress) key() string {
	return fmt.Sprintf("%s://%s:%d%s", a.scheme, a.host, a.port, a.path)
}

type arrTarget struct {
	id, app, keyFile, revision, aliasRevision string
	base                                      *jellyfinBaseURL
	aliases                                   []arrAddress
}

func (t arrTarget) name() string {
	if t.app == "sonarr" {
		return "Sonarr"
	}
	return "Radarr"
}

func (t arrTarget) key() (string, error) {
	bytes, err := os.ReadFile(t.keyFile)
	if err != nil {
		return "", api.Fail(503, "The acquisition target API key file cannot be read.")
	}
	value := jsstring.Trim(jsstring.Decode(bytes))
	if !arrAPIKey.MatchString(value) {
		return "", api.Fail(503, "The acquisition target API key file is not valid.")
	}
	return value, nil
}

func arrBaseAddress(raw string) (*jellyfinBaseURL, arrAddress, bool) {
	base, err := canonicalServiceBase(raw, false)
	if err != nil {
		return nil, arrAddress{}, false
	}
	host := base.host
	port := 80
	if base.scheme == "https" {
		port = 443
	}
	if colon := strings.LastIndexByte(host, ':'); colon > strings.LastIndexByte(host, ']') {
		port, _ = strconv.Atoi(host[colon+1:])
		host = host[:colon]
	}
	return base, arrAddress{base.scheme, host, strings.TrimRight(base.path, "/"), port}, true
}

func arrHash(value any) string {
	data, err := jsjson.Marshal(value)
	if err != nil {
		panic(err)
	}
	return digestText(string(data))
}

func arrRevision(values ...any) string { return arrHash(values)[:32] }

func arrField(name string, check api.Check) api.Field {
	return api.Field{Name: name, Check: check}
}

func arrOptional(name string, check api.Check) api.Field {
	return api.Field{Name: name, Check: check, Optional: true}
}

func arrOptionalNull(name string, check api.Check) api.Field {
	return arrOptional(name, api.Nullable(check))
}

func arrValue(value any, key string) any {
	if obj, ok := value.(*jsjson.Object); ok {
		v, _ := obj.Get(key)
		return v
	}
	return nil
}

func arrText(value any, key string) string {
	v, _ := arrValue(value, key).(string)
	return v
}

func arrNumber(value any, key string) float64 {
	v, _ := arrValue(value, key).(float64)
	return v
}

func arrFlag(value any, key string) bool {
	v, _ := arrValue(value, key).(bool)
	return v
}

func arrList(value any, key string) []any {
	v, _ := arrValue(value, key).([]any)
	return v
}

func arrArray(check api.Check, maximum int) api.Check {
	return func(value any) (any, bool) {
		list, ok := value.([]any)
		if !ok || len(list) > maximum {
			return nil, false
		}
		result := make([]any, len(list))
		for i, entry := range list {
			result[i], ok = check(entry)
			if !ok {
				return nil, false
			}
		}
		return result, true
	}
}

func arrShape(fields ...api.Field) api.Check {
	return func(value any) (any, bool) {
		parsed, err := api.Shape(value, fields...)
		return parsed, err == nil
	}
}

func arrTargetConfiguration(raw string) ([]arrTarget, []arrProblem) {
	targets, problems := []arrTarget{}, []arrProblem{}
	raw = jsstring.Trim(raw)
	if raw == "" {
		return targets, problems
	}
	parsed, err := jsjson.Parse(raw)
	if err != nil {
		return targets, []arrProblem{{"", "LANTERN_ARR_TARGETS is not valid JSON."}}
	}
	list, ok := parsed.([]any)
	if !ok || len(list) > 8 {
		return targets, []arrProblem{{"", "LANTERN_ARR_TARGETS must list at most 8 targets."}}
	}
	for i, value := range list {
		target, problem := parseArrTarget(value, i, targets)
		if problem != nil {
			problems = append(problems, *problem)
			continue
		}
		targets = append(targets, target)
	}
	return targets, problems
}

func parseArrTarget(value any, index int, targets []arrTarget) (arrTarget, *arrProblem) {
	entry, err := api.StrictShape(value,
		arrField("id", api.Text(api.Matches(arrTargetID))),
		arrField("app", api.OneOf("radarr", "sonarr")),
		arrField("url", api.Text(api.Length(0, 400))),
		arrField("apiKeyFile", api.Text(api.Length(0, 400))),
		arrOptional("seerrAddresses", arrArray(api.Text(api.Length(0, 400)), 8)),
	)
	if err != nil {
		return arrTarget{}, &arrProblem{fmt.Sprintf("#%d", index+1), `Each target needs an id (a-z, 0-9, -), app "radarr" or "sonarr", an http(s) url and an absolute apiKeyFile.`}
	}
	id, app, key := arrText(entry, "id"), arrText(entry, "app"), arrText(entry, "apiKeyFile")
	base, _, ok := arrBaseAddress(arrText(entry, "url"))
	switch {
	case !ok:
		return arrTarget{}, &arrProblem{id, "The target address must be plain http(s) without credentials, query or fragment."}
	case !filepath.IsAbs(key):
		return arrTarget{}, &arrProblem{id, "The API key file must be an absolute path."}
	case slices.ContainsFunc(targets, func(t arrTarget) bool { return t.id == id }):
		return arrTarget{}, &arrProblem{id, "Target ids must be unique."}
	}
	aliases := []arrAddress{}
	for _, raw := range arrList(entry, "seerrAddresses") {
		_, address, ok := arrBaseAddress(raw.(string))
		if !ok {
			return arrTarget{}, &arrProblem{id, "Each Seerr address for a target must be a plain http(s) address without credentials, query or fragment."}
		}
		if !slices.Contains(aliases, address) {
			aliases = append(aliases, address)
		}
	}
	slices.SortStableFunc(aliases, func(a, b arrAddress) int { return strings.Compare(a.key(), b.key()) })
	keys := make([]string, len(aliases))
	for i, address := range aliases {
		keys[i] = address.key()
	}
	return arrTarget{id: id, app: app, keyFile: key, base: base, aliases: aliases,
		revision:      arrRevision("lantern-arr-target", id, app, base.String()),
		aliasRevision: arrRevision("lantern-arr-seerr-aliases", id, keys),
	}, nil
}

func configuredArrTarget(targets []arrTarget, problems []arrProblem, id string) (arrTarget, error) {
	for _, problem := range problems {
		if problem.ID == id {
			return arrTarget{}, api.Fail(409, problem.Problem)
		}
	}
	for _, target := range targets {
		if target.id == id {
			return target, nil
		}
	}
	return arrTarget{}, api.Fail(409, "This acquisition target is not configured. Check LANTERN_ARR_TARGETS and restart Lantern.")
}
