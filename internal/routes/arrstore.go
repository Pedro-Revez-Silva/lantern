package routes

import (
	"math"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type arrTables struct {
	series                                                                   bool
	app, kind, targets, routes, routeEvents, submissions, events, externalID string
}

var (
	radarrTables = arrTables{false, "Radarr", "movie", "arr_targets", "arr_routes", "arr_route_events", "arr_submissions", "arr_submission_events", "arr_id"}
	sonarrTables = arrTables{true, "Sonarr", "series", "arr_series_targets", "arr_series_routes", "arr_series_route_events", "arr_series_submissions", "arr_series_events", "arr_series_id"}
)

func arrTableGroup(series bool) arrTables {
	if series {
		return sonarrTables
	}
	return radarrTables
}

func (t arrTables) route(s *api.Scope) (media.Row, error) {
	return firstRow(s, "SELECT * FROM "+t.routes+" WHERE kind=? AND tier='standard'", t.kind)
}

func (t arrTables) openSubmission(s *api.Scope, titleID any) (media.Row, error) {
	return firstRow(s, "SELECT * FROM "+t.submissions+" WHERE title_id=? AND tier='standard' AND resolved_at IS NULL", titleID)
}

func (t arrTables) addEvent(w *api.Writing, submissionID, state, message string, details *jsjson.Object) error {
	encoded := "{}"
	if details != nil {
		raw, err := jsjson.Marshal(details)
		if err != nil {
			return err
		}
		encoded = string(raw)
	}
	_, err := w.Exec("INSERT INTO "+t.events+" (id,submission_id,kind,message,details,at) VALUES (?,?,?,?,?,?)",
		newID(), submissionID, state, message, encoded, w.Now())
	return err
}

type arrFileProof struct {
	Path   string `json:"path"`
	Device string `json:"device"`
	Inode  string `json:"inode"`
	Size   string `json:"size"`
	Mtime  string `json:"mtime"`
}

func arrCatalogueIdentity(path string) (arrFileProof, bool) {
	real, err := media.Realpath(path)
	if err != nil {
		return arrFileProof{}, false
	}
	stat, err := statPath(real)
	if err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return arrFileProof{}, false
	}
	identity := scanIdentityOf(stat)
	return arrFileProof{real, identity.device, identity.inode, identity.size, identity.mtime}, true
}

func arrPolicySignature(s *api.Scope, titleID any) (string, error) {
	title, err := firstRow(s, "SELECT * FROM titles WHERE id=?", titleID)
	if err != nil || title == nil {
		return "", err
	}
	_, signature, err := downloadPolicyFor(s, title)
	return signature, err
}

func arrEpisodeProofCurrent(s *api.Scope, row media.Row, policy string) (bool, error) {
	if !row["file_id"].Truthy() || !row["proof"].Truthy() || policy == "" || scanText(row, "proof_policy") != policy {
		return false, nil
	}
	file, err := firstRow(s, "SELECT path,present,episode_id FROM files WHERE id=?", row["file_id"].JS())
	if err != nil {
		return false, err
	}
	return file["present"].Truthy() && file["episode_id"].JS() == row["episode_id"].JS() &&
		arrProofMatches(scanText(file, "path"), scanText(row, "proof")), nil
}

func arrProofMatches(path, expected string) bool {
	proof, ok := arrCatalogueIdentity(path)
	if !ok {
		return false
	}
	actual, err := jsjson.Marshal(proof)
	return err == nil && string(actual) == expected
}

func arrRecordedScopeCurrent(s *api.Scope, submission media.Row) (bool, error) {
	seasons, err := downloadSeasons(scanText(submission, "scope"))
	if err != nil || len(seasons) == 0 {
		return false, err
	}
	encoded, err := jsjson.Marshal(seasons)
	if err != nil {
		return false, err
	}
	native, err := scanAll(s, `SELECT id,season,number FROM episodes WHERE title_id=?
		AND season IN (SELECT value FROM json_each(?)) ORDER BY season,number`, submission["title_id"].JS(), string(encoded))
	if err != nil {
		return false, err
	}
	recorded, err := scanAll(s, "SELECT episode_id id,season,number FROM arr_series_episodes WHERE submission_id=? ORDER BY season,number", submission["id"].JS())
	if err != nil || len(recorded) != len(native) {
		return false, err
	}
	counts := make(map[int]int)
	for i, row := range recorded {
		for _, column := range []string{"id", "season", "number"} {
			if row[column].JS() != native[i][column].JS() {
				return false, nil
			}
		}
		counts[int(api.Number(row["season"].JS()))]++
	}
	summaries, err := scanAll(s, `SELECT number,episode_count FROM title_seasons WHERE title_id=?
		AND number IN (SELECT value FROM json_each(?))`, submission["title_id"].JS(), string(encoded))
	if err != nil || len(summaries) != len(seasons) {
		return false, err
	}
	for _, summary := range summaries {
		if api.Number(summary["episode_count"].JS()) != float64(counts[int(api.Number(summary["number"].JS()))]) {
			return false, nil
		}
	}
	return true, nil
}

