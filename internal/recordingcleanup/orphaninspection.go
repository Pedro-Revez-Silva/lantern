package recordingcleanup

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"os"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
)

var ErrInspectSelection = errors.New("Choose 1–32 distinct recording asset hashes from archive inspection.")

type OrphanInspectionLimits struct {
	Assets          int `json:"assets"`
	AssetBytes      int `json:"assetBytes"`
	MinimumAgeHours int `json:"minimumAgeHours"`
	ClaimResources  int `json:"claimResources"`
	ReferenceTracks int `json:"referenceTracks"`
}

type OrphanAssessment struct {
	Hash string `json:"hash"`
	OrphanDecision
	Bytes *int64 `json:"bytes,omitempty"`
}

type OrphanInspection struct {
	InspectionOnly bool                   `json:"inspectionOnly"`
	CheckedAt      int64                  `json:"checkedAt"`
	Limits         OrphanInspectionLimits `json:"limits"`
	Assessments    []OrphanAssessment     `json:"assessments"`
}

type ReadSnapshot func(context.Context, func(Queries) error) error

func ValidateInspectionHashes(hashes []string) error {
	if len(hashes) == 0 || len(hashes) > 32 {
		return ErrInspectSelection
	}
	seen := map[string]bool{}
	for _, hash := range hashes {
		if !fileeffects.ValidHash(hash) || seen[hash] {
			return ErrInspectSelection
		}
		seen[hash] = true
	}
	return nil
}

func (a *Archive) InspectOrphans(ctx context.Context, hashes []string, now func() int64, read ReadSnapshot) (OrphanInspection, error) {
	out := OrphanInspection{true, 0, OrphanInspectionLimits{32, assetLimit, 24, orphanClaimBudget, orphanTrackBudget}, []OrphanAssessment{}}
	if err := ValidateInspectionHashes(hashes); err != nil {
		return out, err
	}
	if err := a.OpenAssets(); err != nil {
		return out, err
	}
	observed := map[string]OrphanAssetClock{}
	for _, hash := range hashes {
		if err := ctx.Err(); err != nil {
			return out, err
		}
		if err := a.Check(); err != nil {
			return out, err
		}
		item, identity, err := a.inspectOrphan(ctx, hash, now, read)
		if err != nil {
			return out, err
		}
		if item.State == "review-candidate" {
			observed[hash] = identity
		}
		out.Assessments = append(out.Assessments, item)
	}
	if err := ctx.Err(); err != nil {
		return out, err
	}
	if err := a.Check(); err != nil {
		return out, err
	}
	managed, err := a.orphanManaged()
	if err != nil {
		return out, err
	}
	for i, item := range out.Assessments {
		if item.State != "review-candidate" {
			continue
		}
		if managed {
			out.Assessments[i].OrphanDecision = protectedOrphan("managed-lifecycle")
			continue
		}
		name, err := namedClock(a.assets, item.Hash+".bin")
		if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, fileeffects.ErrUnsafe) {
			return out, err
		}
		if name != observed[item.Hash] {
			out.Assessments[i].OrphanDecision = unresolvedOrphan("changed")
		}
	}
	if err := a.Check(); err != nil {
		return out, err
	}
	out.CheckedAt = now()
	err = read(ctx, func(q Queries) error {
		for i, item := range out.Assessments {
			if item.State != "review-candidate" {
				continue
			}
			if decision := OrphanMetadata(q, item.Hash, observed[item.Hash], out.CheckedAt, nil); decision.State != "" {
				out.Assessments[i].OrphanDecision = decision
			}
		}
		return nil
	})
	return out, err
}

