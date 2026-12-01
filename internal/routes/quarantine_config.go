package routes

import (
	"path/filepath"
	"slices"

	"lantern/internal/api"
	"lantern/internal/librarycleanup"
	"lantern/internal/media"
)

const quarantineHelper = "/usr/local/libexec/lantern-media-fs"

func (s *Services) ConfigureLibraryCleanup(lookup func(string) (string, bool)) error {
	demo, err := filepath.Abs(".data/demo-media")
	if err != nil {
		return err
	}
	fields := []any{nil, nil, nil, demo, nil, nil, nil, nil, nil}
	for index, name := range []string{
		"LANTERN_LIBRARIES", "LANTERN_MEDIA_ROOT", "LANTERN_DOWNLOAD_ROOT", "",
		"LANTERN_RECORDINGS_ROOT", "LANTERN_RECORDING_EDITS_ROOT", "LANTERN_PLAYBACK_CACHE_ROOT",
		"LANTERN_IPTV_CACHE_ROOT", "LANTERN_MEDIA_FILESYSTEM_HELPER",
	} {
		if name == "" {
			continue
		}
		if value, ok := lookup(name); ok {
			fields[index] = value
		}
	}
	s.libraryCleanup.optionHash, err = cleanupDigest(fields)
	return err
}

func (c *libraryCleanup) quarantineConfig(library string) (librarycleanup.Configuration, error) {
	var config librarycleanup.Configuration
	resolved := c.media.Resolve()
	if resolved.Error != nil {
		return config, api.Fail(503, "Library configuration must be repaired before recovery actions.")
	}
	index := slices.IndexFunc(resolved.Libraries, func(entry media.Library) bool { return entry.ID == library })
	if index < 0 {
		return config, api.Fail(404, "Library recovery is unavailable.")
	}
	source := resolved.Libraries[index]
	if source.Quarantine == "" {
		return config, api.Fail(409, "This library is read-only for Lantern. Configure private recovery storage first.")
	}
	if source.Problem != "" || !source.Online || source.Physical == "" {
		return config, api.Fail(409, "This library is unavailable now. Existing media is preserved.")
	}
	libraries, quarantines := c.media.ConfiguredStoragePaths()
	roots := append([]string{}, libraries...)
	found := 0
	for _, path := range quarantines {
		if path == source.Quarantine {
			found++
		} else {
			roots = append(roots, path)
		}
	}
	if found != 1 {
		return config, api.Fail(503, "Each library requires its own private recovery storage.")
	}
	playback, live := c.media.PlaybackCacheRoot, c.media.LiveCacheRoot
	if playback == "" {
		playback = ".data/playback-cache"
	}
	if live == "" {
		live = ".data/iptv-cache"
	}
	roots = append(roots, c.media.DownloadRoot, ".data/demo-media", playback, live, c.media.RecordingsRoot, c.editsRoot, c.media.NativePlaybackCacheRoot())
	protected := make([]string, 0, len(roots))
	for _, root := range roots {
		if root == "" {
			continue
		}
		absolute, err := filepath.Abs(root)
		if err != nil {
			return config, api.Fail(503, librarycleanup.ErrStorageMissing.Error())
		}
		protected = append(protected, absolute)
	}
	helper := c.helper
	if helper == "" {
		helper = quarantineHelper
	}
	config, err := librarycleanup.CheckConfiguration(library, source.Physical, source.Quarantine, helper, protected)
	if err != nil {
		return config, api.Fail(503, err.Error())
	}
	return config, nil
}
