package routes

import (
	"math"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type libraryRetentionIdentity struct {
	Device string `json:"device"`
	Inode  string `json:"inode"`
}

type libraryRetentionGroup struct {
	id       string
	files    []consolidationRow
	identity *libraryRetentionIdentity
	problem  string
}

type libraryRetentionSnapshot struct {
	GroupID   string   `json:"groupId"`
	FileIDs   []string `json:"fileIds"`
	LibraryID string   `json:"libraryId"`
	Titles    []string `json:"titles"`
	Profiles  int      `json:"profiles"`
	BasisAt   float64  `json:"basisAt"`
	Evidence  string   `json:"evidence"`
}

type libraryRetentionInspection struct {
	group    libraryRetentionGroup
	snapshot libraryRetentionSnapshot
	reasons  []string
}

type libraryRetentionInspectOptions struct {
	claims, decisions bool
	attempt           string
}

func retentionCurrentIdentity(q recordingQueries, file media.Row) (*libraryRetentionIdentity, error) {
	rows, err := retentionOptionalRows(q, "catalogued_file_identities", "SELECT DISTINCT device,inode FROM catalogued_file_identities WHERE file_id=? AND path=?", file["id"].JS(), file["path"].JS())
	if err != nil || len(rows) != 1 {
		return nil, err
	}
	return &libraryRetentionIdentity{api.JSString(rows[0]["device"].JS()), api.JSString(rows[0]["inode"].JS())}, nil
}

func retentionGroup(q recordingQueries, file consolidationRow) (libraryRetentionGroup, error) {
	group := libraryRetentionGroup{id: scanText(file.data, "id"), files: []consolidationRow{file}}
	identity, err := retentionCurrentIdentity(q, file.data)
	if err != nil {
		return group, err
	}
	group.identity = identity
	if identity == nil {
		group.problem = "identity-unverified"
		return group, nil
	}
	candidates, err := consolidationRows(q, `SELECT DISTINCT f.* FROM catalogued_file_identities i JOIN files f ON f.id=i.file_id
		WHERE i.device=? AND i.inode=? ORDER BY f.id LIMIT 32`, identity.Device, identity.Inode)
	if err != nil {
		return group, err
	}
	for _, candidate := range candidates {
		if scanText(candidate.data, "id") == group.id {
			continue
		}
		own, err := retentionCurrentIdentity(q, candidate.data)
		if err != nil {
			return group, err
		}
		if own != nil && *own == *identity {
			group.files = append(group.files, candidate)
		}
	}
	slices.SortFunc(group.files, func(a, b consolidationRow) int {
		return strings.Compare(scanText(a.data, "id"), scanText(b.data, "id"))
	})
	group.id = scanText(group.files[0].data, "id")
	if len(group.files) > 8 || len(candidates) >= 32 {
		group.problem = "group-too-large"
	}
	return group, nil
}

func (group libraryRetentionGroup) physical() *arrFileProof {
	if group.identity == nil {
		return nil
	}
	return &arrFileProof{Device: group.identity.Device, Inode: group.identity.Inode}
}

func libraryRetentionFile(q recordingQueries, id string) (consolidationRow, error) {
	if !quarantineFileID.MatchString(id) {
		return consolidationRow{}, nil
	}
	rows, err := consolidationRows(q, "SELECT * FROM files WHERE id=?", id)
	if err != nil || len(rows) == 0 {
		return consolidationRow{}, err
	}
	return rows[0], nil
}

func (c *libraryCleanup) inspectRetention(s *api.Scope, policy media.Row, file consolidationRow, at int64, options libraryRetentionInspectOptions) (libraryRetentionInspection, error) {
	group, err := retentionGroup(s, file)
	if err != nil {
		return libraryRetentionInspection{}, err
	}
	res := libraryRetentionInspection{group: group, reasons: []string{}}
	add := func(reason string) {
		if reason != "" && !slices.Contains(res.reasons, reason) {
			res.reasons = append(res.reasons, reason)
		}
	}
	add(group.problem)
	libraries, err := libraryRetentionList(policy, "libraries")
	if err != nil {
		return res, err
	}
	var operation any
	if options.attempt != "" {
		row, err := firstRow(s, "SELECT operation_id FROM media_quarantine_previews WHERE id=?", options.attempt)
		if err != nil {
			return res, err
		}
		operation = row["operation_id"].JS()
	}
	library := scanText(file.data, "library_id")
	ids, paths, titleIDs := []any{}, []any{}, []any{}
	present := []string{}
	for _, entry := range group.files {
		f := entry.data
		id := scanText(f, "id")
		ids = append(ids, id)
		present = append(present, id)
		paths = append(paths, f["path"].JS())
		if !slices.Contains(titleIDs, f["title_id"].JS()) {
			titleIDs = append(titleIDs, f["title_id"].JS())
		}
		switch scanText(f, "source") {
		case "library":
		case "download":
			add("download-owned")
		default:
			add("shared-identity")
		}
		if scanText(f, "library_id") != library {
			add("shared-identity")
		}
		if !slices.Contains(libraries, scanText(f, "library_id")) {
			add("not-in-scope")
		}
		state, err := firstRow(s, "SELECT state,operation_id FROM media_file_availability WHERE file_id=?", id)
		if err != nil {
			return res, err
		}
		ours := operation != nil && scanText(state, "state") == "pending" && state["operation_id"].JS() == operation
		if !ours && (f["present"].JS() != float64(1) || state != nil && scanText(state, "state") != "available") {
			add("not-available")
		}
	}
	found, err := cleanupExists(s, "SELECT 1 FROM download_files WHERE file_id IN ("+consolidationMarks(ids)+") LIMIT 1", ids...)
	if err != nil {
		return res, err
	}
	if found {
		add("download-owned")
	}
	members := "SELECT 1 FROM episode_part_members WHERE file_id IN (" + consolidationMarks(ids) + ")"
	memberArgs := slices.Clone(ids)
	if group.identity != nil {
		members += " OR (device=? AND inode=?)"
		memberArgs = append(memberArgs, group.identity.Device, group.identity.Inode)
	}
	found, err = retentionOptionalFound(s, "episode_part_members", members+" LIMIT 1", memberArgs...)
	if err != nil {
		return res, err
	}
	if found {
		add("joined-part")
	}
	items, problem, err := libraryRetentionItems(s, group.files)
	if err != nil {
		return res, err
	}
	add(problem)
	itemIDs, segmentIDs := []any{}, []any{}
	for _, item := range items {
		itemIDs = append(itemIDs, item.ItemID)
		if item.SegmentID != nil {
			segmentIDs = append(segmentIDs, item.SegmentID)
		}
		if !slices.Contains(titleIDs, any(item.TitleID)) {
			titleIDs = append(titleIDs, item.TitleID)
		}
	}
	titles, err := scanRows(s, "SELECT * FROM titles WHERE id IN ("+consolidationMarks(titleIDs)+") ORDER BY id", titleIDs...)
	if err != nil {
		return res, err
	}
	if len(titles) != len(titleIDs) {
		add("not-available")
	}
	titleByID := map[any]media.Row{}
	titleFacts := [][]any{}
	for _, title := range titles {
		titleByID[title["id"].JS()] = title
		titleFacts = append(titleFacts, []any{title["id"].JS(), title["kind"].JS(), title["age_rating"].JS(), title["sample"].JS()})
		if retentionNumber(title, "sample") != 0 {
			add("sample")
		}
	}
	pending, err := retentionPendingWork(s, titleIDs, ids, paths, at)
	if err != nil {
		return res, err
	}
	if pending {
		add("pending-work")
	}
	reconcile, err := c.quarantineReconcileReasons(s, library, "")
	if err != nil {
		return res, err
	}
	if len(reconcile) > 0 {
		add("reconcile-required")
	}
	for _, id := range present {
		kept, err := filePermanentlyKept(s, id, group.physical())
		if err != nil {
			add("protection-unknown")
			break
		}
		if kept {
			add("kept")
			break
		}
	}
	if options.claims {
		for _, id := range present {
			resource := api.ClaimResource{Scope: "file", ID: id, LibraryID: library}
			if group.identity != nil {
				resource.Device, resource.Inode = group.identity.Device, group.identity.Inode
			}
			active, err := s.ClaimConflict("lifecycle", resource)
			if err != nil {
				return res, err
			}
			if active {
				add("in-use")
				break
			}
		}
	}
	recent, unreadable, err := retentionActivity(s, titleIDs, ids, segmentIDs, at)
	if err != nil {
		return res, err
	}
	if recent {
		add("recent-activity")
	}
	if unreadable {
		add("activity-unreadable")
	}
	marks := consolidationMarks(titleIDs)
	found, err = cleanupExists(s, "SELECT 1 FROM watchlist WHERE title_id IN ("+marks+") UNION ALL SELECT 1 FROM favorites WHERE title_id IN ("+marks+") LIMIT 1", append(slices.Clone(titleIDs), titleIDs...)...)
	if err != nil {
		return res, err
	}
	if found {
		add("wanted")
	}
	scope, err := readLibraryRetentionScope(s)
	if err != nil {
		return res, err
	}
	if scope.overflow {
		add("scope-overflow")
	}
	days := retentionDays(policy)
	if math.IsNaN(days) || math.IsInf(days, 0) {
		return res, api.Fail(503, "Library retention settings are unreadable. Nothing was changed.")
	}
	cutoff := float64(at) - days*libraryRetentionDay
	relevant := map[string]bool{}
	completions := [][]any{}
	basisAt := float64(-1)
	for _, item := range items {
		title, viewers := titleByID[item.TitleID], 0
		for _, p := range scope.participants {
			if title == nil || p.age != nil && (title["age_rating"].JS() == nil || api.Number(title["age_rating"].JS()) > api.Number(p.age)) {
				continue
			}
			viewers++
			relevant[p.id] = true
			time, reason, evidence, err := libraryRetentionCompletion(s, p.id, item, present, at)
			if err != nil {
				return res, err
			}
			completions = append(completions, evidence)
			switch {
			case reason != "":
				add(reason)
			case time >= cutoff:
				add("too-recent")
			default:
				basisAt = max(basisAt, time)
			}
		}
		if viewers == 0 {
			add("no-participants")
		}
	}
	if len(items) == 0 {
		add("not-completed")
	}
	if options.decisions {
		decided, err := cleanupExists(s, "SELECT 1 FROM library_retention_decisions WHERE policy_revision=? AND file_id IN ("+consolidationMarks(ids)+") LIMIT 1", append([]any{policyRevision(policy)}, ids...)...)
		if err != nil {
			return res, err
		}
		if decided {
			add("decided")
		}
	}
	evidence, err := retentionEvidence(s, group, ids, titleIDs, titleFacts, items, itemIDs, scope, completions)
	if err != nil {
		return res, err
	}
	names := []string{}
	for _, id := range titleIDs {
		title := titleByID[id]
		name := "Unavailable title"
		if title["name"].JS() != nil {
			name = api.JSString(title["name"].JS())
		}
		names = append(names, name)
	}
	res.snapshot = libraryRetentionSnapshot{group.id, present, library, names, len(relevant), basisAt, evidence}
	return res, nil
}

func retentionPendingWork(q recordingQueries, titles, ids, paths []any, at int64) (bool, error) {
	t, f, p := consolidationMarks(titles), consolidationMarks(ids), consolidationMarks(paths)
	for _, check := range []struct {
		table, sql string
		args       []any
	}{
		{"", "SELECT 1 FROM download_jobs WHERE title_id IN (" + t + ") AND state NOT IN ('failed','imported') LIMIT 1", titles},
		{"acquisition_upgrade_policies", "SELECT 1 FROM acquisition_upgrade_policies WHERE title_id IN (" + t + ") AND state='active' LIMIT 1", titles},
		{"acquisition_upgrade_attempts", "SELECT 1 FROM acquisition_upgrade_attempts WHERE title_id IN (" + t + ") AND state IN ('searching','dispatching','tracking') LIMIT 1", titles},
		{"file_binding_previews", "SELECT 1 FROM file_binding_previews WHERE file_id IN (" + f + ") AND confirmed_at IS NULL AND expires_at>? LIMIT 1", append(slices.Clone(ids), at)},
		{"combined_episode_staging", "SELECT 1 FROM combined_episode_staging WHERE path IN (" + p + ") AND confirmed_at IS NULL AND expires_at>? LIMIT 1", append(slices.Clone(paths), at)},
		{"episode_part_reviews", "SELECT 1 FROM episode_part_reviews WHERE title_id IN (" + t + ") AND confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at>? LIMIT 1", append(slices.Clone(titles), at)},
	} {
		found, err := retentionOptionalFound(q, check.table, check.sql, check.args...)
		if err != nil || found {
			return found, err
		}
	}
	return false, nil
}

func retentionActivity(q recordingQueries, titles, ids, segments []any, at int64) (recent, unreadable bool, err error) {
	for _, check := range []struct {
		table, field string
		args         []any
	}{
		{"progress", "title_id", titles}, {"viewing_sessions", "title_id", titles}, {"media_version_progress", "file_id", ids}, {"episode_segment_progress", "segment_id", segments},
	} {
		rows, err := retentionOptionalRows(q, check.table, "SELECT updated_at FROM "+check.table+" WHERE "+check.field+" IN ("+consolidationMarks(check.args)+")", check.args...)
		if err != nil {
			return false, false, err
		}
		for _, row := range rows {
			n, ok := libraryRetentionTime(row["updated_at"].JS())
			if !ok || n > float64(at) {
				unreadable = true
			} else if n >= float64(at-libraryRetentionDay) {
				recent = true
			}
		}
	}
	return recent, unreadable, nil
}

func retentionEvidence(q recordingQueries, group libraryRetentionGroup, ids, titleIDs []any, titles [][]any, items []libraryRetentionItem, itemIDs []any, scope libraryRetentionScope, completions [][]any) (string, error) {
	files := []*jsjson.Object{}
	for _, entry := range group.files {
		obj := jsjson.NewObject()
		for _, key := range entry.object.Keys() {
			if key != "present" {
				obj.Set(key, cleanupField(entry.object, key))
			}
		}
		files = append(files, obj)
	}
	proof := jsjson.NewObject()
	proof.Set("files", files)
	proof.Set("identity", group.identity)
	for _, field := range []struct {
		name, query string
		args        []any
	}{
		{"subtitles", "SELECT * FROM subtitles WHERE file_id IN (" + consolidationMarks(ids) + ") ORDER BY file_id,id", ids},
		{"episodes", "SELECT id,title_id FROM episodes WHERE id IN (" + consolidationMarks(itemIDs) + ") ORDER BY id", itemIDs},
		{"interests", `SELECT i.id,i.profile_id,i.title_id,i.withdrawn,d.state,d.seasons FROM interests i
			LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.title_id IN (` + consolidationMarks(titleIDs) + ") ORDER BY i.id", titleIDs},
		{"keeps", "SELECT scope,scope_id,kept,revision FROM media_keep_current WHERE scope_id IN (" + consolidationMarks(append(append(slices.Clone(ids), titleIDs...), itemIDs...)) + ") ORDER BY scope,scope_id", append(append(slices.Clone(ids), titleIDs...), itemIDs...)},
	} {
		rows, err := consolidationRows(q, field.query, field.args...)
		if err != nil {
			return "", err
		}
		proof.Set(field.name, consolidationObjects(rows))
		switch field.name {
		case "subtitles":
			proof.Set("items", items)
			proof.Set("titles", titles)
		case "episodes":
			fingerprint, err := scope.fingerprint()
			if err != nil {
				return "", err
			}
			proof.Set("participants", fingerprint)
			proof.Set("completions", completions)
		}
	}
	return cleanupDigest(proof)
}

func retentionPhysicalReasons(q recordingQueries, group libraryRetentionGroup) []string {
	if group.identity == nil {
		return []string{"identity-unverified"}
	}
	reasons := []string{}
	add := func(value string) {
		if !slices.Contains(reasons, value) {
			reasons = append(reasons, value)
		}
	}
	for _, entry := range group.files {
		var stat syscall.Stat_t
		err := syscall.Lstat(scanText(entry.data, "path"), &stat)
		if err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG ||
			strconv.FormatUint(uint64(stat.Dev), 10) != group.identity.Device || strconv.FormatUint(stat.Ino, 10) != group.identity.Inode {
			add("identity-unverified")
		} else if stat.Nlink != uint64(len(group.files)) {
			add("unknown-links")
		}
		protected, err := fileProtection(q, scanText(entry.data, "id"), group.physical(), nil)
		switch {
		case err != nil:
			add("protection-unknown")
		case protected == fileKept:
			add("kept")
		case protected != fileUnprotected:
			add("protection-unknown")
		}
	}
	return reasons
}

func (c *libraryCleanup) activeRetention(q recordingQueries, revision int64) (media.Row, error) {
	policy, err := libraryRetentionRow(q)
	if err != nil {
		return nil, err
	}
	if policyState(policy) != "active" || policyRevision(policy) != revision {
		return nil, api.Fail(409, "Library retention changed or is off. Review the current state again. Nothing was changed.")
	}
	reason, err := c.retentionDependency(q, policy)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		return nil, api.Fail(409, "Library retention is paused because its administrator, profiles, libraries or library recovery actions changed. Nothing was changed.")
	}
	libraries, err := libraryRetentionList(policy, "libraries")
	if err != nil {
		return nil, err
	}
	reasons, err := c.retentionPrerequisites(q, libraries, nil)
	if err != nil {
		return nil, err
	}
	if len(reasons) > 0 {
		return nil, api.Fail(409, "Library retention prerequisites are not met now. Nothing was changed.")
	}
	return policy, nil
}

func retentionOptionalTable(q recordingQueries, table string) (bool, error) {
	if table == "" {
		return true, nil
	}
	return cleanupHas(q, table)
}

func retentionOptionalFound(q recordingQueries, table, query string, args ...any) (bool, error) {
	exists, err := retentionOptionalTable(q, table)
	if err != nil || !exists {
		return false, err
	}
	return cleanupExists(q, query, args...)
}

func retentionOptionalRows(q recordingQueries, table, query string, args ...any) ([]media.Row, error) {
	exists, err := retentionOptionalTable(q, table)
	if err != nil || !exists {
		return nil, err
	}
	return scanRows(q, query, args...)
}

func retentionOptionalRow(q recordingQueries, table, query string, args ...any) (media.Row, error) {
	exists, err := retentionOptionalTable(q, table)
	if err != nil || !exists {
		return nil, err
	}
	return firstRow(q, query, args...)
}

func retentionOptionalObjects(q recordingQueries, table, query string, args ...any) ([]consolidationRow, error) {
	exists, err := retentionOptionalTable(q, table)
	if err != nil || !exists {
		return nil, err
	}
	return consolidationRows(q, query, args...)
}
