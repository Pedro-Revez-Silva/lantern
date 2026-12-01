package store

import "context"

const scanStageTable = `CREATE TEMP TABLE lantern_scan_stage (
	scan_id TEXT NOT NULL, seq INTEGER NOT NULL, file_id TEXT NOT NULL, path TEXT NOT NULL,
	kept INTEGER NOT NULL, synthesize INTEGER NOT NULL, title_id TEXT, title_name TEXT,
	kind TEXT, year INTEGER, episode_id, season INTEGER, episode_number INTEGER, episode_name TEXT,
	mime TEXT, duration, resolution, device TEXT, inode TEXT, size TEXT, mtime TEXT,
	probe_ok INTEGER, probed_at INTEGER, subtitles TEXT NOT NULL,
	basis_id TEXT, basis_title, basis_episode, basis_revision,
	destination_id TEXT, destination_title, destination_episode, destination_revision,
	release_label TEXT, numbering_source, numbering_revision, numbering_season,
	numbering_episode, numbering_evidence TEXT, plain_numbering INTEGER,
	PRIMARY KEY (scan_id,seq)
) WITHOUT ROWID`

func (s *Store) ClearScanStage(scanID string) {
	if s.admit() != nil {
		return
	}
	defer s.pending.Done()
	select {
	case s.slot <- struct{}{}:
	case <-s.closing:
		return
	}
	defer s.release()

	ctx := context.Background()
	conn, err := s.write.Conn(ctx)
	if err != nil {
		return
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, "DELETE FROM temp.lantern_scan_stage WHERE scan_id=?", scanID); err != nil {
		s.discard(conn)
	}
}
