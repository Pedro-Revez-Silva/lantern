package operations

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/jsdate"
	"lantern/internal/media"
)

type ArchiveInspection struct {
	Referenced int      `json:"referenced"`
	Missing    []string `json:"missing"`
	Damaged    []string `json:"damaged"`
	Repaired   []string `json:"repaired"`
	Unused     []string `json:"unused"`
	Staging    []string `json:"staging"`
}

func InspectArchive(ctx context.Context, database, recordingsRoot string) (ArchiveInspection, error) {
	return inspectArchive(ctx, database, recordingsRoot, "")
}

func RepairArchive(ctx context.Context, database, recordingsRoot, source string) (ArchiveInspection, error) {
	if source == "" {
		return ArchiveInspection{}, errors.New("Repair requires a verified --source backup.")
	}
	return inspectArchive(ctx, database, recordingsRoot, source)
}

func inspectArchive(ctx context.Context, database, recordingsRoot, repairFrom string) (ArchiveInspection, error) {
	var result ArchiveInspection
	db, err := openDatabase(database, "ro")
	if err != nil {
		return result, err
	}
	defer db.Close()
	if err := validateDatabase(ctx, db); err != nil {
		return result, err
	}
	identity, err := readArchiveIdentity(ctx, db)
	if err != nil {
		return result, err
	}
	if err := checkArchiveLayout(recordingsRoot, identity); err != nil {
		return result, err
	}
	mode := unix.LOCK_SH
	if repairFrom != "" {
		mode = unix.LOCK_EX
	}
	archive, err := lockArchive(recordingsRoot, identity, mode)
	if err != nil {
		return result, err
	}
	defer archive.close()
	if err := archive.openLayout(); err != nil {
		return result, err
	}
	refs, err := recordingReferences(ctx, db)
	if err != nil {
		return result, err
	}

	var backupAssets map[string]asset
	if repairFrom != "" {
		backup, err := verifyBackup(ctx, repairFrom)
		if err != nil {
			return result, err
		}
		if !sameIdentity(backup.ArchiveID, identity) {
			return result, errOtherArchive
		}
		backupAssets = indexedAssets(backup)
	}

	result = ArchiveInspection{Referenced: len(refs.hashes), Missing: []string{}, Damaged: []string{}, Repaired: []string{}, Unused: []string{}, Staging: []string{}}
	for _, hash := range refs.hashes {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if err := archive.check(); err != nil {
			return result, err
		}
		name := hash + ".bin"
		payload, err := readRegular(archive.assets, name, maxAsset)
		if errors.Is(err, os.ErrNotExist) {
			entry, found := backupAssets[hash]
			if !found {
				result.Missing = append(result.Missing, hash)
				continue
			}
			payload, err := readBackupAsset(repairFrom, entry)
			if err != nil {
				return result, err
			}
			if err := archive.check(); err != nil {
				return result, err
			}
			if err := writeNewAt(archive.assets, name, payload); err != nil {
				return result, err
			}
			if err := archive.check(); err != nil {
				return result, err
			}
			result.Repaired = append(result.Repaired, hash)
			continue
		}
		if err != nil {
			return result, archivePathError(err, archive.assets, name)
		}
		if err := archive.check(); err != nil {
			return result, err
		}
		if media.ArchiveHash(payload) != hash {
			result.Damaged = append(result.Damaged, hash)
		}
	}
	assets, err := archive.assets.Readdirnames(-1)
	if err != nil {
		return result, err
	}
	for _, file := range assets {
		if hash, ok := strings.CutSuffix(file, ".bin"); ok && assetName.MatchString(hash) {
			if _, referenced := slices.BinarySearch(refs.hashes, hash); !referenced {
				result.Unused = append(result.Unused, file)
			}
		}
	}
	staging, err := archive.staging.Readdirnames(-1)
	if err != nil {
		return result, err
	}
	result.Staging = append(result.Staging, staging...)
	slices.Sort(result.Unused)
	slices.Sort(result.Staging)
	return result, archive.check()
}

type stateCount struct {
	State string `json:"state"`
	Count int64  `json:"count"`
}

