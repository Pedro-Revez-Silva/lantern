package routes

import (
	"encoding/base64"
	"math"
	"net/url"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const upgradeSatisfied = "Completed: this policy promoted its upgrade. It will not upgrade again on its own."

type upgradePolicyView struct {
	ID        any `json:"id"`
	Revision  any `json:"revision"`
	State     any `json:"state"`
	Message   any `json:"message"`
	Intent    any `json:"intent"`
	ActorName any `json:"actorName"`
	UpdatedAt any `json:"updatedAt"`
}

func upgradePolicyDTO(s *api.Scope, row media.Row) (*upgradePolicyView, error) {
	if row == nil {
		return nil, nil
	}
	intent, err := api.ParseColumn(row["intent"].JS())
	if err != nil {
		return nil, err
	}
	actor, err := firstRow(s, "SELECT name FROM profiles WHERE id=?", row["actor_id"].JS())
	if err != nil {
		return nil, err
	}
	message := row["message"].JS()
	if scanText(row, "state") == "satisfied" && scanText(row, "reason") == "completed" {
		message = upgradeSatisfied
	}
	return &upgradePolicyView{row["id"].JS(), row["revision"].JS(), row["state"].JS(), message, intent, actor["name"].JS(), row["updated_at"].JS()}, nil
}

type upgradeAttemptView struct {
	ID              any             `json:"id"`
	Revision        any             `json:"revision"`
	State           any             `json:"state"`
	Message         any             `json:"message"`
	Release         any             `json:"release"`
	CandidateHeight any             `json:"candidateHeight"`
	ProviderEdition any             `json:"providerEdition"`
	Job             *upgradeJobView `json:"job"`
	Incoming        any             `json:"incoming"`
	UpdatedAt       any             `json:"updatedAt"`
}

type upgradeJobView struct {
	State      any     `json:"state"`
	Progress   float64 `json:"progress"`
	Message    any     `json:"message"`
	Downloader string  `json:"downloader"`
}

func (a *upgradeRoutes) upgradeAttemptDTO(s *api.Scope, row media.Row) (*upgradeAttemptView, error) {
	if row == nil {
		return nil, nil
	}
	out := &upgradeAttemptView{ID: row["id"].JS(), Revision: row["policy_revision"].JS(), State: row["state"].JS(), Message: row["message"].JS(),
		Release: row["release"].JS(), CandidateHeight: row["candidate_height"].JS(), ProviderEdition: upgradeEdition(row["provider_edition"].JS()), UpdatedAt: row["updated_at"].JS()}
	var err error
	if row["incoming"].Truthy() {
		out.Incoming, err = api.ParseColumn(row["incoming"].JS())
		if err != nil {
			return nil, err
		}
	}
	job, err := firstRow(s, "SELECT * FROM download_jobs WHERE id=?", row["job_id"].JS())
	if err != nil || job == nil {
		return out, err
	}
	endpoint, _ := a.acquisition.client.configuredEndpoint(false)
	binding, err := readAcquisitionBinding(s, scanText(job, "id"), endpoint)
	if err != nil {
		return nil, err
	}
	out.Job = &upgradeJobView{job["state"].JS(), math.Floor(api.Number(job["progress"].JS())*100 + 0.5), job["message"].JS(), binding.Label}
	return out, nil
}

func upgradeContinuingProfiles(s *api.Scope, title, item, key string, file any) (int, error) {
	ordinary, err := scanAll(s, "SELECT profile_id,position,completed,activity_order FROM progress WHERE title_id=? AND item_id=?", title, item)
	if err != nil {
		return 0, err
	}
	total := 0
	for _, progress := range ordinary {
		profile := progress["profile_id"].JS()
		latest, err := firstRow(s, `SELECT version,position,completed,progress_order FROM (
			SELECT 'file:'||file_id version,position,completed,progress_order,0 kind,rowid ordering FROM media_version_progress WHERE profile_id=? AND title_id=? AND item_id=?
			UNION ALL SELECT 'segment:'||segment_id,position,completed,progress_order,1,rowid FROM episode_segment_progress WHERE profile_id=? AND title_id=? AND item_id=?
		) ORDER BY progress_order DESC,kind,ordering LIMIT 1`, profile, title, item, profile, title, item)
		if err != nil {
			return 0, err
		}
		resume := latest
		owner := scanText(latest, "version")
		if latest == nil || api.Number(progress["activity_order"].JS()) > api.Number(latest["progress_order"].JS()) {
			resume = progress
			association, err := firstRow(s, "SELECT file_id FROM media_default_resume_associations WHERE profile_id=? AND title_id=? AND item_id=? AND activity_order=? LIMIT 1", profile, title, item, progress["activity_order"].JS())
			if err != nil {
				return 0, err
			}
			target := file
			if association != nil {
				target = association["file_id"].JS()
			}
			owner = ""
			if target != nil {
				owner = "file:" + api.JSString(target)
			}
		}
		if owner == key && !resume["completed"].Truthy() && api.Number(resume["position"].JS()) > 0 {
			total++
		}
	}
	return total, nil
}

type upgradePromotionVersion struct {
	Key  string `json:"versionKey"`
	Name string `json:"displayName"`
}

type upgradedVersion struct {
	upgradePromotionVersion
	Resolution any `json:"resolution"`
}

type upgradePromotionView struct {
	ID                 any                      `json:"id"`
	At                 any                      `json:"at"`
	From               *upgradePromotionVersion `json:"from"`
	To                 upgradedVersion          `json:"to"`
	ProviderEdition    any                      `json:"providerEdition"`
	ContinuingProfiles int                      `json:"continuingProfiles"`
}

func upgradeVersionName(s *api.Scope, file any, fallback string) (string, error) {
	if file == nil {
		return fallback, nil
	}
	label, err := upgradeLabel(s, file)
	if err != nil {
		return "", err
	}
	return releaseString(scanText(label, "label"), releaseString(versionEditions[scanText(label, "edition")], fallback)), nil
}

func upgradePromotionDTOs(s *api.Scope, title string, episode any) ([]upgradePromotionView, error) {
	out := []upgradePromotionView{}
	rows, err := scanAll(s, "SELECT * FROM media_default_promotions WHERE title_id=? AND episode_id IS ? ORDER BY at DESC,rowid DESC LIMIT 5", title, episode)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		p := upgradePromotionView{ID: row["id"].JS(), At: row["at"].JS(), ProviderEdition: upgradeEdition(row["provider_edition"].JS())}
		if key := scanText(row, "from_version_key"); key != "" {
			fallback := "Former default"
			if row["from_file_id"].IsNull() {
				fallback = "Former episode range"
			}
			name, err := upgradeVersionName(s, row["from_file_id"].JS(), fallback)
			if err != nil {
				return nil, err
			}
			p.From = &upgradePromotionVersion{key, name}
			p.ContinuingProfiles, err = upgradeContinuingProfiles(s, title, scanText(row, "item_id"), key, nil)
			if err != nil {
				return nil, err
			}
		}
		to, err := firstRow(s, "SELECT resolution FROM files WHERE id=?", row["to_file_id"].JS())
		if err != nil {
			return nil, err
		}
		name, err := upgradeVersionName(s, row["to_file_id"].JS(), "Upgraded version")
		if err != nil {
			return nil, err
		}
		p.To = upgradedVersion{upgradePromotionVersion{"file:" + scanText(row, "to_file_id"), name}, to["resolution"].JS()}
		out = append(out, p)
	}
	return out, nil
}

