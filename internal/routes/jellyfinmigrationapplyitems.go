package routes

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

func migrationObject(pairs ...any) *jsjson.Object {
	out := jsjson.NewObject()
	for i := 0; i < len(pairs); i += 2 {
		out.Set(pairs[i].(string), pairs[i+1])
	}
	return out
}

type migrationAfter struct {
	After int64 `json:"after"`
}
type migrationAfterName struct {
	After string `json:"after"`
}
type migrationCopied struct {
	Copied int `json:"copied"`
}

type migrationApplyItemsResult struct {
	Applied int `json:"applied"`
	Changed int `json:"changed"`
	Skipped int `json:"skipped"`
}

type migrationItemPrep struct {
	row       media.Row
	item      *migrationSourceItem
	verdict   string
	reason    *string
	identity  *migrationFileIdentity
	subtitles []migrationSubtitleEntry
}
type migrationSubtitleEntry struct {
	index int64
	plan  migrationSubtitlePlan
	data  []byte
}

type migrationImageJob struct {
	key, item, slot, tag string
}

func (h *jellyfinMigration) applyStep(r *api.Request, config jellyfinMetadataConfig, run media.Row) (migrationPrepared, error) {
	options, err := migrationStoredOptions(run)
	if err != nil {
		return migrationPrepared{}, err
	}
	raw, err := jsjson.Parse(scanText(run, "cursor"))
	if err != nil {
		return migrationPrepared{}, err
	}
	after := migrationCursorInt(raw, "after")
	switch scanText(run, "phase") {
	case "accounts":
		return h.applyAccounts(r, config, run)
	case "titles", "episodes":
		return h.applyItems(r, config, run, options, after)
	case "faces":
		return h.applyFaces(r, config, run, options, migrationObjectText(raw, "after"))
	case "viewing":
		return h.applyViewing(r, run, options, after)
	case "taste":
		return h.applyTasteBatch(r, run, after)
	default:
		return migrationPrepared{}, api.Fail(409, migrationNotRunning)
	}
}

func migrationSimpleStep(phase string, cursor any, done bool, result any) migrationPrepared {
	return migrationPrepared{phase: phase, cursor: cursor, done: done, write: func(*api.Writing) (any, error) { return result, nil }}
}