type backupHealth struct {
	CreatedAt string   `json:"createdAt"`
	AgeHours  *float64 `json:"ageHours"`
	Healthy   bool     `json:"healthy"`
	Assets    int      `json:"assets"`
}

type Status struct {
	Healthy      bool               `json:"healthy"`
	Database     string             `json:"database"`
	Jobs         []stateCount       `json:"jobs"`
	Captures     []stateCount       `json:"captures"`
	Archive      *ArchiveInspection `json:"archive"`
	ArchiveState string             `json:"archiveState"`
	Backup       *backupHealth      `json:"backup"`
	FreeBytes    float64            `json:"freeBytes"`
}

func RuntimeStatus(ctx context.Context, database, recordingsRoot, backupSource string, maximumAge float64) (Status, error) {
	var result Status
	if math.IsNaN(maximumAge) || maximumAge <= 0 || maximumAge > 87600 {
		return result, errors.New("Choose a maximum backup age between zero and 87600 hours.")
	}
	db, err := openDatabase(database, "ro")
	if err != nil {
		return result, err
	}
	defer db.Close()
	if err := validateDatabase(ctx, db); err != nil {
		return result, err
	}
	result.Database = "ok"
	result.Jobs, err = readStateCounts(ctx, db, "SELECT state,COUNT(*) FROM background_jobs GROUP BY state")
	if err != nil {
		return result, err
	}
	result.Captures, err = readStateCounts(ctx, db, "SELECT state,COUNT(*) FROM dvr_recordings GROUP BY state")
	if err != nil {
		return result, err
	}
	result.ArchiveState = "not-configured"
	if recordingsRoot != "" {
		result.ArchiveState = "uninitialized"
		identity, err := readArchiveIdentity(ctx, db)
		if err != nil {
			return result, err
		}
		inspect := identity != nil
		if !inspect {
			refs, err := recordingReferences(ctx, db)
			if err != nil {
				return result, err
			}
			inspect = len(refs.hashes) != 0
		}
		if inspect {
			archive, err := InspectArchive(ctx, database, recordingsRoot)
			if err != nil {
				return result, err
			}
			result.ArchiveState, result.Archive = "verified", &archive
		}
	}
	if backupSource != "" {
		doc, err := verifyBackup(ctx, backupSource)
		if err != nil {
			return result, err
		}
		identity, err := readArchiveIdentity(ctx, db)
		if err != nil {
			return result, err
		}
		if !sameIdentity(doc.ArchiveID, identity) {
			return result, errors.New("The monitored backup belongs to another archive.")
		}
		result.Backup = &backupHealth{CreatedAt: doc.CreatedAt, Assets: len(doc.Assets)}
		if created, ok := jsdate.Parse(doc.CreatedAt); ok {
			hours := (float64(time.Now().UnixMilli()) - created) / 3600000
			result.Backup.AgeHours = &hours
			result.Backup.Healthy = hours >= -0.1 && hours <= maximumAge
		}
	}
	disk := recordingsRoot
	if disk == "" {
		absolute, err := filepath.Abs(database)
		if err != nil {
			return result, err
		}
		disk = filepath.Dir(absolute)
	}
	var stats unix.Statfs_t
	if err := unix.Statfs(disk, &stats); err != nil {
		return result, &os.PathError{Op: "statfs", Path: disk, Err: err}
	}
	refs, err := recordingReferences(ctx, db)
	if err != nil {
		return result, err
	}
	result.FreeBytes = float64(stats.Bavail) * float64(stats.Bsize)
	result.Healthy = (len(refs.hashes) == 0 || result.Archive != nil) &&
		(result.Archive == nil || len(result.Archive.Missing)+len(result.Archive.Damaged) == 0) &&
		(result.Backup == nil || result.Backup.Healthy) && result.FreeBytes >= 64*1048576
	return result, nil
}

func readStateCounts(ctx context.Context, db queryer, query string) ([]stateCount, error) {
	out := []stateCount{}
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var count stateCount
		if err := rows.Scan(&count.State, &count.Count); err != nil {
			return nil, err
		}
		out = append(out, count)
	}
	return out, rows.Err()
}