type upgradeCursor struct {
	Title  string `json:"title"`
	Season int64  `json:"season"`
	Number int64  `json:"number"`
	ID     string `json:"id"`
}

func parseUpgradeCursor(raw, title string) (upgradeCursor, error) {
	refusal := api.Fail(400, "This page cursor is invalid for this title.")
	if len(raw) > 300 || !jobToken.MatchString(raw) {
		return upgradeCursor{}, refusal
	}
	data, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return upgradeCursor{}, refusal
	}
	input, err := jsjson.Parse(jsstring.Decode(data))
	if err != nil {
		return upgradeCursor{}, refusal
	}
	object, ok := input.(*jsjson.Object)
	if !ok || len(object.Keys()) != 4 {
		return upgradeCursor{}, refusal
	}
	text, ok := object.Get("title")
	idValue, _ := object.Get("id")
	id, validID := idValue.(string)
	season, _ := object.Get("season")
	number, _ := object.Get("number")
	asInteger := func(value any) (int64, bool) {
		n, ok := value.(float64)
		return int64(n), ok && n == math.Trunc(n) && math.Abs(n) < math.MaxInt64
	}
	seasonInt, seasonOK := asInteger(season)
	numberInt, numberOK := asInteger(number)
	if !ok || text != title || !validID || len(jsstring.Units(id)) > 100 || !seasonOK || !numberOK {
		return upgradeCursor{}, refusal
	}
	return upgradeCursor{title, seasonInt, numberInt, id}, nil
}

func upgradePage(s *api.Scope, title media.Row, query url.Values) ([]media.Row, any, error) {
	if scanText(title, "kind") != "series" {
		if query.Has("cursor") {
			return nil, nil, api.Fail(400, "A film has one item.")
		}
		return []media.Row{nil}, nil, nil
	}
	limit := 20
	if query.Has("limit") {
		value := jsstring.ToNumber(query.Get("limit"))
		if !(value >= 1 && value <= 50) || value != math.Trunc(value) {
			return nil, nil, api.Fail(400, "Choose a page size between one and 50.")
		}
		limit = int(value)
	}
	titleID := scanText(title, "id")
	var season any
	var after upgradeCursor
	if raw := query.Get("cursor"); raw != "" {
		var err error
		after, err = parseUpgradeCursor(raw, titleID)
		if err != nil {
			return nil, nil, err
		}
		season = after.Season
	}
	rows, err := scanAll(s, `SELECT e.* FROM episodes e WHERE e.title_id=? AND (EXISTS (SELECT 1 FROM files f WHERE f.title_id=e.title_id AND f.episode_id=e.id)
		OR EXISTS (SELECT 1 FROM episode_file_segments r WHERE r.episode_id=e.id))
		AND (? IS NULL OR e.season>? OR (e.season=? AND (e.number>? OR (e.number=? AND e.id>?))))
		ORDER BY e.season,e.number,e.id LIMIT ?`, titleID, season, after.Season, after.Season, after.Number, after.Number, after.ID, limit+1)
	if err != nil || len(rows) <= limit {
		return rows, nil, err
	}
	last := rows[limit-1]
	raw, err := jsjson.Marshal(upgradeCursor{titleID, int64(api.Number(last["season"].JS())), int64(api.Number(last["number"].JS())), scanText(last, "id")})
	return rows[:limit], base64.RawURLEncoding.EncodeToString(raw), err
}

