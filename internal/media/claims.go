package media

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store"
)

type Row map[string]store.Value

func (r Row) text(key string) string {
	value, _ := r[key].Text()
	return value
}

func (r Row) number(key string) float64 {
	return jsNumber(r[key].JS())
}

func jsNumber(value any) float64 {
	return api.Number(value)
}

func strictEqual(a, b store.Value) bool {
	left, right := a.JS(), b.JS()
	if _, blob := left.(jsjson.Uint8Array); blob {
		return false
	}
	if _, blob := right.(jsjson.Uint8Array); blob {
		return false
	}
	return left == right
}

func scanRows(rows *sql.Rows) ([]Row, error) {
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []Row
	for rows.Next() {
		values := make([]store.Value, len(columns))
		targets := make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			return nil, err
		}
		row := make(Row, len(columns))
		for i, column := range columns {
			row[column] = values[i]
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func (r *Resolver) all(query string, args ...any) ([]Row, error) {
	rows, err := r.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	return scanRows(rows)
}

func (r *Resolver) one(query string, args ...any) (Row, error) {
	rows, err := r.all(query, args...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

var segmentDefinition = regexp.MustCompile("[\"`\\[\\]\\s]")

func (r *Resolver) segmentsReady() (bool, error) {
	if !r.batch.segments.known {
		ready, err := r.checkSegments()
		r.batch.segments = readiness{known: true, ready: ready, err: err}
	}
	return r.batch.segments.ready, r.batch.segments.err
}

func (r *Resolver) checkSegments() (bool, error) {
	present, err := r.Table("episode_file_segments")
	if err != nil || !present {
		return false, err
	}
	definition := strings.ToLower(segmentDefinition.ReplaceAllString(r.segmentSQL, ""))
	if !strings.Contains(definition, "check(ordinalin(1,2))") && !strings.Contains(definition, "check(ordinalbetween1and8)") {
		return false, errors.New("Unrecognised reviewed episode range storage. Lantern will not guess its rules.")
	}
	sets, err := r.Table("combined_episode_sets")
	return sets, err
}

func (r *Resolver) setsReady() (bool, error) {
	if _, err := r.segmentsReady(); err != nil {
		return false, err
	}
	return r.Table("combined_episode_sets")
}

func (r *Resolver) claimByFile(fileID string) (bool, error) {
	ready, err := r.setsReady()
	if err != nil || !ready {
		return false, err
	}
	if r.point {
		return r.pointByFile("combined_episode_sets", fileID)
	}
	keys, err := r.claimKeys()
	if err != nil {
		return false, err
	}
	return keys.sets.byFile[fileID], nil
}

func (r *Resolver) realIdentity(path string) (string, *fileIdentity) {
	real, err := r.fs.realpath(path)
	if err != nil {
		return path, nil
	}
	identity, err := r.fs.identity(real)
	if err != nil {
		return real, nil
	}
	return real, &identity
}

func (r *Resolver) claimForPath(path string) (bool, error) {
	ready, err := r.setsReady()
	if err != nil || !ready {
		return false, err
	}
	if r.point {
		return r.pointClaimed("combined_episode_sets", path)
	}
	keys, err := r.claimKeys()
	if err != nil {
		return false, err
	}
	return r.claimed(path, keys.sets.byPath, keys.sets.byIdentity), nil
}

func (r *Resolver) claimed(path string, byPath, byIdentity map[string]bool) bool {
	real, identity := r.realIdentity(path)
	if byPath[real] || (identity != nil && byIdentity[identityKey(identity.device, identity.inode)]) {
		return true
	}
	return real != path && byPath[path]
}

func (r *Resolver) partsMemberInvolved(fileID, path string) (bool, error) {
	present, err := r.Table("episode_part_members")
	if err != nil || !present {
		return false, err
	}
	if r.point {
		return r.pointMember(fileID, path)
	}
	keys, err := r.claimKeys()
	if err != nil {
		return false, err
	}
	if keys.members.byFile[fileID] {
		return true, nil
	}
	if !keys.members.any {
		return false, nil
	}
	return r.claimed(path, keys.members.byPath, keys.members.byIdentity), nil
}

func (r *Resolver) FileClaimed(fileID string) (bool, error) {
	return r.claimByFile(fileID)
}

func (r *Resolver) PathClaimed(path string) (bool, error) {
	return r.claimForPath(path)
}

func (r *Resolver) WholeFileAllowed(fileID, path string) (bool, error) {
	if claim, err := r.claimByFile(fileID); err != nil || claim {
		return false, err
	}
	if claim, err := r.claimForPath(path); err != nil || claim {
		return false, err
	}
	involved, err := r.partsMemberInvolved(fileID, path)
	return !involved, err
}

func (r *Resolver) ReviewedRangeAllowed(set Row, path string, stats syscall.Stat_t) (bool, error) {
	identity := identityFrom(stats)
	if set.text("path") != path || !identity.regular || !sameAttestation(identity, set) {
		return false, nil
	}
	if involved, err := r.partsMemberInvolved(set.text("file_id"), path); err != nil || involved {
		return false, err
	}
	return r.setValid(set)
}

func stringOrNull(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func digestJSON(values ...any) string {
	encoded, _ := jsjson.Marshal(values)
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:])
}

func libraryDigest(prefix string, l Library) string {
	exclusions := make([]any, len(l.Exclusions))
	for i, x := range l.Exclusions {
		exclusions[i] = x
	}
	return digestJSON(prefix, l.ID, l.Kind, l.Legacy, l.Path, stringOrNull(l.Physical), exclusions)
}

func (r *Resolver) libraryFor(libraryID, path string) *Library {
	for _, l := range r.Libraries().Libraries {
		if l.ID != libraryID {
			continue
		}
		if !l.Online || l.Problem != "" || l.Physical == "" || l.Kind == "movies" {
			return nil
		}
		if path != "" {
			if !inside(l.Physical, path) {
				return nil
			}
			for _, x := range l.Exclusions {
				if inside(x, path) {
					return nil
				}
			}
		}
		library := l
		return &library
	}
	return nil
}

func (r *Resolver) attested(path string, row Row) (string, error) {
	if !r.fs.regular(path) {
		return "missing", nil
	}
	if real, err := r.fs.realpath(path); err != nil || real != path {
		return "missing", nil
	}
	if _, err := r.MediaPath(path); err != nil {
		return "missing", nil
	}
	now, err := r.fs.identity(path)
	if err != nil || !now.regular {
		return "missing", nil
	}
	if !sameAttestation(now, row) {
		return "replaced", nil
	}
	return "", nil
}

func sameAttestation(now fileIdentity, row Row) bool {
	return samePhysical(now.device, row.text("device")) && samePhysical(now.inode, row.text("inode")) && now.size == row.text("size") && now.mtime == row.text("mtime")
}

func (r *Resolver) setValid(set Row) (bool, error) {
	reason, err := r.RangeUnavailability(set)
	return err == nil && reason == "", err
}

func CombinedLibraryDigest(library Library) string {
	return libraryDigest("combined-library-v1", library)
}

func (r *Resolver) RangeUnavailability(set Row) (string, error) {
	file, err := r.fileByID(set["file_id"].JS())
	if err != nil || file == nil || file["present"].JS() != any(float64(1)) || !strictEqual(file["path"], set["path"]) {
		return "missing", err
	}
	libraryID := set.text("library_id")
	if strings.HasPrefix(libraryID, "download-origin:") {
		valid, err := r.downloadOriginValid(set)
		if err != nil || !valid {
			return "download", err
		}
	} else {
		library := r.libraryFor(libraryID, set.text("path"))
		if library == nil || CombinedLibraryDigest(*library) != set.text("library_digest") {
			return "library", nil
		}
	}
	return r.attested(set.text("path"), set)
}

type downloadRoot struct {
	path, digest string
}

func (r *Resolver) downloadRoot() *downloadRoot {
	if r.download == nil {
		r.download = &downloadLookup{root: r.resolveDownloadRoot()}
	}
	return r.download.root
}

func (r *Resolver) resolveDownloadRoot() *downloadRoot {
	configured := r.options.DownloadRoot
	if configured == "" {
		return nil
	}
	path, err := r.fs.realpath(configured)
	if err != nil {
		return nil
	}
	info, err := r.fs.stat(path)
	if err != nil || info.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		return nil
	}
	client := r.options.DownloadClientPath
	if client == "" {
		client = configured
	}
	client = strings.TrimSuffix(strings.ReplaceAll(client, "\\", "/"), "/")
	device := fmt.Sprint(uint64(info.Dev))
	inode := fmt.Sprint(info.Ino)
	return &downloadRoot{path: path, digest: hexDigest(digestText(configured, client, path, device, inode))}
}

type downloadLookup struct {
	root *downloadRoot
}

func digestText(configured, client, path, device, inode string) string {
	encoded, _ := jsjson.Marshal([]any{"combined-download-root-v1", configured, client, path, device, inode})
	return string(encoded)
}

func hexDigest(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func (r *Resolver) downloadOriginValid(set Row) (bool, error) {
	present, err := r.Table("combined_download_imports")
	if err != nil || !present {
		return false, err
	}
	origin, err := r.importFor(set["id"].JS())
	if err != nil || origin == nil {
		return false, err
	}
	if "download-origin:"+origin.text("id") != set.text("library_id") || !strictEqual(origin["file_id"], set["file_id"]) ||
		!strictEqual(origin["path"], set["path"]) || !strictEqual(origin["root_digest"], set["library_digest"]) ||
		!strictEqual(origin["device"], set["device"]) || !strictEqual(origin["inode"], set["inode"]) ||
		!strictEqual(origin["size"], set["size"]) || !strictEqual(origin["mtime"], set["mtime"]) {
		return false, nil
	}
	file, err := r.fileByID(set["file_id"].JS())
	if err != nil || file == nil || file.text("source") != "download" || !file["library_id"].IsNull() {
		return false, err
	}
	root := r.downloadRoot()
	if root == nil || root.digest != set.text("library_digest") || !strictlyInside(root.path, set.text("path")) {
		return false, nil
	}
	if !r.fs.regular(set.text("path")) {
		return false, nil
	}
	real, err := r.fs.realpath(set.text("path"))
	return err == nil && real == set.text("path"), nil
}

type Playable struct {
	Kind       string
	FileID     string
	SegmentID  any
	PartsID    string
	VersionKey string
	Duration   float64
	order      float64
	ordinal    float64
}

var errTimeline = errors.New("media: a reviewed range timeline is not an object with video timing")

func frameRate(text string) (float64, float64, error) {
	parsed, err := jsjson.Parse(text)
	if err != nil {
		return 0, 0, err
	}
	object, ok := parsed.(*jsjson.Object)
	if !ok {
		return 0, 0, errTimeline
	}
	video, present := object.Get("video")
	if !present || video == nil {
		return 0, 0, errTimeline
	}
	timing, ok := video.(*jsjson.Object)
	if !ok {
		return math.NaN(), math.NaN(), nil
	}
	return timingField(timing, "fpsNum"), timingField(timing, "fpsDen"), nil
}

func timingField(timing *jsjson.Object, name string) float64 {
	value, present := timing.Get(name)
	if !present {
		return math.NaN()
	}
	return jsNumber(value)
}

func (r *Resolver) segmentPlayables(titleID string) ([]Row, []Playable, error) {
	ready, err := r.segmentsReady()
	if err != nil || !ready {
		return nil, nil, err
	}
	rows, err := r.titleRows(r.batch.ranges, titleID, `SELECT s.*,c.file_id,f.rowid file_rowid FROM episode_file_segments s
       JOIN combined_episode_sets c ON c.id=s.set_id JOIN files f ON f.id=c.file_id
       WHERE s.title_id IN (SELECT value FROM json_each(?)) ORDER BY f.rowid,s.ordinal`)
	if err != nil || len(rows) == 0 {
		return nil, nil, err
	}
	claims, err := r.claimIndex()
	if err != nil {
		return nil, nil, err
	}
	valid := map[string]bool{}
	var kept []Row
	var playables []Playable
	for _, row := range rows {
		setID := row.text("set_id")
		set := claims.byID[setID]
		ok, known := valid[setID]
		if !known {
			if ok, err = r.setValid(set); err != nil {
				return nil, nil, err
			}
			valid[setID] = ok
		}
		fpsNum, fpsDen, err := frameRate(set.text("timeline"))
		if err != nil {
			return nil, nil, err
		}
		if !ok {
			continue
		}
		frames := row.number("end_frame") - row.number("first_frame")
		kept = append(kept, row)
		playables = append(playables, Playable{
			Kind: "segment", FileID: row.text("file_id"), SegmentID: row.text("id"), VersionKey: "segment:" + row.text("id"),
			Duration: (frames * fpsDen) / fpsNum, order: row.number("file_rowid"), ordinal: row.number("ordinal"),
		})
	}
	return kept, playables, nil
}

func PartsLibraryDigest(library Library) string {
	return libraryDigest("episode-parts-library-v1", library)
}

func (r *Resolver) memberValid(set, member Row) (bool, error) {
	file, err := r.fileByID(member["file_id"].JS())
	if err != nil {
		return false, err
	}
	if file == nil || file["present"].JS() != any(float64(1)) || !strictEqual(file["path"], member["path"]) {
		return false, nil
	}
	if file.number("file_rowid") != member.number("file_rowid") || !strictEqual(file["title_id"], set["title_id"]) ||
		!strictEqual(file["episode_id"], set["episode_id"]) || !strictEqual(file["library_id"], member["library_id"]) {
		return false, nil
	}
	library := r.libraryFor(member.text("library_id"), member.text("path"))
	if library == nil || PartsLibraryDigest(*library) != member.text("library_digest") {
		return false, nil
	}
	reason, err := r.attested(member.text("path"), member)
	return err == nil && reason == "", err
}

func (r *Resolver) ReviewedPartAllowed(set, member Row, stats syscall.Stat_t) (bool, error) {
	identity := identityFrom(stats)
	if !identity.regular || !sameAttestation(identity, member) {
		return false, nil
	}
	return r.memberValid(set, member)
}

type partsSource struct {
	set      Row
	members  []Row
	duration float64
	order    float64
}

func (r *Resolver) partsPlayables(titleID string) ([]partsSource, error) {
	present, err := r.Table("episode_part_sets")
	if err != nil || !present {
		return nil, err
	}
	sets, err := r.titleRows(r.batch.parts, titleID, "SELECT * FROM episode_part_sets WHERE title_id IN (SELECT value FROM json_each(?)) ORDER BY at,rowid")
	if err != nil {
		return nil, err
	}
	membersReady, err := r.Table("episode_part_members")
	if err != nil {
		return nil, err
	}
	var out []partsSource
	for _, set := range sets {
		var members []Row
		if membersReady {
			index, err := r.memberIndex()
			if err != nil {
				return nil, err
			}
			if id, ok := textOf(set, "id"); ok {
				members = index.bySet[id]
			}
		}
		if float64(len(members)) != set.number("count") {
			continue
		}
		valid := true
		for i, member := range members {
			if member["ordinal"].JS() != any(float64(i+1)) {
				valid = false
				break
			}
			ok, err := r.memberValid(set, member)
			if err != nil {
				return nil, err
			}
			if !ok {
				valid = false
				break
			}
		}
		if !valid {
			continue
		}
		parsed, err := jsjson.Parse(set.text("timeline"))
		if err != nil {
			return nil, err
		}
		if parsed == nil {
			return nil, errTimeline
		}
		duration := 0.0
		if object, ok := parsed.(*jsjson.Object); ok {
			value, _ := object.Get("duration")
			if d := jsNumber(value); !math.IsNaN(d) {
				duration = d
			}
		}
		order := math.Inf(1)
		for _, m := range members {
			order = math.Min(order, m.number("file_rowid"))
		}
		out = append(out, partsSource{set: set, members: members, duration: duration, order: order})
	}
	return out, nil
}

func (r *Resolver) EpisodePlayables(titleID string, readable []Row) (map[string][]Playable, error) {
	out := map[string][]Playable{}
	push := func(episode string, p Playable) {
		out[episode] = append(out[episode], p)
	}
	for _, f := range readable {
		episode := f.text("episode_id")
		if episode == "" {
			continue
		}
		allowed, err := r.WholeFileAllowed(f.text("id"), f.text("path"))
		if err != nil {
			return nil, err
		}
		if allowed {
			duration := f.number("duration")
			if math.IsNaN(duration) {
				duration = 0
			}
			push(episode, Playable{Kind: "file", FileID: f.text("id"), VersionKey: "file:" + f.text("id"), Duration: duration, order: f.number("rowid")})
		}
	}
	segments, playables, err := r.segmentPlayables(titleID)
	if err != nil {
		return nil, err
	}
	for i, row := range segments {
		push(row.text("episode_id"), playables[i])
	}
	parts, err := r.partsPlayables(titleID)
	if err != nil {
		return nil, err
	}
	for _, p := range parts {
		push(p.set.text("episode_id"), Playable{Kind: "parts", FileID: p.members[0].text("file_id"), PartsID: p.set.text("id"), VersionKey: "parts:" + p.set.text("id"), Duration: p.duration, order: p.order})
	}
	for episode, list := range out {
		sortPlayables(list)
		out[episode] = list
	}
	return out, nil
}

func sortPlayables(list []Playable) {
	for i := 1; i < len(list); i++ {
		for j := i; j > 0 && before(list[j], list[j-1]); j-- {
			list[j], list[j-1] = list[j-1], list[j]
		}
	}
}

func before(a, b Playable) bool {
	difference := a.order - b.order
	if difference == 0 || math.IsNaN(difference) {
		difference = a.ordinal - b.ordinal
	}
	return difference < 0
}
