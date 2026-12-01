package backgroundjobs

import (
	"database/sql"
	"fmt"
	"strings"

	"lantern/internal/store"
)

type rowReader interface {
	QueryRow(string, ...any) store.Row
}

type queueReader interface {
	rowReader
	Query(string, ...any) (*sql.Rows, error)
}

func (w *Worker) runnableKinds() []any {
	var runnable []any
	for _, kind := range kinds {
		if w.CanRun(kind) {
			runnable = append(runnable, kind)
		}
	}
	return runnable
}

func placeholders(values []any) string {
	return strings.TrimSuffix(strings.Repeat("?,", len(values)), ",")
}

func (w *Worker) QueueWarnings(q queueReader) ([]string, error) {
	config, err := ReadConfig(q)
	if err != nil {
		return nil, fmt.Errorf("cannot read settings.automation: %w", err)
	}
	return w.queueWarnings(q, config, w.runnableKinds())
}

func (w *Worker) queueWarnings(q queueReader, config Config, runnable []any) ([]string, error) {
	var warnings []string
	if config.Acquisition && !w.CanRun("acquire") {
		warnings = append(warnings, "settings.automation.acquisition is enabled but acquisition work has no native owner")
	}
	if !w.CanRun("acquire") || !w.CanRun("upgrade") {
		source, err := acquisitionSource(q)
		if err != nil {
			return nil, err
		}
		if source != "" {
			warnings = append(warnings, "downloading is configured in "+source+" but acquisition work has no native owner")
		}
	}
	if config.Acquisition && !w.CanRun("upgrade") {
		required, err := ActiveUpgradePolicies(q)
		if err != nil {
			return nil, err
		}
		if required {
			warnings = append(warnings, "active acquisition_upgrade_policies require a native upgrade job owner")
		}
	}
	for _, kind := range []string{"library", "iptv"} {
		if config.Enabled(kind) && !w.CanRun(kind) {
			warnings = append(warnings, "settings.automation."+kind+" is enabled but "+kind+" has no native owner")
		}
	}

	rows, err := q.Query(`
		SELECT CASE WHEN kind IN ('acquire','upgrade','library','iptv') THEN kind ELSE 'unknown' END AS parked_kind,
		       CASE WHEN state IN ('queued','waiting','retry','running','review') THEN state ELSE 'unknown' END AS parked_state,
		       COUNT(*)
		FROM background_jobs
		WHERE state NOT IN ('completed','failed','cancelled') AND kind NOT IN (`+placeholders(runnable)+`)
		GROUP BY parked_kind,parked_state ORDER BY parked_kind,parked_state`, runnable...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var blocked []string
	for rows.Next() {
		var kind, state string
		var count int
		if err := rows.Scan(&kind, &state, &count); err != nil {
			return nil, err
		}
		blocked = append(blocked, fmt.Sprintf("%d %q (%q)", count, kind, state))
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(blocked) > 0 {
		warnings = append(warnings, "outstanding background_jobs rows have no native owner: "+strings.Join(blocked, ", "))
	}
	return warnings, nil
}

func ActiveUpgradePolicies(q rowReader) (bool, error) {
	var exists bool
	err := q.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_policies')").Scan(&exists)
	if err != nil || !exists {
		return false, err
	}
	err = q.QueryRow("SELECT EXISTS(SELECT 1 FROM acquisition_upgrade_policies WHERE state='active')").Scan(&exists)
	return exists, err
}

func acquisitionSource(q rowReader) (string, error) {
	for _, source := range []struct{ table, filter string }{
		{"arr_routes", "kind='movie' AND tier='standard'"},
		{"arr_series_routes", "kind='series' AND tier='standard'"},
		{"arr_submissions", "tier='standard' AND resolved_at IS NULL"},
		{"arr_series_submissions", "tier='standard' AND resolved_at IS NULL"},
	} {
		var exists bool
		err := q.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)", source.table).Scan(&exists)
		if err != nil {
			return "", err
		}
		if exists {
			if err := q.QueryRow("SELECT EXISTS(SELECT 1 FROM " + source.table + " WHERE " + source.filter + ")").Scan(&exists); err != nil {
				return "", err
			}
			if exists {
				return source.table, nil
			}
		}
	}
	return "", nil
}

func (w *Worker) logQueueWarnings(warnings []string) {
	current := strings.Join(warnings, "; ")
	if current == w.warnings {
		return
	}
	w.warnings = current
	if len(warnings) != 0 {
		w.Logger.Warn("Lantern background work needs attention", "reason", current)
	}
}
