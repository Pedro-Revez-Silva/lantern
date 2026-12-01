package routes

import "lantern/internal/media"

func keepMarked(q recordingQueries, kind string, id any) (bool, error) {
	if id == nil || id == "" {
		return false, nil
	}
	return cleanupExists(q, "SELECT 1 FROM media_keep_current WHERE scope=? AND scope_id=? AND kept=1", kind, id)
}

func keepFileBinding(q recordingQueries) (string, error) {
	protection := "(k.scope='file' AND k.scope_id=f.id) OR (k.scope='title' AND k.scope_id=f.title_id) OR (k.scope='episode' AND k.scope_id=f.episode_id)"
	segments, err := cleanupHas(q, "episode_file_segments")
	if err != nil || !segments {
		return protection, err
	}
	combined, err := cleanupHas(q, "combined_episode_sets")
	if err != nil || !combined {
		return protection, err
	}
	return protection + ` OR (k.scope='episode' AND EXISTS (SELECT 1 FROM combined_episode_sets c
		JOIN episode_file_segments s ON s.set_id=c.id WHERE c.file_id=f.id AND s.episode_id=k.scope_id))`, nil
}

func filePermanentlyKept(q recordingQueries, id string, physical *arrFileProof) (bool, error) {
	present, err := cleanupHas(q, "media_keep_current")
	if err != nil || !present {
		return false, err
	}
	kept, err := keepMarked(q, "file", id)
	if err != nil || kept {
		return kept, err
	}
	binding, err := keepFileBinding(q)
	if err != nil {
		return false, err
	}
	kept, err = cleanupExists(q, "SELECT 1 FROM files f JOIN media_keep_current k ON k.kept=1 AND ("+binding+") WHERE f.id=? LIMIT 1", id)
	if err != nil || kept {
		return kept, err
	}
	identities, err := cleanupHas(q, "catalogued_file_identities")
	if err != nil || !identities {
		return false, err
	}
	aliases := `catalogued_file_identities previous LEFT JOIN files f ON f.id=previous.file_id
		JOIN media_keep_current k ON k.kept=1 AND ((k.scope='file' AND k.scope_id=previous.file_id) OR (` + binding + "))"
	if physical != nil {
		kept, err := cleanupExists(q, "SELECT 1 FROM "+aliases+" WHERE previous.device=? AND previous.inode=? LIMIT 1",
			physical.Device, physical.Inode)
		if err != nil || kept {
			return kept, err
		}
	}
	return cleanupExists(q, `SELECT 1 FROM catalogued_file_identities current JOIN `+aliases+
		` WHERE current.file_id=? AND previous.device=current.device AND previous.inode=current.inode LIMIT 1`, id)
}

type fileKeepProtection string

const (
	fileKept        fileKeepProtection = "kept"
	fileUnprotected fileKeepProtection = "unprotected"
	fileKeepUnknown fileKeepProtection = "unknown"
)

type retainedKeepLocator func(media.Row) (*arrFileProof, bool)

func fileProtection(q recordingQueries, id string, identity *arrFileProof, retained retainedKeepLocator) (fileKeepProtection, error) {
	kept, err := filePermanentlyKept(q, id, identity)
	if err != nil || kept {
		return fileKept, err
	}
	identities, err := cleanupHas(q, "catalogued_file_identities")
	if err != nil || identity == nil || !identities {
		return fileKeepUnknown, err
	}
	present, err := cleanupHas(q, "media_keep_current")
	if err != nil || !present {
		return fileUnprotected, err
	}
	dangling, err := cleanupExists(q, `SELECT 1 FROM media_keep_current k LEFT JOIN files f ON f.id=k.scope_id
		WHERE k.kept=1 AND k.scope='file' AND f.id IS NULL LIMIT 1`)
	if err != nil || dangling {
		return fileKeepUnknown, err
	}
	binding, err := keepFileBinding(q)
	if err != nil {
		return fileKeepUnknown, err
	}
	files, err := scanRows(q, `SELECT f.id,f.path,f.library_id FROM files f WHERE EXISTS
		(SELECT 1 FROM media_keep_current k WHERE k.kept=1 AND (`+binding+"))")
	if err != nil {
		return fileKeepUnknown, err
	}
	for _, file := range files {
		path, _ := file["path"].Text()
		observed, found := arrCatalogueIdentity(path)
		if !found {
			if retained == nil {
				return fileKeepUnknown, nil
			}
			proof, absent := retained(file)
			if absent {
				continue
			}
			if proof == nil {
				return fileKeepUnknown, nil
			}
			observed = *proof
		}
		attested, err := cleanupExists(q, `SELECT 1 FROM catalogued_file_identities
			WHERE file_id=? AND device=? AND inode=? AND size=? AND mtime=? LIMIT 1`,
			file["id"].JS(), observed.Device, observed.Inode, observed.Size, observed.Mtime)
		if err != nil || !attested {
			return fileKeepUnknown, err
		}
	}
	return fileUnprotected, nil
}
