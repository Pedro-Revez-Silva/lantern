package routes

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

const (
	scanDefaultFiles = 500
	scanMaxFiles     = 50000
	scanKept         = "Existing catalogue entries and viewing history were kept."
	scanBudgetError  = "LANTERN_SCAN_MAX_FILES has an unsupported value. Use a whole number of files from 1 to 50000, or leave it unset for the default of 500, then restart Lantern. No library was scanned; existing catalogue entries and viewing history were kept."
)

var (
	scanMIME = map[string]string{
		".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm",
		".mkv": "video/x-matroska", ".mov": "video/quicktime",
	}
	scanBudgetValue      = regexp.MustCompile(`^[1-9][0-9]{0,4}$`)
	scanRegionalSubtitle = regexp.MustCompile(`\.[Ss][Uu][Bb][Tt][Ii][Tt][Ll][Ee][Rr]\.([Pp][Tt]-[Pp][Tt])\.[Pp][Tt]\.[Ss][Rr][Tt]$`)
	scanSubtitle         = regexp.MustCompile(`\.([Ee][Nn][Gg]?|[Pp][Tt][-_][Pp][Tt])\.([Ss][Rr][Tt]|[Vv][Tt][Tt])$`)
)

type scanFailure struct {
	status         int
	state, message string
}

func (e *scanFailure) Error() string { return e.message }

func scanFail(status int, state, message string) error {
	return &scanFailure{status: status, state: state, message: message}
}

func scanBudget(raw string) (int, error) {
	text := jsstring.Trim(raw)
	if text == "" {
		return scanDefaultFiles, nil
	}
	count, err := strconv.Atoi(text)
	if err != nil || !scanBudgetValue.MatchString(text) || count > scanMaxFiles {
		return 0, api.Fail(409, scanBudgetError)
	}
	return count, nil
}

type scanRoot struct {
	media.Library
	entries       int
	device, inode uint64
}

func (root scanRoot) name() string {
	if root.Legacy {
		return "The configured library folder"
	}
	return "The " + root.Name + " folder"
}

func (root scanRoot) label() string {
	if root.Legacy {
		return "this library"
	}
	return root.Name
}

func (root scanRoot) contains(path string) bool {
	return scanInside(root.Physical, path) && !root.excludes(path)
}

func scanInside(root, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != ".." && !strings.HasPrefix(relative, "../")
}

func (root scanRoot) excludes(path string) bool {
	for _, exclusion := range root.Exclusions {
		if scanInside(exclusion, path) {
			return true
		}
	}
	return false
}

func (root scanRoot) readDirectory(directory string) ([]os.DirEntry, error) {
	file, err := os.Open(directory)
	if err == nil {
		defer file.Close()
		var entries []os.DirEntry
		entries, err = file.ReadDir(-1)
		if err == nil {
			return entries, nil
		}
	}
	return nil, scanFail(409, "failed", fmt.Sprintf("A folder in %s could not be read. %s", root.label(), scanKept))
}

func (root *scanRoot) walk(guard func() error, limit int) ([]string, error) {
	info, err := statPath(root.Physical)
	if err != nil {
		return nil, err
	}
	root.device, root.inode = uint64(info.Dev), info.Ino
	var paths []string
	var visit func(string, int) error
	visit = func(directory string, depth int) error {
		if depth > 12 {
			return nil
		}
		if err := guard(); err != nil {
			return err
		}
		entries, err := root.readDirectory(directory)
		if err != nil {
			return err
		}
		if depth == 0 {
			root.entries = len(entries)
		}
		for _, entry := range entries {
			if err := guard(); err != nil {
				return err
			}
			name := jsstring.Decode([]byte(entry.Name()))
			if strings.HasPrefix(name, ".") || entry.Type()&os.ModeSymlink != 0 {
				continue
			}
			path := filepath.Join(directory, name)
			if root.excludes(path) {
				continue
			}
			if entry.IsDir() {
				if err := visit(path, depth+1); err != nil {
					return err
				}
			} else if entry.Type().IsRegular() && scanMIME[scanExtension(name)] != "" {
				paths = append(paths, path)
				if len(paths) > limit {
					label := root.Name
					if root.Legacy {
						label = "This library"
					}
					return scanFail(400, "failed", fmt.Sprintf("%s has more than %d video files, above the library scan limit. Nothing in it was changed. %s An administrator can raise LANTERN_SCAN_MAX_FILES (up to %d) and restart Lantern.", label, limit, scanKept, scanMaxFiles))
				}
			}
		}
		return nil
	}
	err = visit(root.Physical, 0)
	return paths, err
}

func (root scanRoot) stable() bool {
	path, err := media.Realpath(root.Path)
	if err != nil || path != root.Physical {
		return false
	}
	info, err := statPath(path)
	return err == nil && info.Mode&syscall.S_IFMT == syscall.S_IFDIR && uint64(info.Dev) == root.device && info.Ino == root.inode
}

type scanIdentity struct {
	device, inode, size, mtime string
}

func scanIdentityOf(info syscall.Stat_t) scanIdentity {
	return scanIdentity{
		strconv.FormatInt(int64(info.Dev), 10), strconv.FormatInt(int64(info.Ino), 10),
		strconv.FormatInt(info.Size, 10), strconv.FormatInt(info.Mtim.Nano(), 10),
	}
}

