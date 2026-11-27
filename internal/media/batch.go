package media

import (
	"strings"

	"lantern/internal/jsjson"
)

type readiness struct {
	known bool
	ready bool
	err   error
}

type claimIndex struct {
	sets []Row
	byID map[string]Row
}

type memberIndex struct {
	bySet map[string][]Row
}

type keyIndex struct {
	byFile     map[string]bool
	byPath     map[string]bool
	byIdentity map[string]bool
	any        bool
}

func newKeyIndex() *keyIndex {
	return &keyIndex{byFile: map[string]bool{}, byPath: map[string]bool{}, byIdentity: map[string]bool{}}
}

type claimKeys struct {
	sets    *keyIndex
	members *keyIndex
}

type lifecycleRow struct {
	path     string
	hasPath  bool
	purged   bool
	device   string
	inode    string
	identity bool
}

type titleRows struct {
	next int
	done map[string]bool
	rows map[string][]Row
}

func newTitleRows() *titleRows {
	return &titleRows{done: map[string]bool{}, rows: map[string][]Row{}}
}

type batch struct {
	titles         []string
	prepared       map[string]bool
	segments       readiness
	claims         *claimIndex
	members        *memberIndex
	keys           *claimKeys
	lifecycle      []lifecycleRow
	lifeLoaded     bool
	lifePaths      map[string]bool
	lifeIdentities map[string]bool
	ranges         *titleRows
	parts          *titleRows
	files          map[string]Row
	imports        map[string]Row
}

func newBatch() *batch {
	return &batch{prepared: map[string]bool{}, ranges: newTitleRows(), parts: newTitleRows(), lifePaths: map[string]bool{}, lifeIdentities: map[string]bool{}}
}

func (r *Resolver) Prepare(titleIDs []string) {
	for _, id := range titleIDs {
		if !r.batch.prepared[id] {
			r.batch.prepared[id] = true
			r.batch.titles = append(r.batch.titles, id)
		}
	}
}

func identityKey(device, inode string) string {
	return CanonicalPhysical(device) + "\x00" + CanonicalPhysical(inode)
}

func textOf(row Row, key string) (string, bool) {
	return row[key].Text()
}

func (r *Resolver) pending(rows *titleRows, titleID string) []string {
	if rows.done[titleID] {
		return nil
	}
	r.Prepare([]string{titleID})
	ids := r.batch.titles[rows.next:]
	for _, id := range ids {
		rows.done[id] = true
	}
	rows.next = len(r.batch.titles)
	return ids
}

func encodeIDs(ids []string) (string, error) {
	encoded, err := jsjson.Marshal(ids)
	return string(encoded), err
}

func (r *Resolver) titleRows(rows *titleRows, titleID, query string) ([]Row, error) {
	if ids := r.pending(rows, titleID); len(ids) > 0 {
		encoded, err := encodeIDs(ids)
		if err != nil {
			return nil, err
		}
		found, err := r.all(query, encoded)
		if err != nil {
			return nil, err
		}
		for _, row := range found {
			id, _ := textOf(row, "title_id")
			rows.rows[id] = append(rows.rows[id], row)
		}
	}
	return rows.rows[titleID], nil
}

func (r *Resolver) claimIndex() (*claimIndex, error) {
	if r.batch.claims != nil {
		return r.batch.claims, nil
	}
	sets, err := r.all("SELECT * FROM combined_episode_sets")
	if err != nil {
		return nil, err
	}
	index := &claimIndex{sets: sets, byID: map[string]Row{}}
	for _, set := range sets {
		if id, ok := textOf(set, "id"); ok {
			if _, seen := index.byID[id]; !seen {
				index.byID[id] = set
			}
		}
	}
	r.batch.claims = index
	return index, nil
}

func (k *keyIndex) add(row Row) {
	k.any = true
	if file, ok := textOf(row, "file_id"); ok {
		k.byFile[file] = true
	}
	if path, ok := textOf(row, "path"); ok {
		k.byPath[path] = true
	}
	device, deviceText := textOf(row, "device")
	inode, inodeText := textOf(row, "inode")
	if deviceText && inodeText {
		k.byIdentity[identityKey(device, inode)] = true
	}
}

func (r *Resolver) claimKeys() (*claimKeys, error) {
	if r.batch.keys != nil {
		return r.batch.keys, nil
	}
	sets, err := r.setsReady()
	if err != nil {
		return nil, err
	}
	members, err := r.Table("episode_part_members")
	if err != nil {
		return nil, err
	}
	var parts []string
	if sets {
		parts = append(parts, "SELECT 'set' source,file_id,path,device,inode FROM combined_episode_sets")
	}
	if members {
		parts = append(parts, "SELECT 'member' source,file_id,path,device,inode FROM episode_part_members")
	}
	keys := &claimKeys{sets: newKeyIndex(), members: newKeyIndex()}
	if len(parts) > 0 {
		rows, err := r.all(strings.Join(parts, " UNION ALL "))
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			if row.text("source") == "set" {
				keys.sets.add(row)
			} else {
				keys.members.add(row)
			}
		}
	}
	r.batch.keys = keys
	return keys, nil
}

