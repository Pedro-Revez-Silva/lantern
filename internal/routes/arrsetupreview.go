package routes

import (
	"fmt"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type arrSetupReviewView struct {
	ID          any `json:"id"`
	App         any `json:"app"`
	ServerID    any `json:"serverId"`
	TargetID    any `json:"targetId"`
	State       any `json:"state"`
	Digest      any `json:"digest"`
	Translation any `json:"translation"`
	Refusal     any `json:"refusal"`
	Semantics   any `json:"semantics"`
	Options     any `json:"options"`
	CreatedAt   any `json:"createdAt"`
}

func arrSetupReviewOf(row media.Row) (arrSetupReviewView, error) {
	out := arrSetupReviewView{
		ID: row["id"].JS(), App: row["app"].JS(), ServerID: row["server_id"].JS(),
		TargetID: row["target_id"].JS(), State: row["state"].JS(), Refusal: row["refusal"].JS(), CreatedAt: row["created_at"].JS(),
	}
	if out.State == "pending" {
		out.Digest = row["digest"].JS()
	}
	for i, field := range []string{"translation", "semantics", "options"} {
		data, err := jsjson.Parse(scanText(row, field))
		if err != nil {
			return out, api.ErrUnproven
		}
		switch i {
		case 0:
			out.Translation = data
		case 1:
			out.Semantics = data
		case 2:
			out.Options = data
		}
	}
	return out, nil
}

type arrSetupOptionView struct {
	Kind     string `json:"kind"`
	Value    string `json:"value"`
	Label    string `json:"label"`
	Eligible bool   `json:"eligible"`
	Reason   any    `json:"reason"`
}

func arrSetupProposal(server any, targetID string, choice any) (*jsjson.Object, string) {
	out := jsjson.NewObject()
	out.Set("targetId", targetID)
	out.Set("tier", "standard")
	for _, key := range []string{"qualityProfileId", "rootFolderPath", "tags"} {
		value := arrValue(choice, key)
		if value == nil {
			value = arrValue(server, key)
		}
		out.Set(key, value)
	}
	audio := arrValue(choice, "audio")
	if audio == nil {
		audio = jsjson.NewObject()
	}
	if arrText(server, "app") == "sonarr" {
		out.Set("kind", "series")
		folders := arrValue(server, "seasonFolder")
		if folders == nil {
			folders = true
		}
		out.Set("seasonFolder", folders)
		out.Set("searchMissing", arrFlag(server, "searchOnAdd"))
		original := arrValue(audio, "original")
		audio := jsjson.NewObject()
		if arrValue(original, "customFormatId") != nil {
			audio.Set("original", original)
		}
		out.Set("audio", audio)
		return out, ""
	}
	out.Set("kind", "movie")
	minimum := arrText(server, "minimumAvailability")
	var refusal string
	if !slices.Contains([]string{"announced", "inCinemas", "released"}, minimum) {
		minimum = "released"
		refusal = "Seerr’s minimum availability for this server is not one Lantern supports, so its defaults cannot be reused."
	}
	out.Set("minimumAvailability", minimum)
	out.Set("searchOnAdd", arrFlag(server, "searchOnAdd"))
	out.Set("audio", audio)
	return out, refusal
}

func (a *arrRoutes) trySetupTranslation(observation arrObservation, translation *jsjson.Object) (arrTranslationReview, string, error) {
	if count := len(arrList(translation, "tags")); count > 20 {
		return arrTranslationReview{}, fmt.Sprintf("This proposal has %d tags, and a route can carry at most 20. Reduce the default tags for this server in Seerr, or review a route directly.", count), nil
	}
	review, err := a.reviewTranslation(observation, translation)
	if arrIsConflict(err) {
		return review, sourceMessage(err, ""), nil
	}
	return review, "", err
}

func (a *arrRoutes) setupOptions(observation arrObservation, proposed *jsjson.Object) ([]arrSetupOptionView, error) {
	out := []arrSetupOptionView{}
	try := func(kind, key, label string, value any) error {
		translation := jsjson.NewObject()
		jsjson.Spread(translation, proposed)
		translation.Set(key, value)
		_, reason, err := a.trySetupTranslation(observation, translation)
		if err != nil {
			return err
		}
		out = append(out, arrSetupOptionView{kind, api.JSString(value), label, reason == "", downloadNullable(reason)})
		return nil
	}
	for _, profile := range observation.facts.QualityProfiles {
		if err := try("qualityProfile", "qualityProfileId", profile.Name, profile.ID); err != nil {
			return nil, err
		}
	}
	for _, root := range observation.facts.RootFolders {
		if err := try("rootFolder", "rootFolderPath", root.Path, root.Path); err != nil {
			return nil, err
		}
	}
	return out, nil
}

func (a *arrRoutes) reviewSetup(r *api.Request) (api.Response, error) {
	body, err := readArrSetupInput(r, arrSetupApp, arrSetupServerID, arrOptional("choice", arrStrict(
		arrField("qualityProfileId", arrInputInt), arrField("rootFolderPath", arrRequiredPath),
		arrField("tags", arrArray(arrInputInt, 20)), arrField("audio", arrAudioInput(false)),
	)))
	if err != nil {
		return api.Response{}, err
	}
	app, serverID, choice := arrText(body, "app"), arrNumber(body, "serverId"), arrValue(body, "choice")
	original := arrValue(arrValue(choice, "audio"), "original")
	if app == "sonarr" && arrValue(original, "profileLanguage") != nil {
		return api.Response{}, api.Fail(409, "Only Radarr quality profiles can carry Radarr’s “Original” language. For Sonarr, original-language audio needs a custom format that requires it.")
	}
	config, err := a.seerrReady()
	if err != nil {
		return api.Response{}, err
	}
	var server any
	var link media.Row
	var snapshot *arrSetupSnapshot
	err = r.Read(func(s *api.Scope) error {
		var err error
		link, err = arrSetupLink(s, app, config.instance, serverID)
		if err != nil {
			return err
		}
		if link == nil {
			return api.Fail(409, "Link this Seerr server to a target first.")
		}
		snapshot, err = latestArrSnapshot(s, config.instance)
		if err != nil {
			return err
		}
		if !a.setupLinkCurrent(link, snapshot) {
			return api.Fail(409, arrSetupLinkMoved)
		}
		server, err = snapshot.server(app, serverID)
		if err != nil {
			return err
		}
		return arrCheckSetupServer(server)
	})
	if err != nil {
		return api.Response{}, err
	}
	observation, err := a.adminObservation(r, scanText(link, "target_id"), app == "sonarr")
	if err != nil {
		return api.Response{}, err
	}
	target := observation.target
	if problems := arrSetupConsistency(server, target, observation); len(problems) > 0 {
		return api.Response{}, api.Fail(409, "This Seerr server no longer matches its linked target. "+strings.Join(problems, " ")+" Link it again.")
	}
	proposed, refusal := arrSetupProposal(server, target.id, choice)
	options, err := a.setupOptions(observation, proposed)
	if err != nil {
		return api.Response{}, err
	}
	var review arrTranslationReview
	if refusal == "" {
		review, refusal, err = a.trySetupTranslation(observation, proposed)
		if err != nil {
			return api.Response{}, err
		}
	}
	state, translation, semantics := "refused", proposed, []string{}
	var pinned, native any
	if refusal == "" {
		state, translation, semantics = "pending", review.Translation, review.Semantics
		linkKey := app + ":" + config.instance + ":" + api.JSString(serverID)
		pinned = arrRevision("lantern-arr-setup-review-v1", review.Digest, snapshot.SHA, linkKey, target.aliasRevision, target.revision)
		native = review.Digest
	}
	encodedTranslation, err := jsjson.Marshal(translation)
	if err != nil {
		return api.Response{}, err
	}
	encodedSemantics, err := jsjson.Marshal(semantics)
	if err != nil {
		return api.Response{}, err
	}
	encodedOptions, err := jsjson.Marshal(options)
	if err != nil {
		return api.Response{}, err
	}
	id := newID()
	now := r.Now()
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		latest, err := arrSetupLink(&w.Scope, app, config.instance, serverID)
		if err != nil {
			return err
		}
		current, err := latestArrSnapshot(&w.Scope, config.instance)
		if err != nil {
			return err
		}
		if !a.setupLinkCurrent(latest, current) || current.SHA != snapshot.SHA || latest["target_id"].JS() != target.id {
			return api.Fail(409, arrSetupLinkMoved)
		}
		if err := staleArrReviews(w, app, config.instance, serverID); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO arr_setup_reviews (id,app,seerr_instance,server_id,target_id,digest,native_digest,snapshot_sha,
			source_revision,alias_revision,target_revision,translation,refusal,semantics,options,state,actor,created_at,updated_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, app, config.instance, serverID, target.id, pinned, native, snapshot.SHA, config.revision, target.aliasRevision, target.revision,
			string(encodedTranslation), downloadNullable(refusal), string(encodedSemantics), string(encodedOptions), state, w.Profile.ID, now, now)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var view arrSetupReviewView
	err = r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT * FROM arr_setup_reviews WHERE id=?", id)
		if err != nil {
			return err
		}
		view, err = arrSetupReviewOf(row)
		return err
	})
	return api.JSON(struct {
		Review arrSetupReviewView `json:"review"`
	}{view}), err
}

