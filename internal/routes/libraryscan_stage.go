package routes

import (
	"encoding/json"
	"fmt"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
)

const scanStageBatch = 512
const scanStageColumns = 39

func scanStageSubtitles(fileID string, subtitles []scanSidecar) string {
	if len(subtitles) == 0 {
		return "[]"
	}
	rows := make([][4]string, 0, len(subtitles))
	for _, sub := range subtitles {
		rows = append(rows, [4]string{
			digestText(fileID + ":" + sub.path)[:32], jsstring.WellFormed(sub.path),
			jsstring.WellFormed(sub.language), jsstring.WellFormed(sub.label),
		})
	}
	data, _ := json.Marshal(rows)
	return string(data)
}

func scanStageBasis(basis *scanBasis) [4]any {
	if basis == nil {
		return [4]any{}
	}
	return [4]any{basis.id, basis.title, basis.episode, basis.revision}
}

func (item *scanItem) stage(scanID string, seq int, kept bool) []any {
	var season, number, episodeName any
	if item.number != nil {
		season, number = item.number.season, item.number.episode
		episodeName = fmt.Sprintf("Episode %d", item.number.episode)
	}
	var releaseLabel any
	if item.numberingFilename != "" && !item.coordinateMatch {
		releaseLabel = scanGroupLabel(item.numberingFilename)
	}
	numbering := [6]any{}
	if source := item.numbering; source != nil {
		numbering = [6]any{source.source, source.revision, source.season, source.episode, source.evidence,
			item.episodeID != nil && item.renamedFrom == "" && source.coordinate == nil}
	}
	values := []any{
		scanID, seq, item.id, item.verified, kept, !kept && !item.reviewed && !item.coordinateMatch,
		item.title, item.name, item.kind(), item.year, item.episodeID, season, number, episodeName,
		item.mime, item.probe.duration, item.probe.resolution,
		item.identity.device, item.identity.inode, item.identity.size, item.identity.mtime,
		item.probe.ok, item.probe.at, scanStageSubtitles(item.id, item.subs),
	}
	basis, destination := scanStageBasis(item.basis), scanStageBasis(item.destination)
	values = append(values, basis[:]...)
	values = append(values, destination[:]...)
	values = append(values, releaseLabel)
	return append(values, numbering[:]...)
}

func (commit *scanCommit) publish(access scanAccess, check func(scanWriter) error, beforePublish func() error) error {
	scanID := randomID()
	total := len(commit.kept) + len(commit.items)
	var staged bool
	defer func() {
		if staged {
			_ = access.kernel.BackgroundWrite(access.kernel.Context(), func(w *api.Background) error {
				_, err := w.Exec("DELETE FROM temp.lantern_scan_stage WHERE scan_id=?", scanID)
				return err
			})
		}
	}()

	for offset := 0; offset < total; offset += scanStageBatch {
		end := min(offset+scanStageBatch, total)
		args := make([]any, 0, (end-offset)*scanStageColumns)
		for index := offset; index < end; index++ {
			if index < len(commit.kept) {
				kept := commit.kept[index]
				item := scanItem{scanLocated: kept.located, id: kept.id, subs: kept.subs}
				args = append(args, item.stage(scanID, index, true)...)
			} else {
				args = append(args, commit.items[index-len(commit.kept)].stage(scanID, index, false)...)
			}
		}
		placeholders := "(" + strings.Repeat("?,", scanStageColumns-1) + "?)"
		statement := "INSERT INTO temp.lantern_scan_stage VALUES " +
			strings.Repeat(placeholders+",", end-offset-1) + placeholders
		if err := access.write(func(w scanWriter) error {
			if err := check(w); err != nil {
				return err
			}
			_, err := w.Exec(statement, args...)
			return err
		}); err != nil {
			return err
		}
		staged = true
	}
	if err := beforePublish(); err != nil {
		return err
	}
	return access.write(func(w scanWriter) error {
		if err := check(w); err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT COUNT(*) n FROM temp.lantern_scan_stage WHERE scan_id=?", scanID)
		if err != nil {
			return err
		}
		if scanInt(row, "n") != total {
			return scanFail(409, "failed", "The scan staging connection was reset. Scan the library again. "+scanKept)
		}
		return commit.apply(w, scanID)
	})
}
