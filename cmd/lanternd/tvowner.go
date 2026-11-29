package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net"
	"path/filepath"
	"runtime"
	"slices"

	"lantern/internal/api"
	"lantern/internal/routes"
)

func tvDVRSelection(owner string, selection api.Selection) (bool, error) {
	selected := slices.Contains(selection.Groups, routes.TVRefreshGroup)
	switch owner {
	case "", "node":
		if selected {
			return false, errors.New("selecting tv-dvr requires LANTERN_TV_TUNER_OWNER=lanternd")
		}
	case "lanternd":
		if !selected || slices.Contains(selection.Groups, "tv-guide") {
			return false, errors.New("LANTERN_TV_TUNER_OWNER=lanternd requires explicit tv-dvr selection without tv-guide")
		}
		return true, nil
	default:
		return false, errors.New("LANTERN_TV_TUNER_OWNER must be node or lanternd")
	}
	return false, nil
}

func acquireTunerOwner(path string) (io.Closer, error) {
	if runtime.GOOS != "linux" {
		return nil, errors.New("native TV ownership requires Linux")
	}
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return nil, fmt.Errorf("cannot resolve the TV and DVR database: %w", err)
	}
	canonical, err = filepath.Abs(canonical)
	if err != nil {
		return nil, err
	}
	name := fmt.Sprintf("@lantern-tv-dvr-%x", sha256.Sum256([]byte(canonical)))
	listener, err := net.Listen("unix", name)
	if err != nil {
		return nil, errors.New("cannot acquire TV and DVR ownership for this database")
	}
	return listener, nil
}

func refusePendingCaptures(ctx context.Context, kernel *api.Kernel) error {
	return kernel.BackgroundRead(ctx, func(read *api.Background) error {
		var pending bool
		err := read.QueryRow(`SELECT EXISTS (
			SELECT 1 FROM dvr_recordings WHERE state IN ('scheduled','recording')
		)`).Scan(&pending)
		if err != nil {
			return err
		}
		if pending {
			return errors.New("native TV ownership requires no pending recordings until DVR capture is ported")
		}
		return nil
	})
}
