package subtitleevidence

import (
	"path"
	"strings"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const maxPath = 4096

type Mapping struct {
	Owner, Local string
}

type MappingSet []Mapping

type Config struct {
	Catalogue string
	Mappings  MappingSet
}

func CleanPath(text string) (string, bool) {
	if !strings.HasPrefix(text, "/") || jsstring.Length(text) > maxPath || strings.ContainsRune(text, 0) {
		return "", false
	}
	if len(text) > 1 {
		text = strings.TrimRight(text, "/")
	}
	if path.Clean(text) != text {
		return "", false
	}
	return text, true
}

func ParseMappings(raw string) (MappingSet, bool) {
	raw = jsstring.Trim(raw)
	if raw == "" {
		return nil, true
	}
	var mappings MappingSet
	if strings.HasPrefix(raw, "[") {
		value, err := jsjson.Parse(raw)
		entries, ok := value.([]any)
		if err != nil || !ok {
			return nil, false
		}
		for _, entry := range entries {
			record, ok := entry.(*jsjson.Object)
			if !ok {
				return nil, false
			}
			ownerValue, _ := record.Get("owner")
			localValue, _ := record.Get("local")
			owner, ownerOK := ownerValue.(string)
			local, localOK := localValue.(string)
			if !ownerOK || !localOK {
				return nil, false
			}
			mappings = append(mappings, Mapping{owner, local})
		}
	} else {
		for _, pair := range strings.Split(raw, ";") {
			parts := strings.Split(pair, "=")
			if len(parts) != 2 {
				return nil, false
			}
			mappings = append(mappings, Mapping{jsstring.Trim(parts[0]), jsstring.Trim(parts[1])})
		}
	}
	return mappings, true
}

func (set MappingSet) Resolve() (MappingSet, bool) {
	if len(set) > 32 {
		return nil, false
	}
	var resolved MappingSet
	for _, mapping := range set {
		owner, ownerOK := CleanPath(mapping.Owner)
		local, localOK := CleanPath(mapping.Local)
		if !ownerOK || !localOK {
			return nil, false
		}
		local, err := media.Realpath(local)
		if err != nil {
			return nil, false
		}
		for _, previous := range resolved {
			if containsPath(owner, previous.Owner) || containsPath(previous.Owner, owner) ||
				containsPath(local, previous.Local) || containsPath(previous.Local, local) {
				return nil, false
			}
		}
		resolved = append(resolved, Mapping{owner, local})
	}
	return resolved, true
}

func (set MappingSet) ToOwner(local string) string {
	return set.mapPath(local, true)
}

func (set MappingSet) ToLocal(owner string) string {
	if jsstring.Length(owner) > maxPath || !strings.HasPrefix(owner, "/") ||
		(path.Clean(owner) != owner && path.Clean(owner)+"/" != owner) {
		return ""
	}
	return set.mapPath(owner, false)
}

func (set MappingSet) mapPath(input string, reverse bool) string {
	if len(set) == 0 {
		return input
	}
	for _, mapping := range set {
		from, to := mapping.Owner, mapping.Local
		if reverse {
			from, to = to, from
		}
		if !containsPath(from, input) {
			continue
		}
		if from == input {
			return to
		}
		suffix := strings.TrimPrefix(input, strings.TrimRight(from, "/")+"/")
		if suffix == "" {
			return to
		}
		return strings.TrimRight(to, "/") + "/" + suffix
	}
	return ""
}

func containsPath(root, candidate string) bool {
	return candidate == root || strings.HasPrefix(candidate, strings.TrimRight(root, "/")+"/")
}