func (identity scanIdentity) args() []any {
	return []any{identity.device, identity.inode, identity.size, identity.mtime}
}

func (identity scanIdentity) matches(row media.Row) bool {
	return row != nil && scanText(row, "device") == identity.device && scanText(row, "inode") == identity.inode &&
		scanText(row, "size") == identity.size && scanText(row, "mtime") == identity.mtime
}

type scanLocated struct {
	path, verified string
	identity       scanIdentity
	stat           syscall.Stat_t
}

type scanSidecar struct {
	path, language, label string
}

type scanSidecars map[string]map[string][]scanSidecar

func (cache scanSidecars) find(root scanRoot, resolver *media.Resolver, path string) ([]scanSidecar, error) {
	dir := filepath.Dir(path)
	byStem, found := cache[dir]
	if !found {
		entries, err := root.readDirectory(dir)
		if err != nil {
			return nil, err
		}
		byStem = map[string][]scanSidecar{}
		for _, entry := range entries {
			if !entry.Type().IsRegular() {
				continue
			}
			name := jsstring.Decode([]byte(entry.Name()))
			match := scanRegionalSubtitle.FindStringSubmatchIndex(name)
			if match == nil {
				match = scanSubtitle.FindStringSubmatchIndex(name)
			}
			if match == nil {
				continue
			}
			language, label := "pt-PT", "Português (Portugal)"
			if strings.HasPrefix(strings.ToLower(name[match[2]:match[3]]), "en") {
				language, label = "en", "English"
			}
			sidecar := scanSidecar{filepath.Join(dir, name), language, label}
			for index, character := range name {
				if character == '.' {
					stem := name[:index]
					byStem[stem] = append(byStem[stem], sidecar)
				}
			}
		}
		cache[dir] = byStem
	}
	file := filepath.Base(path)
	stem := strings.TrimSuffix(file, nodeExtname(file))
	var resolved []scanSidecar
	for _, sidecar := range byStem[stem] {
		canonical, err := resolver.MediaPath(sidecar.path)
		if err != nil {
			return nil, refusal(err)
		}
		if canonical == sidecar.path && root.contains(canonical) {
			resolved = append(resolved, sidecar)
		}
	}
	return resolved, nil
}

func (commit *scanCommit) readSidecars(resolver *media.Resolver, guard func() error) error {
	cache := scanSidecars{}
	read := func(path string) ([]scanSidecar, error) {
		if err := guard(); err != nil {
			return nil, err
		}
		return cache.find(commit.root, resolver, path)
	}
	for _, item := range commit.items {
		subs, err := read(item.path)
		if err != nil {
			return err
		}
		item.subs = subs
	}
	for i := range commit.kept {
		kept := &commit.kept[i]
		subs, err := read(kept.located.path)
		if err != nil {
			return err
		}
		kept.subs = subs
	}
	return nil
}

func (commit *scanCommit) validateSidecars() error {
	checked := map[string]bool{}
	check := func(subtitles []scanSidecar) error {
		for _, sub := range subtitles {
			if checked[sub.path] {
				continue
			}
			actual, err := media.Realpath(sub.path)
			info, statErr := os.Lstat(sub.path)
			if err != nil || actual != sub.path || statErr != nil || !info.Mode().IsRegular() || syscall.Access(sub.path, 4) != nil {
				return scanFail(409, "failed", fmt.Sprintf("A caption changed during the scan of %s. Scan it again. %s", commit.root.label(), scanKept))
			}
			checked[sub.path] = true
		}
		return nil
	}
	for _, item := range commit.items {
		if err := check(item.subs); err != nil {
			return err
		}
	}
	for _, kept := range commit.kept {
		if err := check(kept.subs); err != nil {
			return err
		}
	}
	return nil
}

type scanProbe struct {
	ok         bool
	duration   any
	resolution any
	at         int64
}

func (s *libraryScanner) probe(ctx context.Context, file *os.File) scanProbe {
	timed, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	slot, err := s.runner.Acquire(timed)
	if err != nil {
		return scanProbe{duration: 0}
	}
	defer slot.Release()
	args := append(mediaproc.Args("-v", "error", "-show_entries", "format=duration:stream=height", "-of", "json"), mediaproc.InputAt(0))
	output, err := s.runner.Run(timed, slot, mediaproc.Job{
		Program: mediaproc.FFprobe, Args: args, Inputs: []mediaproc.Input{mediaproc.Source(file)},
		Timeout: 10 * time.Second, MaxOutput: 64_000,
	})
	var data struct {
		Format  *struct{ Duration any }
		Streams []struct{ Height any }
	}
	if err != nil || json.Unmarshal([]byte(output), &data) != nil {
		return scanProbe{duration: 0}
	}
	result := scanProbe{ok: data.Format != nil, duration: 0}
	if result.ok {
		if duration := api.Number(data.Format.Duration); duration != 0 && duration == duration {
			result.duration = duration
		}
	}
	for _, stream := range data.Streams {
		if numberingTruthy(stream.Height) {
			result.resolution = api.JSString(stream.Height) + "p"
			break
		}
	}
	return result
}
