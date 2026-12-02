package operations

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"

	"golang.org/x/sys/unix"

	"lantern/internal/media"
)

var errOtherArchive = errors.New("The recovery backup belongs to another archive.")
var errAssetChanged = errors.New("A recording asset changed during recovery. Stop all archive writers first.")

type ArchiveRecovery struct {
	Quarantine  string   `json:"quarantine"`
	Recovered   []string `json:"recovered"`
	Unavailable []string `json:"unavailable"`
}

type recoveryJournal struct {
	file *os.File
}

func (j recoveryJournal) record(entry any) error {
	if err := json.NewEncoder(j.file).Encode(entry); err != nil {
		return err
	}
	return j.file.Sync()
}

func RecoverArchive(ctx context.Context, database, recordingsRoot, source, quarantine string) (ArchiveRecovery, error) {
	var result ArchiveRecovery
	backup, err := verifyBackup(ctx, source)
	if err != nil {
		return result, err
	}
	db, err := openDatabase(database, "ro")
	if err != nil {
		return result, err
	}
	defer db.Close()
	if err := validateDatabase(ctx, db); err != nil {
		return result, err
	}
	id, err := readArchiveIdentity(ctx, db)
	if err != nil {
		return result, err
	}
	if !sameIdentity(backup.ArchiveID, id) {
		return result, errOtherArchive
	}
	if err := checkArchiveLayout(recordingsRoot, id); err != nil {
		return result, err
	}
	archive, err := lockArchive(recordingsRoot, id, unix.LOCK_EX)
	if err != nil {
		return result, err
	}
	defer archive.close()
	if err := archive.openLayout(); err != nil {
		return result, err
	}

	target, err := destinationPath(quarantine, []string{database, recordingsRoot, source})
	if err != nil {
		return result, err
	}
	if err := os.Mkdir(target, 0o700); err != nil {
		return result, err
	}
	dir, err := openDirectory(nil, target)
	if err != nil {
		return result, err
	}
	defer dir.Close()
	file, err := createNew(dir, "recovery.jsonl")
	if err != nil {
		return result, err
	}
	defer file.Close()
	journal := recoveryJournal{file}
	start := struct {
		At        string  `json:"at"`
		Kind      string  `json:"kind"`
		ArchiveID *string `json:"archiveId"`
	}{nowISO(), "started", id}
	if err := journal.record(start); err != nil {
		return result, err
	}
	refs, err := recordingReferences(ctx, db)
	if err != nil {
		return result, err
	}

	result = ArchiveRecovery{Quarantine: target, Recovered: []string{}, Unavailable: []string{}}
	assets := indexedAssets(backup)
	for _, hash := range refs.hashes {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if err := archive.check(); err != nil {
			return result, err
		}
		name := hash + ".bin"
		before, healthy, err := recoveryAssetState(archive.assets, name, hash)
		if err != nil {
			return result, err
		}
		if healthy {
			continue
		}
		entry, found := assets[hash]
		if !found {
			result.Unavailable = append(result.Unavailable, hash)
			continue
		}
		payload, err := readBackupAsset(source, entry)
		if err != nil {
			return result, err
		}
		if err := recoverAsset(archive, dir, journal, hash, name, before, payload); err != nil {
			return result, err
		}
		result.Recovered = append(result.Recovered, hash)
	}
	finish := struct {
		At          string   `json:"at"`
		Kind        string   `json:"kind"`
		Recovered   []string `json:"recovered"`
		Unavailable []string `json:"unavailable"`
	}{nowISO(), "finished", result.Recovered, result.Unavailable}
	if err := journal.record(finish); err != nil {
		return result, err
	}
	return result, archive.check()
}

func statAsset(directory *os.File, name string) (unix.Stat_t, error) {
	var stat unix.Stat_t
	if err := unix.Fstatat(int(directory.Fd()), name, &stat, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return stat, archivePathError(&os.PathError{Op: "lstat", Path: name, Err: err}, directory, name)
	}
	return stat, nil
}

