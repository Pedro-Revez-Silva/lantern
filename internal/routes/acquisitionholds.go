package routes

import (
	"math"
	"net/http"
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	holdRouteReadable   = "Seerr’s request record has route details for this request (shown above). Lantern will look using its own settings, not those details."
	holdRouteUnreadable = "Some of Seerr’s route details for this request could not be read, so they can’t be shown. Lantern will look using its own settings."
	holdRouteMixed      = "Seerr’s request record has route details for this request (shown above), and some could not be read. Lantern will look using its own settings, not those details."
	holdRouteChanged    = "Seerr’s route details for this request changed. Review them again."
	holdFourK           = "This was asked for in 4K. Lantern will look using the title’s own quality settings, which allow lower than 4K."
)

const heldAcquisitionSelect = ` FROM request_import_holds h
	JOIN interests i ON i.id=h.interest_id JOIN request_decisions d ON d.interest_id=h.interest_id
	JOIN titles t ON t.id=i.title_id JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id
	WHERE h.allowed_at IS NULL AND ` + liveImportHold

const heldAcquisitionColumns = `SELECT h.*,i.profile_id,i.title_id,d.seasons current_seasons,d.state current_state,
	t.name title_name,t.age_rating,t.kind,p.name profile_name,a.name account_name,a.request_limit`

var importHoldDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)
var importHoldHeight = regexp.MustCompile(`^[+-]?\d+`)

type ImportedRequestHold struct {
	InterestID, InstanceID, MigrationID string
	Quality                             string
	SourceStatuses                      []string
	CreatedAt                           int64
}

