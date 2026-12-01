package routes

import (
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

const (
	arrSetupSnapshotMoved     = "Seerr’s setup was read again since this was shown. Look at the current setup and try again."
	arrSetupLinkMoved         = "Seerr’s setup, the target’s configuration or its Seerr address aliases changed since this server was linked. Link it again."
	arrSetupSourceUnavailable = "Seerr is not connected, so a route reviewed from Seerr’s setup cannot be confirmed. Review it again, or confirm a route you choose yourself."
	arrSetupSourceMoved       = "The Seerr import configuration changed since this route was reviewed from Seerr’s setup. Review it again."
)

var arrSetupTables = []store.Table{
	{Name: "arr_setup_snapshots", Columns: []string{"id", "seerr_instance", "sha", "sanitized_json", "read_at"}},
	{Name: "arr_setup_links", Columns: []string{"app", "seerr_instance", "server_id", "snapshot_sha", "alias_revision", "target_revision"}},
	{Name: "arr_setup_reviews", Columns: []string{"id", "app", "digest", "native_digest", "source_revision", "state"}},
}

func (a *arrRoutes) setupRoutes() []api.Route {
	return []api.Route{
		{Method: http.MethodGet, Path: "manage/arr/setup", Tables: arrSetupTables, Handle: a.setupStatus},
		{Method: http.MethodPost, Path: "manage/arr/setup/refresh", Handle: a.refreshSetup},
		{Method: http.MethodPost, Path: "manage/arr/setup/link", Handle: a.linkSetup},
		{Method: http.MethodPost, Path: "manage/arr/setup/unlink", Handle: a.unlinkSetup},
		{Method: http.MethodPost, Path: "manage/arr/setup/review", Handle: a.reviewSetup},
	}
}

type arrSetupSnapshot struct {
	SHA           string `json:"sha"`
	Instance      string `json:"instance"`
	ReadAt        any    `json:"readAt"`
	Servers       any    `json:"servers"`
	OverrideRules any    `json:"overrideRules"`
}

func latestArrSnapshot(s *api.Scope, instance string) (*arrSetupSnapshot, error) {
	row, err := firstRow(s, "SELECT * FROM arr_setup_snapshots WHERE seerr_instance=? ORDER BY read_at DESC,rowid DESC LIMIT 1", instance)
	if err != nil || row == nil {
		return nil, err
	}
	raw, err := jsjson.Parse(scanText(row, "sanitized_json"))
	if err != nil {
		return nil, api.ErrUnproven
	}
	return &arrSetupSnapshot{scanText(row, "sha"), instance, row["read_at"].JS(), arrValue(raw, "servers"), arrValue(raw, "overrideRules")}, nil
}

func (s *arrSetupSnapshot) server(app string, id float64) (any, error) {
	if s != nil {
		servers, _ := s.Servers.([]any)
		for _, server := range servers {
			if arrText(server, "app") == app && arrValue(server, "serverId") == id {
				return server, nil
			}
		}
	}
	return nil, api.Fail(404, "Seerr’s current setup has no such server.")
}

func arrSetupLink(s *api.Scope, app, instance string, id float64) (media.Row, error) {
	return firstRow(s, "SELECT * FROM arr_setup_links WHERE app=? AND seerr_instance=? AND server_id=?", app, instance, id)
}

func (a *arrRoutes) setupLinkCurrent(row media.Row, snapshot *arrSetupSnapshot) bool {
	return snapshot != nil && snapshot.SHA == row["snapshot_sha"].JS() && slices.ContainsFunc(a.targets, func(t arrTarget) bool {
		return t.id == row["target_id"].JS() && t.revision == row["target_revision"].JS() && t.aliasRevision == row["alias_revision"].JS()
	})
}

type arrSetupDisclosure struct {
	Code string `json:"code"`
	Text string `json:"text"`
}

func arrSetupDisclosures(snapshot *arrSetupSnapshot) []arrSetupDisclosure {
	out := []arrSetupDisclosure{{"request-overrides-unknown", "Lantern never uses per-request server, quality profile, folder or tag choices from Seerr to choose a route, server, profile, folder or tags. For requests moved before Lantern kept them they are unknown; later moves show them on each held request as Seerr’s request record stood. Imported requests stay held."}}
	if snapshot == nil {
		return out
	}
	servers, _ := snapshot.Servers.([]any)
	for _, server := range servers {
		name, seriesType := arrText(server, "name"), arrText(server, "seriesType")
		if arrFlag(server, "is4k") {
			out = append(out, arrSetupDisclosure{"4k-not-represented", arrSetupFourK(name)})
		}
		if arrValue(server, "anime") != nil {
			out = append(out, arrSetupDisclosure{"anime-not-applied", fmt.Sprintf("Seerr’s anime defaults for “%s” are not applied: anime series are not routed until a reviewed classification exists for each title.", name)})
		}
		if arrText(server, "app") == "sonarr" && seriesType != "" && seriesType != "standard" {
			out = append(out, arrSetupDisclosure{"series-type-not-applied", fmt.Sprintf("Seerr adds series to “%s” as %s; Lantern routes only standard series and adds them as standard.", name, seriesType)})
		}
		if arrFlag(server, "tagRequests") {
			out = append(out, arrSetupDisclosure{"request-tags-not-created", fmt.Sprintf("Seerr tags each person’s requests on “%s”; Lantern does not create those tags.", name)})
		}
		if problem := arrText(server, "addressProblem"); problem != "" {
			out = append(out, arrSetupDisclosure{"address-not-kept", fmt.Sprintf("“%s”: %s", name, problem)})
		}
	}
	if snapshot.OverrideRules == nil {
		return append(out, arrSetupDisclosure{"override-rules-unread", "Seerr did not list its override rules; any it has are not represented."})
	}
	rules, _ := snapshot.OverrideRules.([]any)
	for _, rule := range rules {
		var conditions []string
		for _, value := range arrList(rule, "conditions") {
			conditions = append(conditions, api.JSString(value))
		}
		suffix := ""
		if len(conditions) != 0 {
			suffix = " (by " + strings.Join(conditions, ", ") + ")"
		}
		out = append(out, arrSetupDisclosure{"override-rule-not-represented", fmt.Sprintf("Seerr override rule %s%s is not represented: Lantern applies only the reviewed route’s defaults.", api.JSString(arrValue(rule, "id")), suffix)})
	}
	return out
}

func arrSetupFourK(name string) string {
	return fmt.Sprintf("Seerr’s 4K server “%s” is not represented: Lantern has no native 4K route, and 4K requests are never sent to a standard route.", name)
}

func arrCheckSetupServer(server any) error {
	if arrFlag(server, "is4k") {
		return api.Fail(409, arrSetupFourK(arrText(server, "name")))
	}
	if arrValue(server, "address") == nil {
		problem := arrText(server, "addressProblem")
		if problem == "" {
			problem = "Seerr’s address for this server was not kept."
		}
		return api.Fail(409, problem)
	}
	return nil
}

type arrSetupTargetView struct {
	ID        string           `json:"id"`
	App       string           `json:"app"`
	Addresses []arrAddressView `json:"seerrAddresses"`
}

type arrSetupLinkView struct {
	App            any  `json:"app"`
	ServerID       any  `json:"serverId"`
	TargetID       any  `json:"targetId"`
	SnapshotSHA    any  `json:"snapshotSha"`
	AliasRevision  any  `json:"aliasRevision"`
	TargetRevision any  `json:"targetRevision"`
	Fingerprint    any  `json:"fingerprint"`
	LinkedBy       any  `json:"linkedBy"`
	LinkedAt       any  `json:"linkedAt"`
	Current        bool `json:"current"`
}

type arrSetupStatusView struct {
	Configuration arrSetupConfiguration `json:"configuration"`
	Source        *jsjson.Object        `json:"source"`
	Snapshot      *arrSetupSnapshot     `json:"snapshot"`
	Targets       []arrSetupTargetView  `json:"targets"`
	Links         []arrSetupLinkView    `json:"links"`
	Reviews       []arrSetupReviewView  `json:"reviews"`
	Disclosures   []arrSetupDisclosure  `json:"disclosures"`
	HeldRequests  int                   `json:"heldRequests"`
}

func (a *arrRoutes) setupStatus(r *api.Request) (api.Response, error) {
	if err := arrAdminRate(r); err != nil {
		return api.Response{}, err
	}
	return a.setupResponse(r)
}

func (a *arrRoutes) setupResponse(r *api.Request) (api.Response, error) {
	var out arrSetupStatusView
	err := r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		var err error
		out, err = a.setupView(s)
		return err
	})
	return api.JSON(out), err
}

