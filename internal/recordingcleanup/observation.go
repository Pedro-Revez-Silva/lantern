package recordingcleanup

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"strings"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
)

type AssetEvidence struct {
	State    string
	Reason   string
	Identity fileeffects.Identity
	Bytes    int64
	Changed  unix.Timespec
}

func (a *Archive) PublishedBytes(hash string) (int64, error) {
	if !fileeffects.ValidHash(hash) || a.assets == nil {
		return 0, ErrLayout
	}
	if err := a.Check(); err != nil {
		return 0, err
	}
	info, err := fileeffects.Entry(a.assets, hash+".bin")
	if err != nil {
		return 0, err
	}
	return info.Blocks * 512, nil
}

func (a *Archive) PublishedClock(hash string) (OrphanAssetClock, error) {
	if !fileeffects.ValidHash(hash) || a.assets == nil {
		return OrphanAssetClock{}, ErrLayout
	}
	if err := a.Check(); err != nil {
		return OrphanAssetClock{}, err
	}
	return namedClock(a.assets, hash+".bin")
}

func (a *Archive) PublishedIdentity(hash string) (*fileeffects.Identity, error) {
	if !fileeffects.ValidHash(hash) || a.assets == nil {
		return nil, ErrLayout
	}
	if err := a.Check(); err != nil {
		return nil, err
	}
	stat, err := fileeffects.Entry(a.assets, hash+".bin")
	if err != nil {
		return nil, err
	}
	identity, ok := fileeffects.IdentityOf(stat)
	if !ok || stat.Size < 1 || stat.Size > assetLimit {
		return nil, ErrLayout
	}
	return &identity, nil
}

func (a *Archive) SlotClock(item JournalItem) (OrphanAssetClock, error) {
	dir, err := a.openItem(item, false)
	if err != nil {
		return OrphanAssetClock{}, err
	}
	defer dir.Close()
	clock, err := namedClock(dir, "main")
	if err == nil && clock.Identity != item.Identity {
		err = ErrLayout
	}
	return clock, err
}

func (a *Archive) SlotBytes(item JournalItem) (int64, error) {
	dir, err := a.openItem(item, false)
	if err != nil {
		return 0, err
	}
	defer dir.Close()
	stat, err := fileeffects.Entry(dir, "main")
	if err != nil {
		return 0, err
	}
	if !identityMatches(stat, item.Identity) {
		return 0, ErrLayout
	}
	return stat.Blocks * 512, nil
}

func (a *Archive) InspectAsset(hash string, expected *fileeffects.Identity) (AssetEvidence, error) {
	if !fileeffects.ValidHash(hash) {
		return AssetEvidence{}, ErrLayout
	}
	if err := a.Check(); err != nil {
		return AssetEvidence{}, err
	}
	if a.assets == nil {
		return AssetEvidence{}, ErrLayout
	}
	return readAsset(a.assets, hash+".bin", hash, expected)
}

func (a *Archive) InspectSlot(item JournalItem) (AssetEvidence, error) {
	dir, err := a.openItem(item, false)
	if errors.Is(err, os.ErrNotExist) {
		return AssetEvidence{State: "missing"}, nil
	}
	if err != nil {
		return AssetEvidence{}, err
	}
	defer dir.Close()
	names, err := directoryNames(dir, 2)
	if err != nil {
		return AssetEvidence{}, err
	}
	if len(names) == 0 {
		return AssetEvidence{State: "missing"}, nil
	}
	if len(names) != 1 || names[0] != "main" {
		return AssetEvidence{State: "foreign"}, nil
	}
	return readAsset(dir, "main", item.Hash, &item.Identity)
}