func (h *jellyfinMigration) applyItems(r *api.Request, config jellyfinMetadataConfig, run media.Row, options jellyfinMigrationOptions, after int64) (migrationPrepared, error) {
	var prep migrationPrepared
	id, server, phase := scanText(run, "id"), scanText(run, "server_id"), scanText(run, "phase")
	episodes := phase == "episodes"
	filter := "kind IN ('movie','series')"
	if episodes {
		filter = "kind='episode'"
	}
	var rows []media.Row
	err := h.read(r, func(s *api.Scope) error {
		var err error
		rows, err = scanRows(s, `SELECT rowid,* FROM jellyfin_migration_items WHERE migration_id=? AND `+filter+
			" AND match IN ('exact','grouped') AND outcome='pending' AND rowid>? ORDER BY rowid LIMIT 25", id, after)
		return err
	})
	if err != nil {
		return prep, err
	}
	if len(rows) == 0 {
		if episodes {
			return migrationSimpleStep("viewing", migrationAfter{}, false, migrationAppliedCount{}), nil
		}
		return migrationSimpleStep("faces", migrationAfterName{}, false, migrationAppliedCount{}), nil
	}
	if err := h.pin(r, config, run); err != nil {
		return prep, err
	}
	country := migrationClassCountry(h.country)
	if !episodes && options.Classification {
		if err := migrationCheckCountry(run, country); err != nil {
			return prep, err
		}
	}
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, scanText(row, "item_id"))
	}
	live, err := config.migrationItemsByID(r.Context(), server, ids)
	if err != nil {
		return prep, err
	}
	prepared := make([]migrationItemPrep, 0, len(rows))
	jobs := []migrationImageJob{}
	err = h.read(r, func(s *api.Scope) error {
		for _, row := range rows {
			item := live[scanText(row, "item_id")]
			work, err := h.prepareMigrationItem(s, config, server, row, item, options)
			if err != nil {
				return err
			}
			prepared = append(prepared, work)
			if work.verdict != "ok" || scanText(row, "match") != "exact" || !options.Artwork {
				continue
			}
			if episodes {
				if item.Poster == nil {
					continue
				}
				previous, err := migrationFirstRow(s, "SELECT tag FROM jellyfin_migration_episode_art WHERE episode_id=?", scanText(row, "episode_id"))
				if err != nil {
					return err
				}
				if scanText(previous, "tag") != *item.Poster {
					jobs = append(jobs, migrationImageJob{item.ID, item.ID, "poster", *item.Poster})
				}
			} else {
				title, err := migrationFirstRow(s, "SELECT * FROM titles WHERE id=?", scanText(row, "title_id"))
				if err != nil {
					return err
				}
				if title == nil {
					continue
				}
				plan, err := planMigrationTitle(s, server, country, item, title, options, false)
				if err != nil {
					return err
				}
				for _, slot := range plan.art.Keys() {
					jobs = append(jobs, migrationImageJob{item.ID + ":" + slot, item.ID, slot, migrationObjectText(plan.art, slot)})
				}
			}
		}
		return nil
	})
	if err != nil {
		return prep, err
	}
	for i := range prepared {
		work := &prepared[i]
		if work.item == nil || work.item.MediaSourceID == nil {
			continue
		}
		for j := range work.subtitles {
			sub := &work.subtitles[j]
			if sub.plan.state != "copy" {
				continue
			}
			sub.data, err = config.migrationSubtitle(r.Context(), work.item.ID, *work.item.MediaSourceID, sub.index, sub.plan.format)
			if err != nil {
				return prep, err
			}
		}
	}
	images, err := fetchMigrationImages(r.Context(), config, jobs)
	if err != nil {
		return prep, err
	}
	last := int64(scanInt(rows[len(rows)-1], "rowid"))
	return migrationPrepared{phase: phase, cursor: migrationAfter{last}, write: func(w *api.Writing) (any, error) {
		if !episodes && options.Classification {
			current, err := migrationStoredRow(w, id)
			if err != nil {
				return nil, err
			}
			if err := migrationCheckCountry(current, country); err != nil {
				return nil, err
			}
		}
		counts := migrationApplyItemsResult{}
		for _, work := range prepared {
			itemID := scanText(work.row, "item_id")
			settle := func(outcome string, reason any) error {
				_, err := w.Exec("UPDATE jellyfin_migration_items SET outcome=?,outcome_reason=? WHERE migration_id=? AND item_id=?", outcome, reason, id, itemID)
				return err
			}
			if work.verdict != "ok" {
				if work.verdict == "source-changed" {
					counts.Changed++
				} else {
					counts.Skipped++
				}
				if err := settle(work.verdict, work.reason); err != nil {
					return nil, err
				}
				continue
			}
			if work.identity != nil {
				current, err := h.migrationIdentity(&w.Scope, work.row, work.identity.Path)
				if err != nil {
					return nil, err
				}
				if current != work.identity.metadataSourceFileIdentity {
					counts.Skipped++
					if err := settle("skipped", "This Lantern file changed during the migration."); err != nil {
						return nil, err
					}
					continue
				}
			}
			grouped := scanText(work.row, "match") == "grouped"
			var applied bool
			var reason *string
			var err error
			if episodes {
				applied, reason, err = h.applyEpisode(w, run, work, options, grouped, images[itemID])
			} else {
				applied, reason, err = h.applyTitle(w, run, work, options, grouped, images, country)
			}
			if err != nil {
				return nil, err
			}
			if !applied {
				counts.Skipped++
				if err := settle("skipped", reason); err != nil {
					return nil, err
				}
				continue
			}
			if file := scanText(work.row, "file_id"); file != "" {
				if item := work.item; item.MediaSourceID != nil {
					if err := bindMigrationExternalIdentity(w, h.media, "jellyfin", server, "media-source", *item.MediaSourceID, file); err != nil {
						return nil, err
					}
				}
				if err := h.applySubtitles(w, run, work, file); err != nil {
					return nil, err
				}
			}
			if err := settle("applied", reason); err != nil {
				return nil, err
			}
			counts.Applied++
		}
		return counts, nil
	}}, nil
}

func (h *jellyfinMigration) migrationIdentity(s *api.Scope, row media.Row, path string) (metadataSourceFileIdentity, error) {
	service := MetadataService{media: h.media}
	current, _, _, err := service.metadataFileIdentity(s, path, scanText(row, "library_id"))
	return current, err
}

