package recordingcleanup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"

	"lantern/internal/fileeffects"
	"lantern/internal/mediaproc"
)

const DefaultHelper = "/usr/local/libexec/lantern-media-fs"

type EffectOptions struct {
	Runner    *mediaproc.Runner
	Helper    string
	Authorize func(context.Context) error
}

func (a *Archive) Stage(ctx context.Context, item JournalItem, options EffectOptions) (mediaproc.FileEffectReport, error) {
	return a.move(ctx, item, false, options)
}

func (a *Archive) Return(ctx context.Context, item JournalItem, options EffectOptions) (mediaproc.FileEffectReport, error) {
	return a.move(ctx, item, true, options)
}

func (a *Archive) move(ctx context.Context, item JournalItem, returning bool, options EffectOptions) (mediaproc.FileEffectReport, error) {
	if !item.valid() || !a.exclusive || a.layout == nil || a.assets == nil {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, ErrLayout)
	}
	if options.Authorize == nil {
		return mediaproc.FileEffectReport{}, mediaproc.ErrEffectNotStarted
	}
	if err := options.Authorize(ctx); err != nil {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, err)
	}
	dir, err := a.openItem(item, !returning)
	if err != nil {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, err)
	}
	defer dir.Close()
	publishedName, slotName := "assets/"+item.Hash+".bin", itemRelative(item)+"/main"
	src, dest := a.root, a.layout
	sourceName, targetName := publishedName, slotName
	sourceDir, targetDir := a.assets, dir
	sourceLeaf, targetLeaf := item.Hash+".bin", "main"
	if returning {
		src, dest = dest, src
		sourceName, targetName = targetName, sourceName
		sourceDir, targetDir = targetDir, sourceDir
		sourceLeaf, targetLeaf = targetLeaf, sourceLeaf
	}
	source, err := fileeffects.Descriptor(src)
	if err != nil {
		return mediaproc.FileEffectReport{}, err
	}
	target, err := fileeffects.Descriptor(dest)
	if err != nil {
		return mediaproc.FileEffectReport{}, err
	}
	sourceRoot, destRoot := a.path, filepath.Join(a.path, "lifecycle")
	if returning {
		sourceRoot, destRoot = destRoot, sourceRoot
	}
	args := []string{
		sourceRoot, destRoot, sourceName, targetName,
		decimal(source.Dev), decimal(source.Ino), decimal(target.Dev), decimal(target.Ino),
	}
	expected, err := readAsset(sourceDir, sourceLeaf, item.Hash, &item.Identity)
	if err != nil || expected.State != "ok" {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, ErrLayout, err)
	}
	return a.effect(ctx, options, mediaproc.MoveFile, append(args, identityArguments(item.Identity)...), func() error {
		if err := a.checkItem(item, dir); err != nil {
			return err
		}
		if err := checkIdentity(sourceDir, sourceLeaf, expected); err != nil {
			return err
		}
		if _, err := fileeffects.Entry(targetDir, targetLeaf); !errors.Is(err, os.ErrNotExist) {
			return ErrLayout
		}
		return nil
	})
}

func (a *Archive) PurgeSlot(ctx context.Context, item JournalItem, operation string, options EffectOptions) (mediaproc.FileEffectReport, error) {
	if !item.valid() || !fileeffects.ValidID(operation) || !a.exclusive || a.layout == nil {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, ErrLayout)
	}
	dir, err := a.openItem(item, false)
	if err != nil {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, err)
	}
	defer dir.Close()
	layout, err := fileeffects.Descriptor(a.layout)
	if err != nil {
		return mediaproc.FileEffectReport{}, err
	}
	hold := ".hold-" + operation
	args := []string{filepath.Join(a.path, a.layout.Name()), decimal(layout.Dev), decimal(layout.Ino), itemRelative(item), "main", hold}
	expected, err := readAsset(dir, "main", item.Hash, &item.Identity)
	if err != nil || expected.State != "ok" {
		return mediaproc.FileEffectReport{}, errors.Join(mediaproc.ErrEffectNotStarted, ErrLayout, err)
	}
	return a.effect(ctx, options, mediaproc.PurgeFile, append(args, identityArguments(item.Identity)...), func() error {
		if err := a.checkItem(item, dir); err != nil {
			return err
		}
		names, err := directoryNames(dir, 2)
		if err != nil || len(names) != 1 || names[0] != "main" {
			return ErrLayout
		}
		return checkIdentity(dir, "main", expected)
	})
}

func checkIdentity(dir *os.File, name string, expected AssetEvidence) error {
	stat, err := fileeffects.Entry(dir, name)
	if err != nil || stat.Ctim != expected.Changed || !identityMatches(stat, expected.Identity) {
		return ErrLayout
	}
	return nil
}

func (a *Archive) checkItem(item JournalItem, held *os.File) error {
	current, err := a.openItem(item, false)
	if err != nil {
		return err
	}
	defer current.Close()
	stat, err := fileeffects.Descriptor(current)
	if err != nil || !descriptorMatches(held, stat) {
		return ErrLayout
	}
	return nil
}

func (a *Archive) effect(ctx context.Context, options EffectOptions, action mediaproc.FileEffect, args []string, check func() error) (mediaproc.FileEffectReport, error) {
	if options.Runner == nil || options.Authorize == nil {
		return mediaproc.FileEffectReport{}, mediaproc.ErrEffectNotStarted
	}
	helper := options.Helper
	if helper == "" {
		helper = DefaultHelper
	}
	job := mediaproc.FileEffectJob{
		Helper: helper, Action: action, Arguments: args, Lifetime: a.marker,
		Authorize: func(ctx context.Context) error {
			if err := options.Authorize(ctx); err != nil {
				return err
			}
			if err := a.Check(); err != nil {
				return err
			}
			return check()
		},
	}
	return options.Runner.RunFileEffect(ctx, job)
}

func itemRelative(item JournalItem) string {
	return "items/" + item.Owner + "/" + item.Item
}

func decimal(value uint64) string {
	return strconv.FormatUint(value, 10)
}

func identityArguments(identity fileeffects.Identity) []string {
	return []string{identity.Device, identity.Inode, identity.Size, identity.Mtime, "1"}
}