func readAsset(dir *os.File, name, hash string, expected *fileeffects.Identity) (AssetEvidence, error) {
	f, err := fileeffects.OpenRead(dir, name)
	if errors.Is(err, os.ErrNotExist) {
		return AssetEvidence{State: "missing"}, nil
	}
	if errors.Is(err, unix.ELOOP) {
		return AssetEvidence{State: "foreign"}, nil
	}
	if err != nil {
		return AssetEvidence{}, err
	}
	defer f.Close()
	before, err := fileeffects.Descriptor(f)
	if err != nil {
		return AssetEvidence{}, err
	}
	identity, ok := fileeffects.IdentityOf(before)
	if !ok || expected != nil && *expected != identity {
		return AssetEvidence{State: "foreign"}, nil
	}
	if before.Size > assetLimit {
		return AssetEvidence{State: "foreign", Reason: "oversized"}, nil
	}
	digest := sha256.New()
	encoder := base64.NewEncoder(base64.StdEncoding, digest)
	n, err := io.Copy(encoder, io.LimitReader(f, before.Size+1))
	if err = errors.Join(err, encoder.Close()); err != nil {
		return AssetEvidence{}, err
	}
	after, err := fileeffects.Descriptor(f)
	if err != nil {
		return AssetEvidence{}, err
	}
	named, err := fileeffects.Entry(dir, name)
	if errors.Is(err, os.ErrNotExist) {
		return AssetEvidence{State: "foreign", Reason: "changed"}, nil
	}
	if err != nil {
		return AssetEvidence{}, err
	}
	if n != before.Size || !identityMatches(after, identity) || !identityMatches(named, identity) ||
		before.Ctim != after.Ctim || before.Ctim != named.Ctim {
		return AssetEvidence{State: "foreign", Reason: "changed"}, nil
	}
	if hex.EncodeToString(digest.Sum(nil)) != hash {
		return AssetEvidence{State: "foreign", Reason: "content-mismatch"}, nil
	}
	return AssetEvidence{State: "ok", Identity: identity, Bytes: before.Blocks * 512, Changed: before.Ctim}, nil
}

func identityMatches(stat unix.Stat_t, expected fileeffects.Identity) bool {
	actual, ok := fileeffects.IdentityOf(stat)
	return ok && actual == expected
}

type itemEvidence struct {
	hasHold, foreign, hasItemDir, hasSlot, hasAsset, exactSlot, exactAsset bool
}

func (a *Archive) observe(item JournalItem) (itemEvidence, error) {
	var seen itemEvidence
	dir, err := a.openItem(item, false)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return seen, err
	}
	if dir != nil {
		seen.hasItemDir = true
		defer dir.Close()
		names, err := directoryNames(dir, 2)
		if err != nil {
			return seen, err
		}
		for _, name := range names {
			switch {
			case name == "main":
				stat, err := fileeffects.Entry(dir, name)
				if err != nil {
					return seen, err
				}
				seen.hasSlot = true
				seen.exactSlot = identityMatches(stat, item.Identity)
			case strings.HasPrefix(name, ".hold-"):
				seen.hasHold = true
			default:
				seen.foreign = true
			}
		}
	}
	if a.assets == nil {
		return seen, ErrLayout
	}
	stat, err := fileeffects.Entry(a.assets, item.Hash+".bin")
	if err == nil {
		seen.hasAsset, seen.exactAsset = true, identityMatches(stat, item.Identity)
	} else if !errors.Is(err, os.ErrNotExist) {
		return seen, err
	}
	return seen, nil
}

func (a *Archive) ObservePurge(item PurgeItem, receipt bool) string {
	seen, err := a.observe(item.JournalItem)
	if err != nil || seen.hasHold || seen.foreign {
		return "unknown"
	}
	switch {
	case receipt && !seen.hasSlot:
		return "removed"
	case receipt || seen.hasSlot && !seen.exactSlot:
		return "unknown"
	case item.Stage == "asset" && seen.exactAsset && !seen.hasSlot:
		return "retained"
	case seen.exactSlot && !seen.exactAsset:
		return "staged"
	default:
		return "unknown"
	}
}

func (a *Archive) ObserveReturn(item JournalItem) string {
	seen, err := a.observe(item)
	if err != nil || seen.hasHold || seen.foreign {
		return "unknown"
	}
	switch {
	case seen.exactSlot && !seen.hasAsset:
		return "staged"
	case seen.exactSlot && !seen.exactAsset:
		return "occupied"
	case !seen.hasSlot && seen.exactAsset:
		return "returned"
	default:
		return "unknown"
	}
}

func (a *Archive) ObserveOrphanPurge(item JournalItem, receipt bool) string {
	switch a.ObservePurge(PurgeItem{JournalItem: item, Stage: "staged"}, receipt) {
	case "removed":
		return "removed"
	case "staged":
		return "retained"
	default:
		return "unknown"
	}
}
