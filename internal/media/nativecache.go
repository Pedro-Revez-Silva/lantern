package media

import (
	"path/filepath"
)

const nativeCacheSuffix = "-lanternd"

type SeparateRoot struct {
	Setting string
	Path    string
}

func (o Options) NativePlaybackCacheRoot() string {
	if o.NativeCacheRoot != "" {
		return o.NativeCacheRoot
	}
	return o.nodePlaybackCacheRoot() + nativeCacheSuffix
}

func (o Options) nodePlaybackCacheRoot() string {
	if o.PlaybackCacheRoot == "" {
		return defaultPlayback
	}
	return o.PlaybackCacheRoot
}

func (o Options) NativeCacheSeparateFrom() []SeparateRoot {
	var roots []SeparateRoot
	for _, path := range o.configuredLibraryPaths() {
		roots = append(roots, SeparateRoot{"LANTERN_LIBRARIES", path})
	}
	for _, path := range o.quarantinePaths() {
		roots = append(roots, SeparateRoot{"LANTERN_LIBRARIES quarantine", path})
	}
	live := o.LiveCacheRoot
	if live == "" {
		live = defaultLive
	}
	for _, root := range []SeparateRoot{
		{"LANTERN_DOWNLOAD_ROOT", o.DownloadRoot},
		{"LANTERN_RECORDINGS_ROOT", o.RecordingsRoot},
		{"LANTERN_PLAYBACK_CACHE_ROOT", o.nodePlaybackCacheRoot()},
		{"LANTERN_IPTV_CACHE_ROOT", live},
	} {
		if root.Path != "" {
			roots = append(roots, root)
		}
	}
	for i := range roots {
		roots[i].Path = filepath.Clean(roots[i].Path)
		if physical, err := Realpath(roots[i].Path); err == nil {
			roots[i].Path = physical
		}
	}
	return roots
}

func Overlapping(a, b string) bool {
	return overlaps(a, b)
}