func (a *arrRoutes) setupView(s *api.Scope) (arrSetupStatusView, error) {
	status, config := arrSeerrConfiguration(a.env.SeerrImport)
	out := arrSetupStatusView{Configuration: status, Targets: []arrSetupTargetView{}, Links: []arrSetupLinkView{},
		Reviews: []arrSetupReviewView{}, Disclosures: arrSetupDisclosures(nil)}
	for _, target := range a.targets {
		aliases := make([]arrAddressView, 0, len(target.aliases))
		for _, address := range target.aliases {
			aliases = append(aliases, address.view())
		}
		out.Targets = append(out.Targets, arrSetupTargetView{target.id, target.app, aliases})
	}
	instance, state := config.instance, "connected"
	if instance == "" {
		row, err := firstRow(s, "SELECT seerr_instance FROM arr_setup_snapshots ORDER BY read_at DESC,rowid DESC LIMIT 1")
		if err != nil || row == nil {
			return out, err
		}
		instance, state = scanText(row, "seerr_instance"), "stored"
	}
	out.Source = jsjson.NewObject()
	out.Source.Set("instance", instance)
	out.Source.Set("state", state)
	var err error
	out.Snapshot, err = latestArrSnapshot(s, instance)
	if err != nil {
		return out, err
	}
	links, err := scanAll(s, "SELECT * FROM arr_setup_links WHERE seerr_instance=? ORDER BY app,server_id", instance)
	if err != nil {
		return out, err
	}
	for _, link := range links {
		out.Links = append(out.Links, arrSetupLinkView{
			link["app"].JS(), link["server_id"].JS(), link["target_id"].JS(), link["snapshot_sha"].JS(),
			link["alias_revision"].JS(), link["target_revision"].JS(), link["fingerprint"].JS(), link["actor"].JS(),
			link["linked_at"].JS(), a.setupLinkCurrent(link, out.Snapshot),
		})
	}
	reviews, err := scanAll(s, "SELECT * FROM arr_setup_reviews WHERE seerr_instance=? ORDER BY created_at DESC,rowid DESC LIMIT 20", instance)
	if err != nil {
		return out, err
	}
	for _, row := range reviews {
		view, err := arrSetupReviewOf(row)
		if err != nil {
			return out, err
		}
		out.Reviews = append(out.Reviews, view)
	}
	out.Disclosures = arrSetupDisclosures(out.Snapshot)
	if exists, err := tableExists(s, "request_import_holds"); err != nil || !exists {
		return out, err
	}
	err = s.QueryRow("SELECT COUNT(*) FROM request_import_holds WHERE instance_id=? AND allowed_at IS NULL", instance).Scan(&out.HeldRequests)
	return out, err
}