func (a *Archive) inspectOrphan(ctx context.Context, hash string, now func() int64, read ReadSnapshot) (OrphanAssessment, OrphanAssetClock, error) {
	item := OrphanAssessment{Hash: hash}
	var clock OrphanAssetClock
	name := hash + ".bin"
	file, err := fileeffects.OpenRead(a.assets, name)
	switch {
	case errors.Is(err, unix.ENOENT):
		item.OrphanDecision = unresolvedOrphan("missing")
		return item, clock, nil
	case errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENXIO):
		item.OrphanDecision = unresolvedOrphan("foreign-entry")
		return item, clock, nil
	case err != nil:
		return item, clock, err
	}
	defer file.Close()
	observation, err := fileeffects.Descriptor(file)
	if err != nil {
		return item, clock, err
	}
	clock, err = descriptorClock(file, observation)
	if errors.Is(err, fileeffects.ErrUnsafe) {
		item.OrphanDecision = unresolvedOrphan("foreign-entry")
		return item, clock, nil
	}
	if err != nil {
		return item, clock, err
	}
	at := now()
	switch {
	case observation.Size > assetLimit:
		item.OrphanDecision = unresolvedOrphan("oversized")
		return item, clock, nil
	case clock.Born <= 0 || clock.Changed <= 0 || observation.Mtim.Nano() <= 0 || clock.Latest()/1000000 > at:
		item.OrphanDecision = unresolvedOrphan("clock-unknown")
		return item, clock, nil
	}
	bytes := observation.Size
	item.Bytes = &bytes
	err = read(ctx, func(q Queries) error {
		item.OrphanDecision = OrphanMetadata(q, hash, clock, at, nil)
		return nil
	})
	if err != nil || item.State != "" {
		return item, clock, err
	}
	if clock.Latest()/1000000 >= at-86400000 {
		item.OrphanDecision = protectedOrphan("recent")
		return item, clock, nil
	}
	managed, err := a.orphanManaged()
	if err != nil || managed {
		item.OrphanDecision = protectedOrphan("managed-lifecycle")
		return item, clock, err
	}
	matching, err := checksumOrphan(ctx, file, hash)
	if err != nil {
		return item, clock, err
	}
	if err := a.Check(); err != nil {
		return item, clock, err
	}
	after, err := fileeffects.Descriptor(file)
	if err != nil {
		return item, clock, err
	}
	held, err := descriptorClock(file, after)
	if err != nil && !errors.Is(err, fileeffects.ErrUnsafe) {
		return item, clock, err
	}
	named, err := namedClock(a.assets, name)
	if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, fileeffects.ErrUnsafe) {
		return item, clock, err
	}
	if held != clock || named != clock {
		item.OrphanDecision = unresolvedOrphan("changed")
		return item, clock, nil
	}
	if !matching {
		item.OrphanDecision = unresolvedOrphan("content-mismatch")
	} else {
		item.OrphanDecision = OrphanDecision{"review-candidate", "unreferenced-old-unowned"}
		err = read(ctx, func(q Queries) error {
			if decision := OrphanMetadata(q, hash, clock, now(), nil); decision.State != "" {
				item.OrphanDecision = decision
			}
			return nil
		})
	}
	return item, clock, err
}

func (a *Archive) orphanManaged() (bool, error) {
	_, err := fileeffects.Entry(a.root, "lifecycle")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func descriptorClock(file *os.File, stat unix.Stat_t) (OrphanAssetClock, error) {
	return makeOrphanClock(int(file.Fd()), "", unix.AT_EMPTY_PATH, stat)
}

func namedClock(dir *os.File, name string) (OrphanAssetClock, error) {
	stat, err := fileeffects.Entry(dir, name)
	if err != nil {
		return OrphanAssetClock{}, err
	}
	return makeOrphanClock(int(dir.Fd()), name, unix.AT_SYMLINK_NOFOLLOW, stat)
}

func makeOrphanClock(dir int, name string, flags int, stat unix.Stat_t) (OrphanAssetClock, error) {
	identity, ok := fileeffects.IdentityOf(stat)
	if !ok {
		return OrphanAssetClock{}, fileeffects.ErrUnsafe
	}
	birth := int64(0)
	var clocks unix.Statx_t
	if err := unix.Statx(dir, name, flags, unix.STATX_BTIME|unix.STATX_INO, &clocks); err == nil && clocks.Mask&unix.STATX_BTIME != 0 && clocks.Ino == stat.Ino {
		birth = clocks.Btime.Sec*1000000000 + int64(clocks.Btime.Nsec)
	}
	return OrphanAssetClock{identity, stat.Ctim.Nano(), birth}, nil
}

func checksumOrphan(ctx context.Context, file *os.File, hash string) (bool, error) {
	digest := sha256.New()
	encoder := base64.NewEncoder(base64.StdEncoding, digest)
	slab := make([]byte, 96*1024)
	limited := io.LimitReader(file, assetLimit+1)
	var used int64
	for {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		n, err := limited.Read(slab)
		used += int64(n)
		if used > assetLimit {
			return false, nil
		}
		if _, writeErr := encoder.Write(slab[:n]); writeErr != nil {
			return false, writeErr
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return false, err
		}
	}
	if err := encoder.Close(); err != nil {
		return false, err
	}
	return hex.EncodeToString(digest.Sum(nil)) == hash, nil
}