type upgradeItemView struct {
	EpisodeID  any                    `json:"episodeId"`
	Season     any                    `json:"season"`
	Number     any                    `json:"number"`
	Name       any                    `json:"name"`
	Current    *jsjson.Object         `json:"current"`
	Blocked    any                    `json:"blocked"`
	Versions   int                    `json:"versions"`
	Policy     *upgradePolicyView     `json:"policy"`
	Attempt    *upgradeAttemptView    `json:"attempt"`
	Promotions []upgradePromotionView `json:"promotions"`
}

func (a *upgradeRoutes) itemDTO(s *api.Scope, title, episode media.Row) (upgradeItemView, error) {
	id := scanText(title, "id")
	item := id
	out := upgradeItemView{EpisodeID: episode["id"].JS(), Season: episode["season"].JS(), Number: episode["number"].JS(), Name: title["name"].JS()}
	if episode != nil {
		item = scanText(episode, "id")
		out.Name = episode["name"].JS()
	}
	entry, err := a.source(s, id, out.EpisodeID)
	if err != nil {
		return out, err
	}
	if entry.file != nil {
		out.Current = entry.summary()
	}
	out.Blocked = downloadNullable(entry.blocked)
	err = s.QueryRow(`SELECT (SELECT COUNT(*) FROM files WHERE title_id=? AND episode_id IS ? AND present=1)
		+(SELECT COUNT(*) FROM episode_file_segments WHERE episode_id=?)`, id, out.EpisodeID, out.EpisodeID).Scan(&out.Versions)
	if err != nil {
		return out, err
	}
	policy, err := upgradePolicyRow(s, id, item)
	if err != nil {
		return out, err
	}
	if policy != nil {
		out.Policy, err = upgradePolicyDTO(s, policy)
		if err != nil {
			return out, err
		}
		attempt, err := upgradeAttemptRow(s, policy["id"].JS())
		if err != nil {
			return out, err
		}
		out.Attempt, err = a.upgradeAttemptDTO(s, attempt)
		if err != nil {
			return out, err
		}
	}
	out.Promotions, err = upgradePromotionDTOs(s, id, out.EpisodeID)
	return out, err
}

type upgradeAcquisitionView struct {
	Audio            string `json:"audio"`
	OriginalLanguage string `json:"originalLanguage"`
	MinHeight        any    `json:"minHeight"`
	MaxHeight        any    `json:"maxHeight"`
}

func upgradeAcquisitionDTO(p downloadJobPolicy) upgradeAcquisitionView {
	return upgradeAcquisitionView{p.Audio, p.OriginalLanguage, p.MinHeight, p.MaxHeight}
}

func (a *upgradeRoutes) status(r *api.Request, id string, query url.Values) (api.Response, error) {
	out := jsjson.NewObject()
	err := r.Read(func(s *api.Scope) error {
		if err := requireUpgradeAdmin(s); err != nil {
			return err
		}
		title, _, err := acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		policy, _, err := downloadPolicyFor(s, title)
		if err != nil {
			return err
		}
		rows, next, err := upgradePage(s, title, query)
		if err != nil {
			return err
		}
		enabled, err := upgradeEnabled(s)
		if err != nil {
			return err
		}
		items := make([]upgradeItemView, 0, len(rows))
		for _, episode := range rows {
			item, err := a.itemDTO(s, title, episode)
			if err != nil {
				return err
			}
			items = append(items, item)
		}
		status := a.acquisition.downloaderStatus()
		downloader := jsjson.NewObject()
		label, _ := status.Get("label")
		ready, _ := status.Get("ready")
		downloader.Set("label", label)
		downloader.Set("ready", ready)
		out.Set("titleId", title["id"].JS())
		out.Set("titleName", title["name"].JS())
		out.Set("kind", title["kind"].JS())
		out.Set("automation", enabled)
		out.Set("configured", len(a.acquisition.missing()) == 0)
		out.Set("downloader", downloader)
		out.Set("acquisition", upgradeAcquisitionDTO(policy))
		out.Set("items", items)
		out.Set("nextCursor", next)
		return nil
	})
	return api.JSON(out), err
}

func upgradeState(row media.Row, states ...string) bool {
	state := scanText(row, "state")
	for _, allowed := range states {
		if state == allowed {
			return true
		}
	}
	return false
}
