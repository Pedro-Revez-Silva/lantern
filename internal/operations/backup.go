package operations

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const backupV1 = "lantern-backup-v1"
const backupV2 = "lantern-backup-v2"

type asset struct {
	Hash string `json:"hash"`
	checksum
}

type recordingMedia struct {
	Protocol    int                    `json:"protocol"`
	Unavailable []unavailableRecording `json:"unavailableRecordings"`
}

type manifest struct {
	Format         string          `json:"format"`
	CreatedAt      string          `json:"createdAt"`
	Database       checksum        `json:"database"`
	ArchiveID      *string         `json:"archiveId"`
	Assets         []asset         `json:"assets"`
	RecordingMedia *recordingMedia `json:"recordingMedia,omitempty"`
}

type BackupResult struct {
	Destination string `json:"destination"`
	Assets      int    `json:"assets"`
	Bytes       int64  `json:"bytes"`
}

type VerifyResult struct {
	Verified  bool   `json:"verified"`
	CreatedAt string `json:"createdAt"`
	Assets    int    `json:"assets"`
}

type RestoreResult struct {
	Database       string  `json:"database"`
	RecordingsRoot *string `json:"recordingsRoot"`
}

func rawChecksum(data []byte) checksum {
	sum := sha256.Sum256(data)
	return checksum{int64(len(data)), hex.EncodeToString(sum[:])}
}

func CreateBackup(ctx context.Context, database, recordingsRoot, destination string) (result BackupResult, err error) {
	source, err := openDatabase(database, "ro")
	if err != nil {
		return result, err
	}
	defer source.Close()
	if err := validateDatabase(ctx, source); err != nil {
		return result, err
	}
	initialID, err := readArchiveIdentity(ctx, source)
	if err != nil {
		return result, err
	}
	protected := []string{database}
	var archive *archiveLock
	if recordingsRoot != "" {
		protected = append(protected, recordingsRoot)
		if initialID != nil {
			archive, err = lockArchive(recordingsRoot, initialID, unix.LOCK_SH)
			if err != nil {
				return result, err
			}
			defer archive.close()
		}
	}
	target, err := destinationPath(destination, protected)
	if err != nil {
		return result, err
	}
	if err := os.Mkdir(target, 0o700); err != nil {
		return result, err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, os.RemoveAll(target))
		}
	}()

	snapshotPath := filepath.Join(target, sqliteName)
	if err := snapshotDatabase(ctx, source, snapshotPath); err != nil {
		return result, err
	}
	if archive != nil {
		if err := archive.check(); err != nil {
			return result, err
		}
	}
	if err := os.Chmod(snapshotPath, 0o600); err != nil {
		return result, err
	}
	snapshot, err := openDatabase(snapshotPath, "ro")
	if err != nil {
		return result, err
	}
	defer snapshot.Close()
	if err := validateDatabase(ctx, snapshot); err != nil {
		return result, err
	}
	refs, err := recordingReferences(ctx, snapshot)
	if err != nil {
		return result, err
	}
	id, err := readArchiveIdentity(ctx, snapshot)
	if err != nil {
		return result, err
	}
	if !sameIdentity(id, initialID) {
		return result, errors.New("Recording archive ownership changed during the backup.")
	}
	if len(refs.hashes) != 0 {
		if recordingsRoot == "" {
			return result, errors.New("Recording media is referenced; provide its archive root for a complete backup.")
		}
		if id == nil {
			return result, errors.New("The recording archive has no ownership identity.")
		}
	}
	assets := []asset{}
	if archive != nil {
		assets, err = backupAssets(ctx, archive, target, refs.hashes)
		if err != nil {
			return result, err
		}
	}
	sum, err := checksumFile(snapshotPath, "")
	if err != nil {
		return result, err
	}
	doc := manifest{Format: backupV1, CreatedAt: nowISO(), Database: sum, ArchiveID: id, Assets: assets}
	if len(refs.unavailable) != 0 {
		doc.Format = backupV2
		doc.RecordingMedia = &recordingMedia{Protocol: 1, Unavailable: refs.unavailable}
	}
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return result, err
	}
	if err := writeNew(filepath.Join(target, "manifest.json"), append(data, '\n')); err != nil {
		return result, err
	}
	if archive != nil {
		if err := archive.check(); err != nil {
			return result, err
		}
	}
	bytes := sum.Bytes
	for _, asset := range assets {
		bytes += asset.Bytes
	}
	return BackupResult{target, len(assets), bytes}, nil
}

func nowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

func backupAssets(ctx context.Context, archive *archiveLock, target string, hashes []string) ([]asset, error) {
	if err := archive.openLayout(); err != nil {
		return nil, err
	}
	directory := filepath.Join(target, "assets")
	if err := os.Mkdir(directory, 0o700); err != nil {
		return nil, err
	}
	assets := make([]asset, 0, len(hashes))
	for _, hash := range hashes {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := archive.check(); err != nil {
			return nil, err
		}
		file := hash + ".bin"
		data, err := readRegular(archive.assets, file, maxAsset)
		if err != nil {
			return nil, archivePathError(err, archive.assets, file)
		}
		if err := archive.check(); err != nil {
			return nil, err
		}
		if media.ArchiveHash(data) != hash {
			return nil, errors.New("A referenced recording asset is damaged.")
		}
		if err := writeNew(filepath.Join(directory, file), data); err != nil {
			return nil, err
		}
		if err := archive.check(); err != nil {
			return nil, err
		}
		assets = append(assets, asset{hash, rawChecksum(data)})
	}
	return assets, nil
}

func readBackupAsset(directory string, entry asset) ([]byte, error) {
	data, err := readRegular(nil, filepath.Join(directory, "assets", entry.Hash+".bin"), maxAsset)
	if err != nil {
		return nil, err
	}
	if rawChecksum(data) != entry.checksum || media.ArchiveHash(data) != entry.Hash {
		return nil, errors.New("A backup recording asset checksum does not match.")
	}
	return data, nil
}

func indexedAssets(doc manifest) map[string]asset {
	assets := make(map[string]asset, len(doc.Assets))
	for _, entry := range doc.Assets {
		assets[entry.Hash] = entry
	}
	return assets
}

func VerifyBackup(ctx context.Context, directory string) (VerifyResult, error) {
	doc, err := verifyBackup(ctx, directory)
	if err != nil {
		return VerifyResult{}, err
	}
	return VerifyResult{true, doc.CreatedAt, len(doc.Assets)}, nil
}

func verifyBackup(ctx context.Context, directory string) (manifest, error) {
	return withVerifiedBackup(ctx, directory, func(doc manifest, _ string) (manifest, error) {
		return doc, nil
	})
}

func withVerifiedBackup[T any](ctx context.Context, directory string, use func(manifest, string) (T, error)) (T, error) {
	var zero T
	staging, err := os.MkdirTemp("", "lantern-verify-")
	if err != nil {
		return zero, err
	}
	defer os.RemoveAll(staging)
	database := filepath.Join(staging, sqliteName)
	doc, err := verifyBackupInto(ctx, directory, database)
	if err != nil {
		return zero, err
	}
	return use(doc, database)
}

