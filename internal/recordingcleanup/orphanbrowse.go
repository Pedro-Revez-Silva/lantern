package recordingcleanup

import (
	"database/sql"
	"errors"
	"os"
	"strconv"

	"lantern/internal/fileeffects"
	"lantern/internal/store"
)

var ErrOrphanSchema = errors.New("Orphan media data was written by a different Lantern version. Nothing was changed.")

type archiveInode struct {
	device, inode uint64
}

type AssetDirectory struct {
	root, marker, assets archiveInode
	file                 *os.File
}

func inode(file *os.File) (archiveInode, error) {
	st, err := fileeffects.Descriptor(file)
	return archiveInode{st.Dev, st.Ino}, err
}

func (a *Archive) assetInodes() (root, marker, assets archiveInode, err error) {
	if err = a.OpenAssets(); err != nil {
		return
	}
	if root, err = inode(a.root); err != nil {
		return
	}
	if marker, err = inode(a.marker); err != nil {
		return
	}
	assets, err = inode(a.assets)
	return
}

func (a *Archive) BrowseAssets() (*AssetDirectory, error) {
	root, marker, assets, err := a.assetInodes()
	if err != nil {
		return nil, err
	}
	file, err := fileeffects.OpenDirectory(a.root, "assets")
	if err != nil {
		return nil, err
	}
	directory := &AssetDirectory{root, marker, assets, file}
	if !directory.Bound(a) {
		directory.Close()
		return nil, ErrArchiveOwnership
	}
	return directory, nil
}

func (d *AssetDirectory) Bound(a *Archive) bool {
	root, marker, assets, err := a.assetInodes()
	if err != nil || root != d.root || marker != d.marker || assets != d.assets {
		return false
	}
	if d.file == nil {
		return true
	}
	dir, err := inode(d.file)
	return err == nil && dir == d.assets
}

func (d *AssetDirectory) Next() (string, error) {
	names, err := d.file.Readdirnames(1)
	if len(names) != 0 {
		return names[0], nil
	}
	return "", err
}

func (d *AssetDirectory) Close() {
	if d.file != nil {
		_ = d.file.Close()
		d.file = nil
	}
}

func (d *AssetDirectory) Observe(hash string) (OrphanAssetClock, OrphanDecision, error) {
	if !fileeffects.ValidHash(hash) {
		return OrphanAssetClock{}, unresolvedOrphan("foreign-entry"), nil
	}
	clock, err := namedClock(d.file, hash+".bin")
	bytes := clock.Bytes()
	switch {
	case errors.Is(err, os.ErrNotExist):
		return OrphanAssetClock{}, unresolvedOrphan("changed"), nil
	case errors.Is(err, fileeffects.ErrUnsafe):
		return OrphanAssetClock{}, unresolvedOrphan("foreign-entry"), nil
	case err != nil:
		return OrphanAssetClock{}, OrphanDecision{}, err
	case bytes < 1:
		return clock, unresolvedOrphan("foreign-entry"), nil
	case bytes > assetLimit:
		return clock, unresolvedOrphan("oversized"), nil
	default:
		return clock, OrphanDecision{}, nil
	}
}

func OrphanCandidateFence(q Queries, hash string, clock OrphanAssetClock, at int64) (OrphanDecision, error) {
	return OrphanStageFence(q, hash, clock, at, nil, nil)
}

func OrphanStageFence(q Queries, hash string, clock OrphanAssetClock, at int64, owner *OrphanMetadataOwner, except any) (OrphanDecision, error) {
	facts, err := orphanCandidateFacts(q, hash, clock, at, owner, except)
	if errors.Is(err, ErrOrphanSchema) {
		return OrphanDecision{}, err
	}
	if err != nil {
		return unresolvedOrphan("reference-unknown"), nil
	}
	return facts, nil
}

func orphanCandidateFacts(q Queries, hash string, clock OrphanAssetClock, at int64, owner *OrphanMetadataOwner, except any) (OrphanDecision, error) {
	pending, err := schemaTable(q, "recording_orphan_operation_items")
	if err != nil {
		return OrphanDecision{}, err
	}
	if pending && checkIndex(q, "recording_orphan_items_hash", "hash") != nil {
		return unresolvedOrphan("indexes-unavailable"), nil
	}
	schema, err := schemaTable(q, "recording_orphan_policy")
	if err != nil {
		return OrphanDecision{}, err
	}
	if schema {
		var version store.Value
		err := referenceRow(q, "SELECT value FROM settings WHERE key='recording_orphan_schema'").Scan(&version)
		if err == nil && version.JS() != "1" {
			return OrphanDecision{}, ErrOrphanSchema
		}
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return OrphanDecision{}, err
		}
	}
	mtime, _ := strconv.ParseInt(clock.Mtime, 10, 64)
	if clock.Born <= 0 || clock.Changed <= 0 || mtime <= 0 || clock.Latest()/1000000 > at {
		return unresolvedOrphan("clock-unknown"), nil
	}
	if clock.Latest()/1000000 >= at-86400000 {
		return protectedOrphan("recent"), nil
	}
	if pending {
		var found int
		err := referenceRow(q, `SELECT 1 FROM recording_orphan_operation_items i INDEXED BY recording_orphan_items_hash
			JOIN recording_orphan_progress p ON p.operation_id=i.operation_id
			JOIN recording_orphan_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
			WHERE i.hash=? AND i.operation_id IS NOT ? AND (p.state IN ('running','interrupted') OR p.verified=0
			  OR o.outcome IN ('pending','unknown') OR o.location IN ('private','both','unknown')) LIMIT 1`, hash, except).Scan(&found)
		if err == nil {
			return protectedOrphan("orphan-pending"), nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return OrphanDecision{}, err
		}
	}
	purge, err := schemaTable(q, "recording_purge_assets")
	if err != nil {
		return OrphanDecision{}, err
	}
	if purge {
		if checkIndex(q, "recording_orphan_purge_asset_hash", "hash", "operation_id") != nil {
			return unresolvedOrphan("indexes-unavailable"), nil
		}
		var found int
		err := referenceRow(q, "SELECT 1 FROM recording_purge_assets INDEXED BY recording_orphan_purge_asset_hash WHERE hash=? LIMIT 1", hash).Scan(&found)
		if err == nil {
			return protectedOrphan("managed-lifecycle"), nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return OrphanDecision{}, err
		}
	}
	return OrphanMetadata(q, hash, clock, at, owner), nil
}