func readArrSetupInput(r *api.Request, fields ...api.Field) (*jsjson.Object, error) {
	if err := arrAdminRate(r); err != nil {
		return nil, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return nil, err
	}
	body, err := api.StrictShape(raw, fields...)
	if err != nil {
		return nil, api.Fail(400, "This request is not valid.")
	}
	if err := r.Read(metadataAdministrator); err != nil {
		return nil, err
	}
	return body, nil
}

func (a *arrRoutes) refreshSetup(r *api.Request) (api.Response, error) {
	if _, err := readArrSetupInput(r); err != nil {
		return api.Response{}, err
	}
	config, err := a.seerrReady()
	if err != nil {
		return api.Response{}, err
	}
	settings, err := a.seerrArrSettings(r.Context(), config)
	if err != nil {
		return api.Response{}, err
	}
	data, err := jsjson.Marshal(settings)
	if err != nil {
		return api.Response{}, err
	}
	sha := settings.sha(config.instance)
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO arr_setup_snapshots (id,seerr_instance,sha,sanitized_json,read_by,read_at) VALUES (?,?,?,?,?,?)",
			newID(), config.instance, sha, string(data), w.Profile.ID, w.Now()); err != nil {
			return err
		}
		_, err := w.Exec(`DELETE FROM arr_setup_snapshots WHERE seerr_instance=? AND id NOT IN
			(SELECT id FROM arr_setup_snapshots WHERE seerr_instance=? ORDER BY read_at DESC,rowid DESC LIMIT 20)`, config.instance, config.instance)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return a.setupResponse(r)
}

var (
	arrSetupApp      = arrField("app", api.OneOf("radarr", "sonarr"))
	arrSetupServerID = arrField("serverId", arrInputInt)
	arrSetupSHA      = api.Text(api.Matches(regexp.MustCompile(`^[a-f0-9]{64}$`)))
)

func arrSetupTargetKind(server any, target arrTarget) error {
	app := arrText(server, "app")
	if app == target.app {
		return nil
	}
	name := arrTarget{app: app}.name()
	return api.Fail(409, fmt.Sprintf("This Seerr server is a %s server and target “%s” is not.", name, target.id))
}