func readBackupManifest(directory string) (manifest, json.RawMessage, error) {
	var doc manifest
	data, err := readRegular(nil, filepath.Join(directory, "manifest.json"), 32*1048576)
	if err != nil {
		return doc, nil, err
	}
	incomplete := errors.New("Unsupported or incomplete Lantern backup.")
	var fields map[string]json.RawMessage
	var database map[string]json.RawMessage
	var assets []map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		var syntax *json.SyntaxError
		if errors.As(err, &syntax) {
			if _, err := jsjson.ParseWithDiagnostics(jsstring.Decode(data)); err != nil {
				return doc, nil, err
			}
		}
		return doc, nil, incomplete
	}
	if json.Unmarshal(fields["format"], &doc.Format) != nil ||
		(doc.Format != backupV1 && doc.Format != backupV2) ||
		json.Unmarshal(fields["database"], &database) != nil || database == nil ||
		json.Unmarshal(fields["assets"], &assets) != nil || assets == nil {
		return doc, nil, incomplete
	}
	if !decodeBackupChecksum(database, &doc.Database) {
		return doc, nil, errors.New("The backup database checksum does not match.")
	}
	if field := fields["createdAt"]; field != nil && json.Unmarshal(field, &doc.CreatedAt) != nil {
		return doc, nil, incomplete
	}
	if json.Unmarshal(fields["archiveId"], &doc.ArchiveID) != nil {
		return doc, nil, errors.New("The backup archive index does not match its database.")
	}
	doc.Assets = make([]asset, 0, len(assets))
	for _, fields := range assets {
		var entry asset
		if err := json.Unmarshal(fields["hash"], &entry.Hash); err != nil && fields["hash"] != nil {
			return doc, nil, errors.New("Invalid backup asset reference.")
		}
		if !decodeBackupChecksum(fields, &entry.checksum) {
			entry.Bytes = -1
		}
		doc.Assets = append(doc.Assets, entry)
	}
	recordingMediaJSON := fields["recordingMedia"]
	if recordingMediaJSON != nil && json.Unmarshal(recordingMediaJSON, &doc.RecordingMedia) != nil {
		return doc, nil, incomplete
	}
	return doc, recordingMediaJSON, nil
}

func decodeBackupChecksum(fields map[string]json.RawMessage, sum *checksum) bool {
	var length *int64
	var digest *string
	if json.Unmarshal(fields["bytes"], &length) != nil || length == nil ||
		json.Unmarshal(fields["sha256"], &digest) != nil || digest == nil {
		return false
	}
	*sum = checksum{*length, *digest}
	return true
}

func verifyBackupInto(ctx context.Context, directory, database string) (manifest, error) {
	doc, recordingMediaJSON, err := readBackupManifest(directory)
	if err != nil {
		return doc, err
	}
	source := filepath.Join(directory, sqliteName)
	if err := checkBackupWAL(source); err != nil {
		return doc, err
	}
	actual, err := checksumFile(source, database)
	if err != nil {
		return doc, err
	}
	if actual != doc.Database {
		return doc, errors.New("The backup database checksum does not match.")
	}
	if err := checkBackupWAL(source); err != nil {
		return doc, err
	}
	db, err := openDatabase(database, "ro")
	if err != nil {
		return doc, err
	}
	defer db.Close()
	if err := validateDatabase(ctx, db); err != nil {
		return doc, err
	}
	refs, err := recordingReferences(ctx, db)
	if err != nil {
		return doc, err
	}
	if doc.Format == backupV1 {
		if len(refs.unavailable) != 0 || recordingMediaJSON != nil {
			return doc, errors.New("This backup format cannot represent recording media availability.")
		}
	} else if !validRecordingMedia(recordingMediaJSON, doc.RecordingMedia, refs.unavailable) {
		return doc, errors.New("The backup recording media metadata does not match its database.")
	}
	id, err := readArchiveIdentity(ctx, db)
	if err != nil {
		return doc, err
	}
	seen := map[string]bool{}
	for _, entry := range doc.Assets {
		seen[entry.Hash] = true
	}
	if !sameIdentity(id, doc.ArchiveID) ||
		len(refs.hashes) != len(doc.Assets) || len(seen) != len(refs.hashes) {
		return doc, errors.New("The backup archive index does not match its database.")
	}
	for _, entry := range doc.Assets {
		if err := ctx.Err(); err != nil {
			return doc, err
		}
		if _, ok := slices.BinarySearch(refs.hashes, entry.Hash); !ok || !assetName.MatchString(entry.Hash) {
			return doc, errors.New("Invalid backup asset reference.")
		}
		if _, err := readBackupAsset(directory, entry); err != nil {
			return doc, err
		}
	}
	return doc, nil
}