func (h *jellyfinMigration) prepareMigrationItem(s *api.Scope, config jellyfinMetadataConfig, server string, row media.Row, item *migrationSourceItem, options jellyfinMigrationOptions) (migrationItemPrep, error) {
	work := migrationItemPrep{row: row, item: item, verdict: "ok"}
	if item == nil {
		work.verdict, work.reason = "source-changed", migrationPtr("Jellyfin no longer has this item.")
		return work, nil
	}
	digest, err := metadataDigest(item)
	if err != nil {
		return work, err
	}
	if digest != scanText(row, "fingerprint") {
		work.verdict, work.reason = "source-changed", migrationPtr("This item changed in Jellyfin after the review. Start a new migration to include it.")
		return work, nil
	}
	file, encoded := scanText(row, "file_id"), scanText(row, "identity")
	if file == "" || encoded == "" {
		return work, nil
	}
	var reviewed migrationFileIdentity
	if err := json.Unmarshal([]byte(encoded), &reviewed); err != nil {
		return work, err
	}
	current, err := h.migrationIdentity(s, row, reviewed.Path)
	if err != nil {
		return work, err
	}
	if reviewed.Path == "" || current != reviewed.metadataSourceFileIdentity {
		work.verdict, work.reason = "skipped", migrationPtr("This Lantern file changed after the review. Scan the library and migrate again.")
		return work, nil
	}
	work.identity = &reviewed
	if options.Subtitles && scanText(row, "match") == "exact" {
		mapping, ok := migrationSourceMapping(config, scanText(row, "library_id"))
		if !ok {
			return work, api.Fail(409, migrationStale)
		}
		for _, stream := range item.Subtitles {
			plan, err := planMigrationSubtitle(s, mapping, file, stream, server, item.ID)
			if err != nil {
				return work, err
			}
			work.subtitles = append(work.subtitles, migrationSubtitleEntry{index: stream.Index, plan: plan})
		}
	}
	return work, nil
}

func fetchMigrationImages(ctx context.Context, config jellyfinMetadataConfig, jobs []migrationImageJob) (map[string]*metadataImageFile, error) {
	out := map[string]*metadataImageFile{}
	for i := 0; i < len(jobs); i += 4 {
		batch := jobs[i:min(i+4, len(jobs))]
		images := make([]*metadataImageFile, len(batch))
		failed := make([]error, len(batch))
		var group sync.WaitGroup
		for index, job := range batch {
			group.Go(func() { _, images[index], failed[index] = config.image(ctx, job.item, job.slot, job.tag) })
		}
		group.Wait()
		for j, job := range batch {
			if failed[j] != nil {
				return nil, failed[j]
			}
			if images[j] != nil {
				out[job.key] = images[j]
			}
		}
	}
	return out, nil
}

func (h *jellyfinMigration) applyFaces(r *api.Request, config jellyfinMetadataConfig, run media.Row, options jellyfinMigrationOptions, after string) (migrationPrepared, error) {
	id, server := scanText(run, "id"), scanText(run, "server_id")
	var rows []media.Row
	jobs := []migrationImageJob{}
	if options.People && options.Artwork {
		if err := h.read(r, func(s *api.Scope) error {
			var err error
			rows, err = scanRows(s, `SELECT person,MAX(tag) tag FROM (
				SELECT json_extract(c.value,'$.person') person,json_extract(c.value,'$.photo') tag
				FROM jellyfin_migration_title_facts f,json_each(f.facts,'$.cast') c WHERE f.server_id=?)
				WHERE person IS NOT NULL AND tag IS NOT NULL AND person>? GROUP BY person ORDER BY person LIMIT 40`, server, after)
			if err != nil {
				return err
			}
			for _, row := range rows {
				person, tag := scanText(row, "person"), scanText(row, "tag")
				known, err := migrationFirstRow(s, "SELECT tag FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=?", server, person)
				if err != nil {
					return err
				}
				if scanText(known, "tag") != tag {
					jobs = append(jobs, migrationImageJob{person, person, "poster", tag})
				}
			}
			return nil
		}); err != nil {
			return migrationPrepared{}, err
		}
	}
	if len(rows) == 0 {
		return migrationSimpleStep("episodes", migrationAfter{}, false, migrationCopied{}), nil
	}
	if len(jobs) > 0 {
		if err := h.pin(r, config, run); err != nil {
			return migrationPrepared{}, err
		}
	}
	images, err := fetchMigrationImages(r.Context(), config, jobs)
	if err != nil {
		return migrationPrepared{}, err
	}
	cursor := migrationAfterName{scanText(rows[len(rows)-1], "person")}
	return migrationPrepared{phase: "faces", cursor: cursor, write: func(w *api.Writing) (any, error) {
		copied := migrationCopied{}
		for _, job := range jobs {
			image := images[job.item]
			if image == nil {
				continue
			}
			known, err := migrationFirstRow(w, "SELECT tag FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=?", server, job.item)
			if err != nil {
				return nil, err
			}
			if scanText(known, "tag") == job.tag {
				continue
			}
			var used int64
			if err := w.QueryRow("SELECT COALESCE(SUM(size),0) FROM jellyfin_migration_person_art WHERE NOT (server_id=? AND person_id=?)", server, job.item).Scan(&used); err != nil {
				return nil, err
			}
			if used+int64(len(image.data)) > 256*1048576 {
				break
			}
			_, err = w.Exec(`INSERT INTO jellyfin_migration_person_art (server_id,person_id,tag,sha256,mime,width,height,size,bytes,migration_id,at)
				VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(server_id,person_id) DO UPDATE SET tag=excluded.tag,sha256=excluded.sha256,mime=excluded.mime,
				width=excluded.width,height=excluded.height,size=excluded.size,bytes=excluded.bytes,migration_id=excluded.migration_id,at=excluded.at`,
				server, job.item, job.tag, image.sha, image.mime, image.width, image.height, len(image.data), image.data, id, w.Now())
			if err != nil {
				return nil, err
			}
			copied.Copied++
		}
		return copied, nil
	}}, nil
}

