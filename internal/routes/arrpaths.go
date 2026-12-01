package routes

import (
	"fmt"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

type arrMappedRoot struct {
	ArrRoot   string `json:"arrRoot"`
	LibraryID string `json:"libraryId"`
	Revision  string `json:"revision"`
}

type arrPathMap struct {
	target string
	root   arrMappedRoot
}

type arrLibraryMapping struct {
	maps     []arrPathMap
	problems []arrProblem
}

func arrRemoteKey(value string) string {
	if len(value) > 1 {
		return strings.TrimRight(value, "/")
	}
	return value
}

func arrRemoteInside(root, value string) bool {
	return len(value) > len(root)+1 && strings.HasPrefix(value, root+"/")
}

func arrNormalRoot(value string) bool {
	return strings.HasPrefix(value, "/") && value != "/" && !strings.ContainsRune(value, 0) && path.Clean(value) == value
}

func arrLibrary(libraries []media.Library, id string) media.Library {
	index := slices.IndexFunc(libraries, func(l media.Library) bool { return l.ID == id })
	if index < 0 {
		return media.Library{}
	}
	return libraries[index]
}

func arrUsableLibrary(library media.Library, mediaKind string) bool {
	return library.ID != "" && !library.Legacy && library.Problem == "" && library.Online &&
		library.Physical != "" && (library.Kind == mediaKind || library.Kind == "mixed")
}

func arrStat(path string) (syscall.Stat_t, string, string, error) {
	var stats syscall.Stat_t
	err := syscall.Stat(path, &stats)
	return stats, strconv.FormatUint(stats.Dev, 10), strconv.FormatUint(stats.Ino, 10), err
}

func arrPathMappings(raw string, targets []arrTarget, libraries []media.Library) arrLibraryMapping {
	result := arrLibraryMapping{problems: []arrProblem{}}
	raw = jsstring.Trim(raw)
	if raw == "" {
		return result
	}
	parsed, err := jsjson.Parse(raw)
	if err != nil {
		result.problems = append(result.problems, arrProblem{"", "LANTERN_ARR_PATH_MAPS is not valid JSON."})
		return result
	}
	list, ok := parsed.([]any)
	if !ok || len(list) > 32 {
		result.problems = append(result.problems, arrProblem{"", "LANTERN_ARR_PATH_MAPS must list at most 32 mappings."})
		return result
	}
	seen := map[string]bool{}
	refuse := func(target, message string) {
		if !seen[target] {
			result.problems = append(result.problems, arrProblem{target, message})
			seen[target] = true
		}
	}
	var candidates []arrPathMap
	for i, value := range list {
		entry, err := api.StrictShape(value,
			arrField("target", api.Text(api.Matches(arrTargetID))),
			arrField("arrRoot", api.Text(api.Length(2, 4096))),
			arrField("library", api.Text(api.Length(1, 100))),
		)
		if err != nil {
			refuse("", fmt.Sprintf("Path mapping #%d needs a target id, an absolute Radarr root folder (arrRoot) and a Lantern library id.", i+1))
			continue
		}
		target, root, library := arrText(entry, "target"), arrText(entry, "arrRoot"), arrText(entry, "library")
		switch {
		case !slices.ContainsFunc(targets, func(t arrTarget) bool { return t.id == target }):
			refuse("", "A path mapping names an acquisition target that is not configured.")
		case !arrNormalRoot(root):
			refuse(target, "A Radarr root folder in LANTERN_ARR_PATH_MAPS must be absolute and normalised, without a trailing slash.")
		case arrLibrary(libraries, library).ID == "":
			refuse(target, fmt.Sprintf("Path mapping library “%s” is not a configured Lantern library.", library))
		default:
			candidates = append(candidates, arrPathMap{target, arrMappedRoot{root, library, arrRevision("lantern-arr-path-map", target, root, library)}})
		}
	}
	for i, a := range candidates {
		for _, b := range candidates[i+1:] {
			if a.target != b.target {
				continue
			}
			switch {
			case a.root.ArrRoot == b.root.ArrRoot:
				refuse(a.target, fmt.Sprintf("Radarr root folder %s is mapped more than once.", a.root.ArrRoot))
			case arrRemoteInside(a.root.ArrRoot, b.root.ArrRoot) || arrRemoteInside(b.root.ArrRoot, a.root.ArrRoot):
				refuse(a.target, "Two mapped Radarr root folders overlap; map each root folder exactly once.")
			case a.root.LibraryID == b.root.LibraryID:
				refuse(a.target, "Two Radarr root folders are mapped to the same Lantern library.")
			}
		}
	}
	for _, entry := range candidates {
		if !seen[entry.target] && !seen[""] {
			result.maps = append(result.maps, entry)
		}
	}
	return result
}

func (m arrLibraryMapping) problem(target string) string {
	for _, problem := range m.problems {
		if problem.ID == "" || problem.ID == target {
			return problem.Problem
		}
	}
	return ""
}

func (m arrLibraryMapping) current(target, root string) *arrMappedRoot {
	for _, entry := range m.maps {
		if entry.target == target && entry.root.ArrRoot == root {
			return &entry.root
		}
	}
	return nil
}

type arrObservedRoot struct {
	ID        float64                         `json:"id"`
	Path      string                          `json:"path"`
	LibraryID *string                         `json:"libraryId"`
	Device    *string                         `json:"device"`
	Inode     *string                         `json:"inode"`
	Mapping   jsjson.Optional[*arrMappedRoot] `json:"mapping"`
}

func arrObserveRoot(libraries []media.Library, mapping arrLibraryMapping, target arrTarget, raw any) arrObservedRoot {
	root := arrObservedRoot{ID: arrNumber(raw, "id"), Path: arrText(raw, "path")}
	if mapping.problem(target.id) != "" {
		return root
	}
	mediaKind := "movies"
	if target.app == "sonarr" {
		mediaKind = "series"
	}
	if explicit := mapping.current(target.id, arrRemoteKey(root.Path)); explicit != nil {
		library := arrLibrary(libraries, explicit.LibraryID)
		if arrUsableLibrary(library, mediaKind) {
			_, device, inode, err := arrStat(library.Physical)
			if err == nil {
				root.LibraryID, root.Device, root.Inode = &library.ID, &device, &inode
				root.Mapping = jsjson.Some(explicit)
			}
		}
		return root
	}
	if !filepath.IsAbs(root.Path) {
		return root
	}
	_, device, inode, err := arrStat(root.Path)
	if err != nil {
		return root
	}
	for _, library := range libraries {
		if arrUsableLibrary(library, mediaKind) {
			_, ownDevice, ownInode, err := arrStat(library.Physical)
			if err == nil && device == ownDevice && inode == ownInode {
				root.LibraryID, root.Device, root.Inode = &library.ID, &device, &inode
				break
			}
		}
	}
	return root
}