func (a *arrRoutes) setupConfirmation(r *api.Request, target arrTarget, digest string, review arrTranslationReview) (func(*api.Writing) error, error) {
	var row media.Row
	err := r.Read(func(s *api.Scope) error {
		var err error
		row, err = firstRow(s, "SELECT * FROM arr_setup_reviews WHERE digest=? AND app=? AND state='pending'", digest, target.app)
		return err
	})
	if err != nil || row == nil {
		return nil, err
	}
	if row["native_digest"].JS() != review.Digest {
		return nil, api.Fail(409, "The target or this route changed since it was reviewed from Seerr’s setup. Review it again.")
	}
	status, config := arrSeerrConfiguration(a.env.SeerrImport)
	if status.State != "ready" || config.instance != row["seerr_instance"].JS() {
		return nil, api.Fail(409, arrSetupSourceUnavailable)
	}
	if config.revision != row["source_revision"].JS() {
		return nil, api.Fail(409, arrSetupSourceMoved)
	}
	settings, err := a.seerrArrSettings(r.Context(), config)
	if err != nil {
		return nil, api.Fail(409, "Seerr could not be read to check that its setup is unchanged, so this route was not confirmed. Try again when Seerr is available, or confirm a route you choose yourself.")
	}
	if settings.sha(config.instance) != row["snapshot_sha"].JS() {
		return nil, api.Fail(409, "Seerr’s setup changed since this route was reviewed. Read it again and review the route again.")
	}
	return func(w *api.Writing) error {
		status, current := arrSeerrConfiguration(a.env.SeerrImport)
		if status.State != "ready" || current.instance != row["seerr_instance"].JS() {
			return api.Fail(409, arrSetupSourceUnavailable)
		}
		if current.revision != config.revision {
			return api.Fail(409, arrSetupSourceMoved)
		}
		return a.confirmPendingSetup(w, target, row, digest, review)
	}, nil
}

