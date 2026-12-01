package routes

import (
	"io"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const AcquisitionUpgradesGroup = "acquisition-upgrades"
const upgradePrefix = "manage/acquisition-upgrades"
const upgradeInputError = "Check the fields and try again."

type upgradeRoutes struct {
	acquisition *acquisitionRoutes
	cursor      string
}

var upgradeTables = []store.Table{
	{Name: "acquisition_upgrade_policies", Columns: []string{"id", "intent", "binding", "signature", "state", "revision"}},
	{Name: "acquisition_upgrade_attempts", Columns: []string{"id", "job_id", "state", "incoming", "excluded"}},
	{Name: "acquisition_upgrade_reviews", Columns: []string{"id", "digest", "body", "confirmed_at"}},
	{Name: "acquisition_upgrade_events", Columns: []string{"id", "details"}},
	{Name: "acquisition_upgrade_destinations", Columns: []string{"job_id", "attempt_id", "local_path", "client_path", "device", "inode"}},
	{Name: "media_default_promotions", Columns: []string{"id", "episode_id", "from_file_id", "to_file_id"}},
	{Name: "media_default_resume_associations", Columns: []string{"promotion_id", "activity_order"}},
}

func (a *upgradeRoutes) routes() []api.Route {
	return []api.Route{
		{Group: AcquisitionUpgradesGroup, Method: "*", Path: upgradePrefix + "/*",
			StartupOnly: true, NotReady: "reviewed acquisition upgrades await independent review", Tables: upgradeTables, Handle: a.http},
	}
}

func requireUpgradeAdmin(s *api.Scope) error {
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, "Demo profiles cannot manage upgrades. Use a native administrator account.")
	}
	return s.RequireAcquisitionAdministrator()
}

func (a *upgradeRoutes) Destination(s *api.Scope, id string) (*AcquisitionUpgradeDestination, error) {
	found, err := tableExists(s, "acquisition_upgrade_destinations")
	if err != nil || !found {
		return nil, err
	}
	row, err := firstRow(s, "SELECT local_path,client_path,device,inode FROM acquisition_upgrade_destinations WHERE job_id=?", id)
	if err != nil || row == nil {
		return nil, err
	}
	return &AcquisitionUpgradeDestination{scanText(row, "local_path"), scanText(row, "client_path"), scanText(row, "device"), scanText(row, "inode")}, nil
}

func (a *upgradeRoutes) Refusal(s *api.Scope, id string) (*string, error) {
	found, err := tableExists(s, "acquisition_upgrade_attempts")
	if err != nil || !found {
		return nil, err
	}
	row, err := firstRow(s, "SELECT message FROM acquisition_upgrade_attempts WHERE job_id=? AND state='refused' LIMIT 1", id)
	if err != nil || row == nil || row["message"].IsNull() {
		return nil, err
	}
	message := scanText(row, "message")
	return &message, nil
}

func upgradePath(raw string) ([]string, error) {
	var parts []string
	for part := range strings.SplitSeq(raw, "/") {
		if part == "" {
			continue
		}
		text, err := url.PathUnescape(part)
		if err != nil || !utf8.ValidString(text) || len(jsstring.Units(text)) > 100 || strings.ContainsFunc(text, func(r rune) bool { return r < 32 }) {
			return nil, api.Fail(404, "Unknown upgrade endpoint.")
		}
		parts = append(parts, text)
	}
	return parts, nil
}

func upgradeQuery(r *api.Request, status bool) (url.Values, error) {
	query := make(url.Values)
	size := 0
	unknown := false
	for _, pair := range r.SearchPairs() {
		key, value := pair[0], pair[1]
		query.Add(key, value)
		size += len(acquisitionForm(key)) + 1 + len(acquisitionForm(value)) + 1
		if key != "profile" && !(status && (key == "cursor" || key == "limit")) {
			unknown = true
		}
	}
	if size > 513 {
		return nil, api.Fail(400, "The query is too long.")
	}
	if unknown {
		return nil, api.Fail(400, "Unknown query field.")
	}
	return query, nil
}