func (t arrTables) proofCurrent(s *api.Scope, submission media.Row) (bool, error) {
	if scanText(submission, "state") != "available" {
		return false, nil
	}
	if t.series {
		return arrSeriesProofCurrent(s, submission)
	}
	if !submission["file_id"].Truthy() || !submission["proof"].Truthy() || !submission["proof_policy"].Truthy() {
		return false, nil
	}
	signature, err := arrPolicySignature(s, submission["title_id"].JS())
	if err != nil || signature != scanText(submission, "proof_policy") {
		return false, err
	}
	file, err := firstRow(s, "SELECT path,present,title_id FROM files WHERE id=?", submission["file_id"].JS())
	if err != nil {
		return false, err
	}
	return file["present"].Truthy() && file["title_id"].JS() == submission["title_id"].JS() &&
		arrProofMatches(scanText(file, "path"), scanText(submission, "proof")), nil
}

func arrSeriesProofCurrent(s *api.Scope, submission media.Row) (bool, error) {
	current, err := arrRecordedScopeCurrent(s, submission)
	if err != nil || !current {
		return false, err
	}
	policy, err := arrPolicySignature(s, submission["title_id"].JS())
	if err != nil {
		return false, err
	}
	rows, err := scanAll(s, "SELECT * FROM arr_series_episodes WHERE submission_id=?", submission["id"].JS())
	if err != nil || len(rows) == 0 {
		return false, err
	}
	for _, episode := range rows {
		current, err = arrEpisodeProofCurrent(s, episode, policy)
		if err != nil || !current {
			return false, err
		}
	}
	return true, nil
}

func arrPercent(row media.Row) any {
	if row["progress"].IsNull() {
		return nil
	}
	return math.Floor(api.Number(row["progress"].JS())*100 + 0.5)
}

func (t arrTables) submissionView(s *api.Scope, row media.Row) (*jsjson.Object, error) {
	out := jsjson.NewObject()
	out.Set("id", row["id"].JS())
	out.Set("titleId", row["title_id"].JS())
	out.Set("targetId", row["target_id"].JS())
	out.Set("state", row["state"].JS())
	if t.series {
		out.Set("phase", row["phase"].JS())
	}
	out.Set("message", row["message"].JS())
	out.Set("progress", arrPercent(row))
	out.Set("arrId", row[t.externalID].JS())
	if t.series {
		scope, err := jsjson.Parse(scanText(row, "scope"))
		if err != nil {
			return nil, api.ErrUnproven
		}
		out.Set("seasons", scope)
		episodes, err := arrEpisodeViews(s, row)
		if err != nil {
			return nil, err
		}
		out.Set("episodes", episodes)
	}
	out.Set("createdAt", row["created_at"].JS())
	out.Set("updatedAt", row["updated_at"].JS())
	out.Set("resolvedAt", row["resolved_at"].JS())
	return out, nil
}

type arrEpisodeView struct {
	EpisodeID    any  `json:"episodeId"`
	Season       any  `json:"season"`
	Number       any  `json:"number"`
	ArrEpisodeID any  `json:"arrEpisodeId"`
	Available    bool `json:"available"`
}

func arrEpisodeViews(s *api.Scope, row media.Row) ([]arrEpisodeView, error) {
	policy, err := arrPolicySignature(s, row["title_id"].JS())
	if err != nil {
		return nil, err
	}
	episodes, err := scanAll(s, "SELECT * FROM arr_series_episodes WHERE submission_id=? ORDER BY season,number", row["id"].JS())
	if err != nil {
		return nil, err
	}
	views := make([]arrEpisodeView, 0, len(episodes))
	for _, e := range episodes {
		available, err := arrEpisodeProofCurrent(s, e, policy)
		if err != nil {
			return nil, err
		}
		views = append(views, arrEpisodeView{e["episode_id"].JS(), e["season"].JS(), e["number"].JS(), e["arr_episode_id"].JS(), available})
	}
	return views, nil
}