func checkBackupWAL(database string) error {
	info, err := os.Lstat(database + "-wal")
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != 0 {
		return errors.New("The backup has a WAL outside its database checksum. Earlier versions could verify this backup and omit WAL data on restore. Create a new backup from the original database.")
	}
	return nil
}

func validRecordingMedia(raw json.RawMessage, value *recordingMedia, expected []unavailableRecording) bool {
	if value == nil || value.Protocol != 1 || value.Unavailable == nil || !slices.Equal(value.Unavailable, expected) {
		return false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || len(fields) != 2 {
		return false
	}
	var entries []map[string]json.RawMessage
	if json.Unmarshal(fields["unavailableRecordings"], &entries) != nil {
		return false
	}
	for _, entry := range entries {
		if len(entry) != 2 || entry["id"] == nil || entry["state"] == nil {
			return false
		}
	}
	return true
}

func RestoreBackup(ctx context.Context, source, destination string) (RestoreResult, error) {
	return withVerifiedBackup(ctx, source, func(doc manifest, database string) (RestoreResult, error) {
		return restoreVerifiedBackup(ctx, source, destination, database, doc)
	})
}

func restoreVerifiedBackup(ctx context.Context, source, destination, verifiedDatabase string, doc manifest) (RestoreResult, error) {
	var result RestoreResult
	target, err := destinationPath(destination, []string{source})
	if err != nil {
		return result, err
	}
	if _, err := os.Lstat(target); err == nil {
		return result, &os.PathError{Op: "mkdir", Path: target, Err: unix.EEXIST}
	} else if !errors.Is(err, os.ErrNotExist) {
		return result, err
	}

	staging, err := os.MkdirTemp(filepath.Dir(target), ".lantern-restore-")
	if err != nil {
		return result, err
	}
	defer os.RemoveAll(staging)
	database := filepath.Join(staging, sqliteName)
	copied, err := checksumFile(verifiedDatabase, database)
	if err != nil {
		return result, err
	}
	if copied != doc.Database {
		return result, errors.New("The backup database changed during restore.")
	}
	if doc.ArchiveID != nil {
		if err := restoreArchive(ctx, filepath.Join(staging, "recordings"), source, doc); err != nil {
			return result, err
		}
		root := filepath.Join(target, "recordings")
		result.RecordingsRoot = &root
	}
	if err := sanitizeRestore(ctx, database); err != nil {
		return result, err
	}
	if err := unix.Renameat2(unix.AT_FDCWD, staging, unix.AT_FDCWD, target, unix.RENAME_NOREPLACE); err != nil {
		return RestoreResult{}, &os.PathError{Op: "mkdir", Path: target, Err: err}
	}
	result.Database = filepath.Join(target, sqliteName)
	return result, nil
}

func restoreArchive(ctx context.Context, root, source string, doc manifest) error {
	for _, dir := range []string{root, filepath.Join(root, "assets"), filepath.Join(root, "staging")} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			return err
		}
	}
	data, err := json.Marshal(archiveMarker{Format: archiveFormat, ID: doc.ArchiveID})
	if err != nil {
		return err
	}
	if err := writeNew(filepath.Join(root, ".owner"), append(data, '\n')); err != nil {
		return err
	}
	for _, entry := range doc.Assets {
		if err := ctx.Err(); err != nil {
			return err
		}
		data, err := readBackupAsset(source, entry)
		if err != nil {
			return err
		}
		if err := writeNew(filepath.Join(root, "assets", entry.Hash+".bin"), data); err != nil {
			return err
		}
	}
	return nil
}
