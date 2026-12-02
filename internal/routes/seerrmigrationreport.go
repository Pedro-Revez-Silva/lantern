package routes

import (
	"encoding/json"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (h *seerrRoutes) migrationReport(r *api.Request, id string) (api.Response, error) {
	var report *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		m, err := seerrMigrationRow(s, id)
		if err != nil {
			return err
		}
		report, err = h.readMigrationReport(s, m)
		return err
	})
	return seerrResponse(200, report), err
}

func (h *seerrRoutes) readMigrationReport(s *api.Scope, m media.Row) (*jsjson.Object, error) {
	id := m["id"].JS()
	imports, err := scanAll(s, "SELECT * FROM seerr_request_imports WHERE migration_id=? AND outcome='imported'", id)
	if err != nil {
		return nil, err
	}
	model, err := catalogue.NewModel(s, h.source.env.Media)
	if err != nil {
		return nil, err
	}
	availability, err := seerrReportAvailability(s, model, imports)
	if err != nil {
		return nil, err
	}
	held, err := bindingCount(s, `SELECT COUNT(*) n FROM request_import_holds h JOIN interests hi ON hi.id=h.interest_id
		WHERE h.migration_id=? AND h.allowed_at IS NULL AND hi.withdrawn=0 AND h.requested_at=hi.requested_at`, id)
	if err != nil {
		return nil, err
	}
	created, err := bindingCount(s, "SELECT COUNT(*) n FROM seerr_imported_titles WHERE migration_id=?", id)
	if err != nil {
		return nil, err
	}
	history, notImported, err := seerrReportOutcomes(s, id)
	if err != nil {
		return nil, err
	}
	exclusions, err := seerrExcludedTitles(s, m)
	if err != nil {
		return nil, err
	}
	summary, err := seerrMigrationRouteSummary(s, m, true)
	if err != nil {
		return nil, err
	}
	limits, err := seerrReportLimits(m, summary != nil)
	if err != nil {
		return nil, err
	}
	titles, profiles := map[string]bool{}, map[string]bool{}
	for _, i := range imports {
		titles[scanText(i, "title_id")] = true
		profiles[scanText(i, "profile_id")] = true
	}
	report := seerrObject("id", id, "state", m["state"].JS(), "serverName", m["server_name"].JS(), "completedAt", m["completed_at"].JS(),
		"imported", seerrObject("requests", len(imports), "titles", len(titles), "people", len(profiles), "newTitles", created),
		"onHold", held, "historyOnly", history, "availability", availability, "notImported", notImported, "excludedTitles", exclusions, "limits", limits)
	if summary != nil {
		report.Set("routeSummary", summary)
	}
	return report, nil
}

func seerrReportLimits(m media.Row, hasRoutes bool) ([]any, error) {
	raw, err := jsjson.Parse(scanText(m, "read_limits"))
	if err != nil {
		return nil, err
	}
	limits, ok := raw.([]any)
	if !ok {
		return nil, api.ErrUnproven
	}
	limits = append(limits,
		"Seerr does not list requests for titles it has blocklisted; those are not read.",
		"Lantern keeps one request per person and title. Several Seerr requests for the same title are combined, and each Seerr request number is kept.",
		"Seerr’s own availability label is kept for reference; what Lantern shows as available comes from its own files.")
	if hasRoutes {
		limits = append(limits, "Seerr’s server, quality profile, folder and tags are shown as Seerr’s request record stood when Lantern read it. A request that was still pending may never have been sent. Lantern does not use them to choose where or how to look for anything, and shows ids rather than names because Seerr only knows its current names.")
	}
	return limits, nil
}

func seerrReportAvailability(s *api.Scope, model *catalogue.Model, imports []media.Row) (*jsjson.Object, error) {
	counts := map[string]int{}
	scope := map[string]string{}
	seerrSaidAvailable, fourKRequested, fourKAvailable := 0, 0, 0
	for _, row := range imports {
		id := scanText(row, "interest_id")
		ready, seen := scope[id]
		if !seen {
			var err error
			ready, err = seerrInterestAvailability(s, model, id)
			if err != nil {
				return nil, err
			}
			if ready != "" {
				counts[ready]++
			}
			scope[id] = ready
		}
		is4K := scanText(row, "quality") == "4k"
		sourceSaid := scanText(row, "source_availability") == "available"
		if is4K {
			fourKRequested++
			var intents []seerrSeasonIntent
			if err := json.Unmarshal([]byte(scanText(row, "seasons")), &intents); err != nil {
				return nil, err
			}
			var seasons []int
			for _, intent := range intents {
				seasons = append(seasons, intent.Season)
			}
			available, err := heldFourK(s, model.Media(), scanText(row, "title_id"), scanText(row, "kind"), seasons)
			if err != nil {
				return nil, err
			}
			if available {
				fourKAvailable++
			} else if sourceSaid {
				seerrSaidAvailable++
			}
		} else if sourceSaid && ready != "ready" {
			seerrSaidAvailable++
		}
	}
	return seerrObject("ready", counts["ready"], "partial", counts["partial"], "unavailable", counts["unavailable"],
		"fourKRequested", fourKRequested, "fourKAvailable", fourKAvailable, "seerrSaidAvailableButNotInLantern", seerrSaidAvailable), nil
}

func seerrInterestAvailability(s *api.Scope, model *catalogue.Model, id string) (string, error) {
	interest, err := firstRow(s, `SELECT i.title_id,d.seasons FROM interests i
		LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.id=?`, id)
	if err != nil || interest == nil {
		return "", err
	}
	row, err := firstRow(s, "SELECT * FROM titles WHERE id=?", interest["title_id"].JS())
	if err != nil {
		return "", err
	}
	title, err := model.Title(row)
	if err != nil {
		return "", err
	}
	seasons, err := api.ParseColumn(interest["seasons"].JS())
	if err != nil {
		return "", err
	}
	scope, _ := seasons.([]any)
	return title.ScopeAvailability(scope), nil
}

func seerrReportOutcomes(s *api.Scope, id any) (int, []any, error) {
	rows, err := scanAll(s, "SELECT outcome,reviewed_plan FROM seerr_migration_requests WHERE migration_id=? ORDER BY position", id)
	if err != nil {
		return 0, nil, err
	}
	counts := map[string]int{}
	outcomes := []string{}
	history := 0
	for _, row := range rows {
		outcome := scanText(row, "outcome")
		switch outcome {
		case "imported":
			yes, err := seerrReviewedHistoryOnly(row)
			if err != nil {
				return 0, nil, err
			}
			if yes {
				history++
			}
		case "import", "":
		default:
			if counts[outcome] == 0 {
				outcomes = append(outcomes, outcome)
			}
			counts[outcome]++
		}
	}
	out := make([]any, 0, len(outcomes))
	for _, outcome := range outcomes {
		out = append(out, seerrObject("outcome", outcome, "count", counts[outcome]))
	}
	return history, out, nil
}