func RecordImportedRequestHold(w *api.Writing, hold ImportedRequestHold) error {
	row, err := firstRow(w, `SELECT i.requested_at,d.state,d.seasons,d.reviewed_by,d.updated_at
		FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.id=?`, hold.InterestID)
	if err != nil {
		return err
	}
	if row == nil {
		return api.Fail(409, "The imported request is incomplete.")
	}
	statuses, err := jsjson.Marshal(hold.SourceStatuses)
	if err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO request_import_holds (
		interest_id,source,instance_id,migration_id,requested_at,decision_state,decision_seasons,
		decision_reviewed_by,decision_updated_at,quality,source_statuses,created_at)
		VALUES (?,'seerr',?,?,?,?,?,?,?,?,?,?)`, hold.InterestID, hold.InstanceID, hold.MigrationID,
		row["requested_at"].JS(), row["state"].JS(), row["seasons"].JS(), row["reviewed_by"].JS(),
		row["updated_at"].JS(), hold.Quality, string(statuses), hold.CreatedAt)
	return err
}

type AcquisitionHoldSummary struct {
	Held       int `json:"held"`
	Allowed    int `json:"allowed"`
	Superseded int `json:"superseded"`
}

func ImportedRequestHoldSummary(s *api.Scope) (AcquisitionHoldSummary, error) {
	out := AcquisitionHoldSummary{}
	err := s.QueryRow(`SELECT
		COUNT(CASE WHEN h.allowed_at IS NULL AND `+liveImportHold+` THEN 1 END),
		COUNT(CASE WHEN h.allowed_at IS NOT NULL THEN 1 END),
		COUNT(CASE WHEN h.allowed_at IS NULL AND COALESCE((`+liveImportHold+`),0)=0 THEN 1 END)
		FROM request_import_holds h LEFT JOIN interests i ON i.id=h.interest_id
		LEFT JOIN request_decisions d ON d.interest_id=h.interest_id`).Scan(&out.Held, &out.Allowed, &out.Superseded)
	return out, err
}

type heldRouteDisclosure struct {
	view       *jsjson.Object
	digest     string
	required   bool
	refusal    string
	requestIDs []string
}

func describeHeldRoutes(s *api.Scope, hold media.Row) (heldRouteDisclosure, error) {
	out := heldRouteDisclosure{requestIDs: []string{}}
	rows, err := scanAll(s, `SELECT instance_id,source_request_id,migration_id,source_updated_at,fingerprint,route,route_state,route_version,route_digest
		FROM seerr_request_imports WHERE interest_id=? ORDER BY instance_id,CAST(source_request_id AS INTEGER)`, hold["interest_id"].JS())
	if err != nil {
		return out, err
	}
	views, details := []*jsjson.Object{}, []*jsjson.Object{}
	readable, unreadable := false, false
	for _, row := range rows {
		var raw any
		var facts *jsjson.Object
		state := scanText(row, "route_state")
		required := state == "recorded" || state == "malformed"
		out.required = out.required || required
		if row["route"].Truthy() {
			raw, err = jsjson.Parse(scanText(row, "route"))
			if err != nil {
				return out, api.ErrUnproven
			}
			facts = jsjson.NewObject()
			for _, field := range []string{"serverId", "profileId", "rootFolder", "languageProfileId", "tags"} {
				stored := vod.Optional(vod.Optional(raw, "fields"), field)
				kind := downloaderValue(stored, "f")
				if kind == "" {
					return out, api.ErrUnproven
				}
				fact := jsjson.NewObject()
				fact.Set("fact", kind)
				if kind == "value" {
					fact.Set("value", vod.Optional(stored, "v"))
				}
				if required {
					readable = readable || kind == "value"
					unreadable = unreadable || kind == "unreadable"
				}
				facts.Set(field, fact)
			}
		} else if required {
			return out, api.ErrUnproven
		}
		instance, request := api.JSString(row["instance_id"].JS()), api.JSString(row["source_request_id"].JS())
		view := jsjson.NewObject()
		view.Set("instanceId", instance)
		view.Set("sourceRequestId", request)
		view.Set("asOf", row["source_updated_at"].JS())
		if raw == nil {
			view.Set("state", "not-recorded")
			view.Set("version", nil)
		} else {
			view.Set("state", row["route_state"].JS())
			view.Set("version", row["route_version"].JS())
		}
		view.Set("fields", facts)
		views = append(views, view)
		entry := jsjson.NewObject()
		entry.Set("instanceId", instance)
		entry.Set("sourceRequestId", request)
		for _, field := range []struct{ name, column string }{
			{"migrationId", "migration_id"}, {"sourceUpdatedAt", "source_updated_at"}, {"fingerprint", "fingerprint"},
			{"routeVersion", "route_version"}, {"routeState", "route_state"}, {"routeDigest", "route_digest"},
		} {
			entry.Set(field.name, row[field.column].JS())
		}
		entry.Set("route", raw)
		details = append(details, entry)
	}
	out.view = jsjson.NewObject()
	out.view.Set("origins", views)
	ack := jsjson.NewObject()
	ack.Set("required", out.required)
	if out.required {
		snapshot := jsjson.NewObject()
		snapshot.Set("interestId", hold["interest_id"].JS())
		snapshot.Set("instanceId", hold["instance_id"].JS())
		snapshot.Set("migrationId", hold["migration_id"].JS())
		snapshot.Set("createdAt", hold["created_at"].JS())
		data := jsjson.NewObject()
		data.Set("v", 1)
		data.Set("hold", snapshot)
		data.Set("origins", details)
		raw, err := jsjson.Marshal(data)
		if err != nil {
			return out, err
		}
		out.digest = digestText(string(raw))
		switch {
		case readable && unreadable:
			out.refusal = holdRouteMixed
		case readable:
			out.refusal = holdRouteReadable
		default:
			out.refusal = holdRouteUnreadable
		}
	}
	ack.Set("digest", downloadNullable(out.digest))
	out.view.Set("acknowledgement", ack)
	ids, err := scanAll(s, "SELECT source_request_id FROM seerr_request_imports WHERE interest_id=? ORDER BY CAST(source_request_id AS INTEGER)", hold["interest_id"].JS())
	if err != nil {
		return out, err
	}
	for _, row := range ids {
		out.requestIDs = append(out.requestIDs, api.JSString(row["source_request_id"].JS()))
	}
	return out, nil
}

func holdProfile(s *api.Scope, id string) (api.Profile, bool, error) {
	var row api.ProfileRow
	found, err := present(s.QueryRow("SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND p.disabled=0 AND a.disabled=0", id))
	if err != nil || !found {
		return api.Profile{}, found, err
	}
	err = s.QueryRow("SELECT "+api.ProfileColumns+" FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?", id).Scan(row.Targets()...)
	return row.DTO(), true, err
}

func holdEligibility(s *api.Scope, row media.Row, ackQuality bool) (api.Profile, string, error) {
	switch scanText(row, "current_state") {
	case "pending":
		return api.Profile{}, "This request is waiting for approval. Approving it in Requests lets Lantern look for it.", nil
	case "declined":
		return api.Profile{}, "This request was declined. Approving it in Requests lets Lantern look for it.", nil
	}
	profile, live, err := holdProfile(s, scanText(row, "profile_id"))
	if err != nil {
		return profile, "", err
	}
	if !live {
		return profile, "This person’s profile is turned off.", nil
	}
	if !profile.CanRequest {
		return profile, "This person’s profile can’t make requests.", nil
	}
	scoped := s.As(profile)
	if !scoped.AgeAllows(row["age_rating"]) {
		return profile, "This title is not classified for this person’s age limit.", nil
	}
	allowed, err := scoped.LibraryAllows(row["title_id"].JS())
	if err != nil {
		return profile, "", err
	}
	if !allowed {
		return profile, "This title is outside the libraries this person can use.", nil
	}
	if scanText(row, "quality") == "4k" && !ackQuality {
		policy, err := firstRow(s, "SELECT min_height FROM acquisition_policies WHERE title_id=?", row["title_id"].JS())
		if err != nil {
			return profile, "", err
		}
		if api.Number(policy["min_height"].JS()) < 2160 {
			return profile, holdFourK, nil
		}
	}
	return profile, "", nil
}

func releaseHeldAcquisition(w *api.Writing, hold media.Row, accountID string) error {
	recent, err := recentRequestTitles(&w.Scope, accountID)
	if err != nil {
		return err
	}
	if float64(len(recent)) >= api.Number(hold["request_limit"].JS()) &&
		!slices.ContainsFunc(recent, func(title recentTitle) bool { return title.titleID == scanText(hold, "title_id") }) {
		return api.Fail(429, "This household has reached its daily request allowance. Try again tomorrow.")
	}
	_, err = w.Exec("UPDATE request_import_holds SET allowed_at=?,allowed_by=? WHERE interest_id=? AND allowed_at IS NULL",
		w.Now(), w.Profile.ID, hold["interest_id"].JS())
	return err
}

func releaseAcquisitionHoldOnApproval(w *api.Writing, id string) error {
	exists, err := tableExists(&w.Scope, importHoldsPending)
	if err != nil || !exists {
		return err
	}
	hold, err := firstRow(w, heldAcquisitionColumns+heldAcquisitionSelect+" AND h.interest_id=?", id)
	if err != nil || hold == nil {
		return err
	}
	profile, blocked, err := holdEligibility(&w.Scope, hold, false)
	if err != nil || blocked != "" {
		return err
	}
	route, err := describeHeldRoutes(&w.Scope, hold)
	if err != nil || route.required {
		return err
	}
	return releaseHeldAcquisition(w, hold, profile.AccountID)
}

func (a *acquisitionRoutes) allowHold(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("seerr-migration:write:"+r.Device, 600); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, []api.Field{
		{Name: "acknowledgeQuality", Check: api.Boolean(), Optional: true},
		{Name: "acknowledgeRoute", Check: api.Boolean(), Optional: true},
		{Name: "routeDigest", Check: api.Text(api.Matches(importHoldDigest)), Optional: true},
	})
	if err != nil {
		return api.Response{}, err
	}
	id := r.Param("interest")
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		if !jobID.MatchString(id) {
			return api.Fail(404, "This request is not available.")
		}
		row, err := firstRow(w, heldAcquisitionColumns+heldAcquisitionSelect+" AND h.interest_id=?", id)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(409, "This request is no longer on hold. Refresh to see its current state.")
		}
		profile, blocked, err := holdEligibility(&w.Scope, row, input.flag("acknowledgeQuality"))
		if err != nil {
			return err
		}
		if blocked != "" {
			return api.Fail(409, blocked)
		}
		route, err := describeHeldRoutes(&w.Scope, row)
		if err != nil {
			return err
		}
		if route.required {
			if !input.flag("acknowledgeRoute") {
				return api.Fail(409, route.refusal)
			}
			if input.text("routeDigest") != route.digest {
				return api.Fail(409, holdRouteChanged)
			}
		}
		return releaseHeldAcquisition(w, row, profile.AccountID)
	})
	if err != nil {
		return api.Response{}, err
	}
	var out *requestHold
	err = r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		var err error
		out, err = requestImportHold(s, id)
		return err
	})
	response := api.JSON(struct {
		Hold *requestHold `json:"hold"`
	}{out})
	response.CacheControl = "private, no-store"
	return response, err
}

func (a *acquisitionRoutes) listHolds(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("seerr-migration:read:"+r.Device, 240); err != nil {
		return api.Response{}, err
	}
	out := struct {
		Items  []*jsjson.Object `json:"items"`
		Total  int              `json:"total"`
		Offset int              `json:"offset"`
	}{Items: []*jsjson.Object{}}
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		raw, _ := r.SearchParam("offset")
		n := api.Number(raw)
		if math.IsNaN(n) || n < 0 || n > 100000 || math.Trunc(n) != n {
			return api.Fail(http.StatusBadRequest, "Choose a valid page.")
		}
		out.Offset = int(n)
		if err := s.QueryRow("SELECT COUNT(*)" + heldAcquisitionSelect).Scan(&out.Total); err != nil {
			return err
		}
		rows, err := scanAll(s, heldAcquisitionColumns+heldAcquisitionSelect+" ORDER BY h.requested_at,h.interest_id LIMIT 100 OFFSET ?", out.Offset)
		if err != nil {
			return err
		}
		model, err := catalogue.NewModel(s, a.env.Media)
		if err != nil {
			return err
		}
		for _, row := range rows {
			item, err := heldAcquisitionView(s, model, row)
			if err != nil {
				return err
			}
			out.Items = append(out.Items, item)
		}
		return nil
	})
	response := api.JSON(out)
	response.CacheControl = "private, no-store"
	return response, err
}

func heldAcquisitionView(s *api.Scope, model *catalogue.Model, row media.Row) (*jsjson.Object, error) {
	id := scanText(row, "title_id")
	seasons, err := downloadSeasons(scanText(row, "current_seasons"))
	if err != nil {
		return nil, err
	}
	titleRow, err := firstRow(s, "SELECT * FROM titles WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	title, err := model.Title(titleRow)
	if err != nil {
		return nil, err
	}
	_, blocked, err := holdEligibility(s, row, false)
	if err != nil {
		return nil, err
	}
	route, err := describeHeldRoutes(s, row)
	if err != nil {
		return nil, err
	}
	if blocked == "" {
		blocked = route.refusal
	}
	available, err := heldFourK(s, model.Media(), id, scanText(row, "kind"), seasons)
	if err != nil {
		return nil, err
	}
	statuses, err := jsjson.Parse(scanText(row, "source_statuses"))
	if err != nil {
		return nil, api.ErrUnproven
	}
	out := jsjson.NewObject()
	for _, field := range []struct{ name, column string }{
		{"interestId", "interest_id"}, {"titleId", "title_id"}, {"titleName", "title_name"}, {"profileName", "profile_name"},
		{"householdName", "account_name"}, {"decision", "current_state"}, {"quality", "quality"},
	} {
		out.Set(field.name, row[field.column].JS())
	}
	out.Set("seasons", acquisitionSeasons(seasons))
	out.Set("sourceStatuses", statuses)
	out.Set("sourceRequestIds", route.requestIDs)
	out.Set("requestedAt", row["requested_at"].JS())
	out.Set("availability", title.ScopeAvailability(seasonJSONValues(seasons)))
	out.Set("fourKAvailable", available)
	out.Set("canAllow", blocked == "" || blocked == holdFourK || blocked == route.refusal)
	out.Set("allowBlocked", downloadNullable(blocked))
	out.Set("seerrRoutes", route.view)
	return out, nil
}

func heldFourK(s *api.Scope, resolve *media.Resolver, titleID, kind string, seasons []int) (bool, error) {
	rows, err := scanAll(s, `SELECT path,resolution,episode_id FROM files WHERE title_id=? AND present=1`, titleID)
	if err != nil {
		return false, err
	}
	covered := map[string]bool{}
	for _, row := range rows {
		height := importHoldHeight.FindString(jsstring.TrimStart(scanText(row, "resolution")))
		if api.Number(height) >= 2160 && resolve.Readable(scanText(row, "path")) {
			covered[scanText(row, "episode_id")] = true
		}
	}
	if kind != "series" {
		return len(covered) > 0, nil
	}
	episodes, err := scanAll(s, "SELECT id,season FROM episodes WHERE title_id=?", titleID)
	if err != nil {
		return false, err
	}
	n := 0
	for _, row := range episodes {
		if seasons == nil || slices.Contains(seasons, int(api.Number(row["season"].JS()))) {
			if !covered[scanText(row, "id")] {
				return false, nil
			}
			n++
		}
	}
	return n > 0, nil
}