func (a *arrRoutes) confirmPendingSetup(w *api.Writing, target arrTarget, row media.Row, digest string, review arrTranslationReview) error {
	current, err := firstRow(&w.Scope, "SELECT state,digest FROM arr_setup_reviews WHERE id=?", row["id"].JS())
	if err != nil {
		return err
	}
	if current["state"].JS() != "pending" || current["digest"].JS() != digest {
		return api.Fail(409, "This review from Seerr’s setup is no longer current. Review it again.")
	}
	instance := scanText(row, "seerr_instance")
	link, err := arrSetupLink(&w.Scope, target.app, instance, api.Number(row["server_id"].JS()))
	if err != nil {
		return err
	}
	snapshot, err := latestArrSnapshot(&w.Scope, instance)
	if err != nil {
		return err
	}
	if link == nil || link["target_id"].JS() != row["target_id"].JS() || link["snapshot_sha"].JS() != row["snapshot_sha"].JS() ||
		link["alias_revision"].JS() != row["alias_revision"].JS() || link["target_revision"].JS() != row["target_revision"].JS() ||
		!a.setupLinkCurrent(link, snapshot) {
		return api.Fail(409, arrSetupLinkMoved)
	}
	libraries, mappings := a.scopeFacts()
	if mappings.problem(target.id) != "" {
		return api.Fail(409, "Path mappings for this target changed and are now invalid. Review the route again.")
	}
	raw := jsjson.NewObject()
	raw.Set("id", review.root.ID)
	raw.Set("path", review.root.Path)
	remapped := arrObserveRoot(libraries, mappings, target, raw)
	if !arrSameRoot(remapped, review.root) {
		return api.Fail(409, "The Lantern library behind this root folder changed since it was reviewed. Review the route again.")
	}
	_, err = w.Exec("UPDATE arr_setup_reviews SET state='confirmed',updated_at=? WHERE id=? AND state='pending'", w.Now(), row["id"].JS())
	return err
}

func arrSameRoot(a, b arrObservedRoot) bool {
	equals := func(x, y *string) bool {
		if x == nil || y == nil {
			return x == y
		}
		return *x == *y
	}
	if !equals(a.LibraryID, b.LibraryID) || !equals(a.Device, b.Device) || !equals(a.Inode, b.Inode) {
		return false
	}
	x, _ := a.Mapping.Get()
	y, _ := b.Mapping.Get()
	if x == nil || y == nil {
		return x == y
	}
	return x.Revision == y.Revision
}