func (c jellyfinMetadataConfig) migrationSubtitle(ctx context.Context, item, source string, index int64, format string) ([]byte, error) {
	if !metadataReviewID.MatchString(item) || !metadataReviewID.MatchString(source) || index > metadataSafeInt || index < -metadataSafeInt {
		return nil, nil
	}
	accept := "application/x-subrip, text/plain"
	if format == "vtt" {
		accept = "text/vtt"
	}
	status, _, data, err := c.get(ctx, fmt.Sprintf("Videos/%s/%s/Subtitles/%d/Stream.%s", item, source, index, format), nil, accept, migrationSubtitleBytes)
	if err != nil {
		return nil, err
	}
	if status == 401 || status == 403 {
		return nil, api.Fail(502, jellyfinMetadataRefused)
	}
	if status != 200 {
		return nil, nil
	}
	return data, nil
}

var migrationVTTHeader = regexp.MustCompile(`^WEBVTT(?:[ \t][^\r\n]*)?(?:\r?\n|$)`)
var migrationSubtitleCue = regexp.MustCompile(`[0-9]{2}:[0-9]{2}(?::[0-9]{2})?[.,][0-9]{3}[\s\x{00a0}\x{feff}]*-->[\s\x{00a0}\x{feff}]*[0-9]{2}:[0-9]{2}(?::[0-9]{2})?[.,][0-9]{3}`)

func migrationSubtitleText(data []byte, format string) (string, bool) {
	if !utf8.Valid(data) {
		return "", false
	}
	text := strings.TrimPrefix(strings.TrimPrefix(string(data), "\uFEFF"), "\uFEFF")
	if jsstring.Trim(text) == "" || strings.ContainsRune(text, 0) || format == "vtt" && !migrationVTTHeader.MatchString(text) || !migrationSubtitleCue.MatchString(text) {
		return "", false
	}
	return text, true
}

func migrationSubtitleSHA(data []byte) string {
	var binary strings.Builder
	binary.Grow(len(data))
	for _, b := range data {
		binary.WriteRune(rune(b))
	}
	return api.Digest(binary.String())
}