func arrSetupConsistency(server any, target arrTarget, observation arrObservation) []string {
	problems := []string{}
	address := arrValue(server, "address")
	_, own, _ := arrBaseAddress(target.base.String())
	reported := arrAddress{arrText(address, "scheme"), arrText(address, "host"), arrText(address, "basePath"), int(arrNumber(address, "port"))}
	if address == nil || reported != own && !slices.Contains(target.aliases, reported) {
		problems = append(problems, fmt.Sprintf("Seerr’s address for this server is not target “%s”’s address or one of the Seerr addresses configured for it.", target.id))
	}
	profileID := arrNumber(server, "qualityProfileId")
	profile := slices.IndexFunc(observation.facts.QualityProfiles, func(p arrQualityProfile) bool { return p.ID == profileID })
	if profile < 0 {
		problems = append(problems, fmt.Sprintf("Seerr’s default quality profile %s does not exist on the target.", api.JSString(profileID)))
	} else if name := arrText(server, "qualityProfileName"); observation.facts.QualityProfiles[profile].Name != name {
		problems = append(problems, fmt.Sprintf("Seerr’s default quality profile %s is called “%s” in Seerr and “%s” on the target.", api.JSString(profileID), name, observation.facts.QualityProfiles[profile].Name))
	}
	if !slices.ContainsFunc(observation.facts.RootFolders, func(root arrObservedRoot) bool { return root.Path == arrText(server, "rootFolderPath") }) {
		problems = append(problems, "Seerr’s default root folder is not a root folder the target reports.")
	}
	var missing []string
	for _, id := range arrList(server, "tags") {
		if !slices.ContainsFunc(observation.facts.Tags, func(tag any) bool { return arrValue(tag, "id") == id }) {
			missing = append(missing, api.JSString(id))
		}
	}
	if len(missing) > 0 {
		problems = append(problems, fmt.Sprintf("Seerr’s default tags %s do not exist on the target.", strings.Join(missing, ", ")))
	}
	return problems
}

func staleArrReviews(w *api.Writing, app, instance string, id float64) error {
	_, err := w.Exec("UPDATE arr_setup_reviews SET state='stale',updated_at=? WHERE app=? AND seerr_instance=? AND server_id=? AND state='pending'",
		w.Now(), app, instance, id)
	return err
}

func (a *arrRoutes) linkSetup(r *api.Request) (api.Response, error) {
	body, err := readArrSetupInput(r, arrSetupApp, arrSetupServerID,
		arrField("targetId", api.Text(api.Matches(arrTargetID))), arrField("snapshotSha", arrSetupSHA))
	if err != nil {
		return api.Response{}, err
	}
	config, err := a.seerrReady()
	if err != nil {
		return api.Response{}, err
	}
	app, id := arrText(body, "app"), arrNumber(body, "serverId")
	sha := arrText(body, "snapshotSha")
	var server any
	err = r.Read(func(s *api.Scope) error {
		snapshot, err := latestArrSnapshot(s, config.instance)
		if err != nil {
			return err
		}
		if snapshot == nil || snapshot.SHA != sha {
			return api.Fail(409, arrSetupSnapshotMoved)
		}
		server, err = snapshot.server(app, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if err := arrCheckSetupServer(server); err != nil {
		return api.Response{}, err
	}
	target, err := configuredArrTarget(a.targets, a.problems, arrText(body, "targetId"))
	if err != nil {
		return api.Response{}, err
	}
	if err := arrSetupTargetKind(server, target); err != nil {
		return api.Response{}, err
	}
	observation, err := a.adminObservation(r, target.id, app == "sonarr")
	if err != nil {
		return api.Response{}, err
	}
	if problems := arrSetupConsistency(server, target, observation); len(problems) > 0 {
		return api.Response{}, api.Fail(409, "Lantern did not link this server. "+strings.Join(problems, " "))
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		snapshot, err := latestArrSnapshot(&w.Scope, config.instance)
		if err != nil {
			return err
		}
		if snapshot == nil || snapshot.SHA != sha {
			return api.Fail(409, arrSetupSnapshotMoved)
		}
		_, err = w.Exec(`INSERT INTO arr_setup_links (app,seerr_instance,server_id,target_id,snapshot_sha,alias_revision,target_revision,fingerprint,actor,linked_at)
			VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(app,seerr_instance,server_id) DO UPDATE SET target_id=excluded.target_id,
			snapshot_sha=excluded.snapshot_sha,alias_revision=excluded.alias_revision,target_revision=excluded.target_revision,
			fingerprint=excluded.fingerprint,actor=excluded.actor,linked_at=excluded.linked_at`, app, config.instance, id,
			target.id, sha, target.aliasRevision, target.revision, observation.fingerprint, w.Profile.ID, w.Now())
		if err != nil {
			return err
		}
		return staleArrReviews(w, app, config.instance, id)
	})
	if err != nil {
		return api.Response{}, err
	}
	return a.setupResponse(r)
}

func (a *arrRoutes) unlinkSetup(r *api.Request) (api.Response, error) {
	body, err := readArrSetupInput(r, arrSetupApp, arrSetupServerID)
	if err != nil {
		return api.Response{}, err
	}
	config, err := a.seerrReady()
	if err != nil {
		return api.Response{}, err
	}
	app, id := arrText(body, "app"), arrNumber(body, "serverId")
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM arr_setup_links WHERE app=? AND seerr_instance=? AND server_id=?", app, config.instance, id); err != nil {
			return err
		}
		return staleArrReviews(w, app, config.instance, id)
	})
	if err != nil {
		return api.Response{}, err
	}
	return a.setupResponse(r)
}