func (r *Resolver) memberIndex() (*memberIndex, error) {
	if r.batch.members != nil {
		return r.batch.members, nil
	}
	members, err := r.all("SELECT * FROM episode_part_members ORDER BY ordinal")
	if err != nil {
		return nil, err
	}
	index := &memberIndex{bySet: map[string][]Row{}}
	for _, member := range members {
		set, _ := textOf(member, "set_id")
		index.bySet[set] = append(index.bySet[set], member)
	}
	r.batch.members = index
	return index, nil
}

func (r *Resolver) fileByID(id any) (Row, error) {
	if r.batch.files == nil {
		var ids []string
		if ready, err := r.setsReady(); err != nil {
			return nil, err
		} else if ready {
			claims, err := r.claimIndex()
			if err != nil {
				return nil, err
			}
			for _, set := range claims.sets {
				if file, ok := textOf(set, "file_id"); ok {
					ids = append(ids, file)
				}
			}
		}
		if present, err := r.Table("episode_part_members"); err != nil {
			return nil, err
		} else if present {
			members, err := r.memberIndex()
			if err != nil {
				return nil, err
			}
			for _, list := range members.bySet {
				for _, member := range list {
					if file, ok := textOf(member, "file_id"); ok {
						ids = append(ids, file)
					}
				}
			}
		}
		encoded, err := encodeIDs(ids)
		if err != nil {
			return nil, err
		}
		rows, err := r.all("SELECT rowid AS file_rowid,id,present,path,title_id,episode_id,library_id,source FROM files WHERE id IN (SELECT value FROM json_each(?))", encoded)
		if err != nil {
			return nil, err
		}
		r.batch.files = map[string]Row{}
		for _, row := range rows {
			if key, ok := textOf(row, "id"); ok {
				r.batch.files[key] = row
			}
		}
	}
	key, ok := id.(string)
	if !ok {
		return r.one("SELECT rowid AS file_rowid,id,present,path,title_id,episode_id,library_id,source FROM files WHERE id=?", id)
	}
	if row, found := r.batch.files[key]; found {
		return row, nil
	}
	return r.one("SELECT rowid AS file_rowid,id,present,path,title_id,episode_id,library_id,source FROM files WHERE id=?", key)
}

func (r *Resolver) importFor(setID any) (Row, error) {
	if r.batch.imports == nil {
		rows, err := r.all("SELECT * FROM combined_download_imports")
		if err != nil {
			return nil, err
		}
		r.batch.imports = map[string]Row{}
		for _, row := range rows {
			if key, ok := textOf(row, "set_id"); ok {
				if _, seen := r.batch.imports[key]; !seen {
					r.batch.imports[key] = row
				}
			}
		}
	}
	key, ok := setID.(string)
	if !ok {
		return r.one("SELECT * FROM combined_download_imports WHERE set_id=?", setID)
	}
	return r.batch.imports[key], nil
}

func (r *Resolver) lifecycleRows() ([]lifecycleRow, error) {
	if r.batch.lifeLoaded {
		return r.batch.lifecycle, nil
	}
	rows, err := r.all(`SELECT a.state state,f.path path,i.device device,i.inode inode FROM media_file_availability a JOIN files f ON f.id=a.file_id
    LEFT JOIN catalogued_file_identities i ON i.file_id=f.id WHERE a.state<>'available'`)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		entry := lifecycleRow{}
		entry.path, entry.hasPath = textOf(row, "path")
		state, isText := textOf(row, "state")
		entry.purged = isText && state == "purged"
		device, deviceText := textOf(row, "device")
		inode, inodeText := textOf(row, "inode")
		entry.device, entry.inode, entry.identity = device, inode, deviceText && inodeText
		r.batch.lifecycle = append(r.batch.lifecycle, entry)
		if entry.hasPath {
			r.batch.lifePaths[entry.path] = true
		}
		if !entry.purged && entry.identity {
			r.batch.lifeIdentities[identityKey(entry.device, entry.inode)] = true
		}
	}
	r.batch.lifeLoaded = true
	return r.batch.lifecycle, nil
}

func (r *Resolver) PartMemberFiles(setID string) ([]any, error) {
	present, err := r.Table("episode_part_members")
	if err != nil || !present {
		return nil, err
	}
	index, err := r.memberIndex()
	if err != nil {
		return nil, err
	}
	var files []any
	for _, member := range index.bySet[setID] {
		files = append(files, member["file_id"].JS())
	}
	return files, nil
}