func (h *jellyfinMigration) applySubtitles(w *api.Writing, run media.Row, work migrationItemPrep, file string) error {
	id, server, item := scanText(run, "id"), scanText(run, "server_id"), work.item
	for _, sub := range work.subtitles {
		plan := sub.plan
		if plan.state != "local" && plan.state != "copy" {
			continue
		}
		exists, err := sourceRowExists(w, `SELECT 1 FROM jellyfin_migration_subtitles WHERE file_id=? AND server_id=? AND item_id=? AND stream_index=?`, file, server, item.ID, sub.index)
		if err != nil {
			return err
		}
		forced := false
		for _, stream := range item.Subtitles {
			if stream.Index == sub.index {
				forced = stream.Forced
				break
			}
		}
		if plan.state == "local" {
			canonical, err := media.NewResolver(h.media, w).MediaPath(plan.path)
			if err != nil || canonical != plan.path || exists {
				continue
			}
			if _, err := w.Exec(`INSERT INTO jellyfin_migration_subtitles (id,file_id,origin,path,format,language,label,forced,server_id,item_id,stream_index,migration_id,at)
				VALUES (?,?,'local',?,?,?,?,?,?,?,?,?,?)`, randomHex(16), file, plan.path, plan.format, plan.language, plan.label, flag(forced), server, item.ID, sub.index, id, w.Now()); err != nil {
				return err
			}
			continue
		}
		if _, ok := migrationSubtitleText(sub.data, plan.format); !ok {
			continue
		}
		sha := migrationSubtitleSHA(sub.data)
		if exists {
			_, err = w.Exec(`UPDATE jellyfin_migration_subtitles SET bytes=?,sha256=?,migration_id=?,at=? WHERE file_id=? AND server_id=?
				AND item_id=? AND stream_index=? AND origin='copied'`, sub.data, sha, id, w.Now(), file, server, item.ID, sub.index)
		} else {
			_, err = w.Exec(`INSERT INTO jellyfin_migration_subtitles (id,file_id,origin,format,language,label,forced,sha256,bytes,server_id,item_id,stream_index,migration_id,at)
				VALUES (?,?,'copied',?,?,?,?,?,?,?,?,?,?,?)`, randomHex(16), file, plan.format, plan.language, plan.label, flag(forced), sha, sub.data, server, item.ID, sub.index, id, w.Now())
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (h *jellyfinMigration) applyEpisode(w *api.Writing, run media.Row, work migrationItemPrep, options jellyfinMigrationOptions, grouped bool, still *metadataImageFile) (bool, *string, error) {
	server, id, episode, item := scanText(run, "server_id"), scanText(run, "id"), scanText(work.row, "episode_id"), work.item
	native, err := migrationFirstRow(w, "SELECT * FROM episodes WHERE id=?", episode)
	if err != nil {
		return false, nil, err
	}
	if native == nil {
		return false, migrationPtr("This Lantern episode no longer exists."), nil
	}
	if err := bindMigrationExternalIdentity(w, h.media, "jellyfin", server, "episode", item.ID, episode); err != nil {
		return false, nil, err
	}
	if !grouped && item.SeasonID != nil {
		raw, err := jsjson.Parse(scanText(work.row, "identity"))
		if err != nil {
			return false, nil, err
		}
		season := migrationObjectText(raw, "season")
		if season != "" && season == scanText(native, "title_id")+":"+strconv.Itoa(scanInt(native, "season")) {
			bound, err := migrationExternalTarget(w, server, "season", *item.SeasonID)
			if err != nil {
				return false, nil, err
			}
			if bound == "" || bound == season {
				if err := bindMigrationExternalIdentity(w, h.media, "jellyfin", server, "season", *item.SeasonID, season); err != nil {
					return false, nil, err
				}
			}
		}
	}
	if !grouped && (options.Details || options.People) {
		facts := migrationObject("name", item.Name, "overview", item.Overview, "runtimeTicks", item.RuntimeTicks, "premiere", item.Premiere,
			"sourceSeason", item.Season, "sourceEpisode", item.Episode, "sourceEpisodeEnd", item.EpisodeEnd, "displayOrder", item.DisplayOrder)
		encoded, err := migrationJSON(facts)
		if err != nil {
			return false, nil, err
		}
		_, err = w.Exec(`INSERT INTO jellyfin_migration_episode_facts (episode_id,server_id,item_id,facts,migration_id,at) VALUES (?,?,?,?,?,?)
			ON CONFLICT(episode_id) DO UPDATE SET server_id=excluded.server_id,item_id=excluded.item_id,facts=excluded.facts,migration_id=excluded.migration_id,at=excluded.at`,
			episode, server, item.ID, encoded, id, w.Now())
		if err != nil {
			return false, nil, err
		}
	}
	if !grouped && still != nil && options.Artwork {
		var used int64
		if err := w.QueryRow("SELECT COALESCE(SUM(size),0) FROM jellyfin_migration_episode_art WHERE episode_id<>?", episode).Scan(&used); err != nil {
			return false, nil, err
		}
		if used+int64(len(still.data)) <= 512*1048576 {
			_, err = w.Exec(`INSERT INTO jellyfin_migration_episode_art (episode_id,sha256,mime,width,height,size,bytes,server_id,item_id,tag,migration_id,at)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(episode_id) DO UPDATE SET sha256=excluded.sha256,mime=excluded.mime,width=excluded.width,height=excluded.height,
				size=excluded.size,bytes=excluded.bytes,server_id=excluded.server_id,item_id=excluded.item_id,tag=excluded.tag,migration_id=excluded.migration_id,at=excluded.at`,
				episode, still.sha, still.mime, still.width, still.height, len(still.data), still.data, server, item.ID, item.Poster, id, w.Now())
			if err != nil {
				return false, nil, err
			}
		}
	}
	return true, nil, nil
}