func (a *upgradeRoutes) http(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	if method == http.MethodGet {
		if err := r.RateLimit("acquisition-upgrades:read:"+r.Device, 60); err != nil {
			return api.Response{}, err
		}
	} else if err := r.RateLimit("acquisition-upgrades:write:"+r.Device, 20); err != nil {
		return api.Response{}, err
	}
	raw := strings.TrimPrefix(nodepath.Pathname(r.HTTP), "/api/"+upgradePrefix)
	parts, err := upgradePath(raw)
	if err != nil {
		return api.Response{}, err
	}
	query, err := upgradeQuery(r, method == http.MethodGet && len(parts) > 0 && parts[0] == "titles")
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(requireUpgradeAdmin); err != nil {
		return api.Response{}, err
	}
	response, err := a.routeHTTP(r, parts, query)
	response.CacheControl = "private, no-store"
	return response, err
}

func (a *upgradeRoutes) routeHTTP(r *api.Request, parts []string, query url.Values) (api.Response, error) {
	if r.HTTP.Method == http.MethodGet && len(parts) == 2 && parts[0] == "titles" {
		return a.status(r, parts[1], query)
	}
	if r.HTTP.Method == http.MethodPost {
		if len(parts) == 1 && parts[0] == "reviews" {
			return a.review(r)
		}
		if len(parts) == 3 && jobID.MatchString(parts[1]) {
			switch parts[0] + "/" + parts[2] {
			case "reviews/confirm":
				return a.confirm(r, parts[1])
			case "reviews/cancel":
				return a.cancel(r, parts[1])
			case "policies/pause", "policies/disable":
				return a.changePolicy(r, parts[1], parts[2])
			case "attempts/reconcile":
				return a.reconcile(r, parts[1])
			}
		}
	}
	return api.Response{}, api.Fail(404, "Unknown upgrade endpoint.")
}

func upgradeBody(r *api.Request, spec ...api.Field) (fields, error) {
	const max = 8192
	if r.HTTP.ContentLength > max {
		return fields{}, api.Fail(413, "Request too large.")
	}
	raw, err := io.ReadAll(io.LimitReader(r.HTTP.Body, max+1))
	if err != nil {
		return fields{}, err
	}
	if len(raw) > max {
		return fields{}, api.Fail(413, "Request too large.")
	}
	if !utf8.Valid(raw) {
		return fields{}, api.Fail(400, "Send the request as UTF-8 JSON.")
	}
	text := strings.TrimPrefix(string(raw), "\ufeff")
	if text == "" {
		text = "{}"
	}
	parsed, err := jsjson.Parse(text)
	if err != nil {
		return fields{}, api.Fail(400, upgradeInputError)
	}
	result, err := api.StrictShape(parsed, spec...)
	if err != nil {
		return fields{}, api.Fail(400, upgradeInputError)
	}
	return fields{result}, nil
}

func upgradePolicyRow(s *api.Scope, title, item string) (media.Row, error) {
	return firstRow(s, "SELECT * FROM acquisition_upgrade_policies WHERE title_id=? AND item_id=?", title, item)
}

func upgradeAttemptRow(s *api.Scope, policy any) (media.Row, error) {
	return firstRow(s, "SELECT * FROM acquisition_upgrade_attempts WHERE policy_id=? ORDER BY policy_revision DESC LIMIT 1", policy)
}

func upgradeEnabled(s *api.Scope) (bool, error) {
	row, err := firstRow(s, "SELECT value FROM settings WHERE key='automation'")
	if err != nil || row == nil {
		return false, err
	}
	value, _ := jsjson.Parse(scanText(row, "value"))
	obj, ok := value.(*jsjson.Object)
	if !ok {
		return false, nil
	}
	enabled, _ := obj.Get("acquisition")
	return enabled == true, nil
}
