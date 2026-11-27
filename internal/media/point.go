package media

import (
	"strconv"
)

func NewPointResolver(options Options, db DB) *Resolver {
	r := NewResolver(options, db)
	r.point = true
	return r
}

func physicalForms(text string) []any {
	canonical := CanonicalPhysical(text)
	forms := []any{canonical, canonical}
	if unsigned, err := strconv.ParseUint(canonical, 10, 64); err == nil && unsigned >= 1<<63 {
		forms[1] = strconv.FormatInt(int64(unsigned), 10)
	}
	return forms
}

func (r *Resolver) pointMatch(table, path string, identity *fileIdentity) (bool, error) {
	query := "SELECT path,device,inode FROM " + table + " WHERE path=?"
	args := []any{path}
	if identity != nil {
		query += " OR (device IN (?,?) AND inode IN (?,?))"
		args = append(append(args, physicalForms(identity.device)...), physicalForms(identity.inode)...)
	}
	rows, err := r.all(query, args...)
	if err != nil {
		return false, err
	}
	for _, row := range rows {
		if stored, ok := textOf(row, "path"); ok && stored == path {
			return true, nil
		}
		device, deviceText := textOf(row, "device")
		inode, inodeText := textOf(row, "inode")
		if identity != nil && deviceText && inodeText && identityKey(device, inode) == identityKey(identity.device, identity.inode) {
			return true, nil
		}
	}
	return false, nil
}

func (r *Resolver) pointClaimed(table, path string) (bool, error) {
	real, identity := r.realIdentity(path)
	if claimed, err := r.pointMatch(table, real, identity); err != nil || claimed {
		return claimed, err
	}
	if real == path {
		return false, nil
	}
	return r.pointMatch(table, path, nil)
}

func (r *Resolver) pointByFile(table, fileID string) (bool, error) {
	row, err := r.one("SELECT 1 one FROM "+table+" WHERE file_id=? LIMIT 1", fileID)
	return row != nil, err
}

func (r *Resolver) pointLifecycle(path, device, inode string) (bool, error) {
	args := append(append([]any{path}, physicalForms(device)...), physicalForms(inode)...)
	rows, err := r.all(`SELECT a.state state,f.path path,i.device device,i.inode inode FROM media_file_availability a JOIN files f ON f.id=a.file_id
    LEFT JOIN catalogued_file_identities i ON i.file_id=f.id WHERE a.state<>'available' AND (f.path=? OR (i.device IN (?,?) AND i.inode IN (?,?)))`, args...)
	if err != nil {
		return false, err
	}
	for _, row := range rows {
		if stored, ok := textOf(row, "path"); ok && stored == path {
			return true, nil
		}
		state, _ := textOf(row, "state")
		storedDevice, deviceText := textOf(row, "device")
		storedInode, inodeText := textOf(row, "inode")
		if state != "purged" && deviceText && inodeText && identityKey(storedDevice, storedInode) == identityKey(device, inode) {
			return true, nil
		}
	}
	return false, nil
}

func (r *Resolver) pointMember(fileID, path string) (bool, error) {
	if involved, err := r.pointByFile("episode_part_members", fileID); err != nil || involved {
		return involved, err
	}
	if row, err := r.one("SELECT 1 one FROM episode_part_members LIMIT 1"); err != nil || row == nil {
		return false, err
	}
	return r.pointClaimed("episode_part_members", path)
}