func recoveryAssetState(directory *os.File, name, hash string) (*unix.Stat_t, bool, error) {
	before, err := statAsset(directory, name)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if before.Mode&unix.S_IFMT != unix.S_IFREG {
		return nil, false, errors.New("Recovery refuses non-regular recording assets.")
	}
	if before.Size > maxAsset {
		return &before, false, nil
	}
	payload, err := readRegular(directory, name, maxAsset)
	if errors.Is(err, os.ErrNotExist) {
		return &before, false, nil
	}
	if err != nil {
		return nil, false, archivePathError(err, directory, name)
	}
	return &before, media.ArchiveHash(payload) == hash, nil
}

func recoverAsset(archive *archiveLock, quarantine *os.File, journal recoveryJournal, hash, name string, before *unix.Stat_t, payload []byte) (err error) {
	var disk unix.Statfs_t
	if err := unix.Fstatfs(int(archive.root.Fd()), &disk); err != nil {
		return &os.PathError{Op: "statfs", Path: archive.path, Err: err}
	}
	required := float64(len(payload) + 64*1048576)
	if before != nil {
		required += float64(before.Size)
	}
	if float64(disk.Bavail)*float64(disk.Bsize) < required {
		return errors.New("Insufficient disk space for preserved damaged media and recovery.")
	}

	var nonce [16]byte
	rand.Read(nonce[:])
	staged := hex.EncodeToString(nonce[:]) + ".part"
	if err := writeNewAt(archive.staging, staged, payload); err != nil {
		return err
	}
	defer func() {
		unlinkErr := unix.Unlinkat(int(archive.staging.Fd()), staged, 0)
		if unlinkErr != nil && !errors.Is(unlinkErr, os.ErrNotExist) {
			err = &os.PathError{Op: "unlink", Path: archive.staging.Name() + "/" + staged, Err: unlinkErr}
		}
	}()

	if err := archive.check(); err != nil {
		return err
	}
	if before == nil {
		if err := writeNewAt(archive.assets, name, payload); err != nil {
			return err
		}
	} else {
		if err := preserveAsset(archive.assets, quarantine, journal, hash, name, *before); err != nil {
			return err
		}
		if err := archive.check(); err != nil {
			return err
		}
		if err := unix.Renameat(int(archive.staging.Fd()), staged, int(archive.assets.Fd()), name); err != nil {
			return &os.LinkError{Op: "rename", Old: archive.staging.Name() + "/" + staged, New: archive.assets.Name() + "/" + name, Err: err}
		}
	}
	if err := archive.check(); err != nil {
		return err
	}
	return journal.record(struct {
		At   string `json:"at"`
		Kind string `json:"kind"`
		Hash string `json:"hash"`
	}{nowISO(), "recovered", hash})
}

func preserveAsset(directory, quarantine *os.File, journal recoveryJournal, hash, name string, before unix.Stat_t) error {
	preserved := hash + ".damaged"
	copied, err := checksumFileAt(directory, name, quarantine, preserved)
	if err != nil {
		return archivePathError(err, directory, name)
	}
	current, err := statAsset(directory, name)
	if err != nil {
		return err
	}
	if current.Mode&unix.S_IFMT == unix.S_IFLNK || current.Dev != before.Dev || current.Ino != before.Ino ||
		current.Size != before.Size || current.Mtim != before.Mtim {
		return errAssetChanged
	}
	again, err := checksumFileAt(directory, name, nil, "")
	if err != nil {
		return archivePathError(err, directory, name)
	}
	if again != copied {
		return errAssetChanged
	}
	return journal.record(struct {
		At   string `json:"at"`
		Kind string `json:"kind"`
		Hash string `json:"hash"`
		File string `json:"file"`
		checksum
	}{nowISO(), "preserved", hash, preserved, copied})
}
