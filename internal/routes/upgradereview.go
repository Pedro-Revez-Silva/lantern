package routes

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"slices"
	"strings"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const upgradeReviewAge = 10 * time.Minute
const upgradeReplayAge = 24 * time.Hour
const upgradeReviewChanged = "This item changed while the review was prepared. Review it again."

var upgradeSources = []string{"remux", "bluray", "web", "hdtv", "dvd"}
var upgradeTargetEditions = []string{"theatrical", "extended", "directors-cut", "unrated", "remastered", "special"}

func upgradeNumber(allowed ...float64) api.Check {
	return func(value any) (any, bool) {
		n, ok := value.(float64)
		return value, ok && slices.Contains(allowed, n)
	}
}

func upgradeSourceList(value any) (any, bool) {
	list, ok := value.([]any)
	if !ok || len(list) > 5 {
		return nil, false
	}
	for _, entry := range list {
		name, ok := entry.(string)
		if !ok || !slices.Contains(upgradeSources, name) {
			return nil, false
		}
	}
	return value, true
}

func parseUpgradeIntent(value any) (any, bool) {
	object, err := shapeUpgradeIntent(value, false)
	return object, err == nil
}

func shapeUpgradeIntent(value any, stored bool) (*jsjson.Object, error) {
	height := upgradeNumber(480, 576, 720, 1080, 1440, 2160)
	audio := upgradeNumber(1, 2, 6, 8)
	if stored {
		height = func(value any) (any, bool) { return value, true }
		audio = height
	}
	return api.StrictShape(value,
		api.Field{Name: "goal", Check: api.OneOf("quality", "edition")},
		api.Field{Name: "minHeight", Check: height, Optional: stored},
		api.Field{Name: "maxHeight", Check: api.Nullable(height), Optional: stored},
		api.Field{Name: "dynamicRange", Check: api.OneOf("sdr", "hdr", "either")},
		api.Field{Name: "minAudioChannels", Check: audio, Optional: stored},
		api.Field{Name: "sources", Check: upgradeSourceList},
		api.Field{Name: "targetEdition", Check: api.Nullable(api.OneOf(upgradeTargetEditions...))},
		api.Field{Name: "acceptProviderEdition", Check: api.Boolean()},
	)
}

func storedUpgradeIntent(value any) (upgradeIntent, error) {
	object, err := shapeUpgradeIntent(value, true)
	if err != nil {
		return upgradeIntent{}, err
	}
	intent := upgradeIntent{MinHeight: math.NaN(), MinAudioChannels: math.NaN()}
	intent.Goal, _ = cleanupField(object, "goal").(string)
	intent.DynamicRange, _ = cleanupField(object, "dynamicRange").(string)
	intent.AcceptProviderEdition, _ = cleanupField(object, "acceptProviderEdition").(bool)
	if target, ok := cleanupField(object, "targetEdition").(string); ok {
		intent.TargetEdition = &target
	}
	for _, source := range cleanupField(object, "sources").([]any) {
		intent.Sources = append(intent.Sources, source.(string))
	}
	if minimum, ok := object.Get("minHeight"); ok {
		intent.MinHeight, err = api.NumberChecked(minimum)
		if err != nil {
			return upgradeIntent{}, err
		}
	}
	if maximum := cleanupField(object, "maxHeight"); maximum != nil {
		n, err := api.NumberChecked(maximum)
		if err != nil {
			return upgradeIntent{}, err
		}
		intent.MaxHeight = &n
	}
	if audio, ok := object.Get("minAudioChannels"); ok {
		intent.MinAudioChannels, err = api.NumberChecked(audio)
		if err != nil {
			return upgradeIntent{}, err
		}
		intent.minAudioLabel = upgradeChannelLabel(audio)
	}
	return intent, nil
}

type upgradeReviewBody struct {
	TitleID   string         `json:"titleId"`
	EpisodeID any            `json:"episodeId"`
	ItemID    string         `json:"itemId"`
	Intent    upgradeIntent  `json:"intent"`
	Binding   upgradeBinding `json:"binding"`
	Facts     upgradeFacts   `json:"facts"`
	Revision  int64          `json:"revision"`
	Continues any            `json:"continues"`
}

type upgradeSavedReview struct {
	Body   upgradeReviewBody `json:"body"`
	Review *jsjson.Object    `json:"review"`
}

type upgradeReviewDownload struct {
	attempt, job media.Row
}

func upgradeContinuingJob(s *api.Scope, policy media.Row) (upgradeReviewDownload, error) {
	var out upgradeReviewDownload
	if policy == nil {
		return out, nil
	}
	attempt, err := upgradeAttemptRow(s, policy["id"].JS())
	if err != nil || attempt["job_id"].IsNull() || !upgradeState(attempt, "tracking", "dispatching") {
		return out, err
	}
	job, err := firstRow(s, "SELECT * FROM download_jobs WHERE id=?", attempt["job_id"].JS())
	if err != nil || job == nil || upgradeState(job, "failed", "imported") {
		return out, err
	}
	return upgradeReviewDownload{attempt, job}, nil
}

func upgradeEpisode(s *api.Scope, title media.Row, episode any) (media.Row, error) {
	if scanText(title, "kind") != "series" {
		if episode != nil {
			return nil, api.Fail(400, "A film has no episodes. Choose the film itself.")
		}
		return nil, nil
	}
	if episode == nil {
		return nil, api.Fail(400, "Choose the exact episode to upgrade.")
	}
	row, err := firstRow(s, "SELECT * FROM episodes WHERE id=? AND title_id=?", episode, title["id"].JS())
	if err == nil && row == nil {
		err = api.Fail(404, "This episode is not part of this series.")
	}
	return row, err
}

func (a *upgradeRoutes) inspectCurrent(access acquisitionAccess, claim *api.Claim, b upgradeBinding, entry upgradeEntry, check func(*api.Scope) error) (upgradeFacts, error) {
	meta, err := a.acquisition.inspectAcquisitionFile(access, claim, check, func(s *api.Scope) (*os.File, error) {
		file, err := media.OpenForServing(a.acquisition.env.Media, s, media.LibraryFile(scanText(entry.file, "path")))
		if err != nil {
			return nil, api.Fail(409, "The current version is no longer readable. Nothing was changed.")
		}
		var observed syscall.Stat_t
		if err := syscall.Fstat(int(file.Fd()), &observed); err != nil {
			file.Close()
			return nil, api.Fail(409, upgradeReviewChanged)
		}
		id := scanIdentityOf(observed)
		if id.device != b.Source.Device || id.inode != b.Source.Inode || id.size != b.Source.Size || id.mtime != b.Source.Mtime {
			file.Close()
			return nil, api.Fail(409, upgradeReviewChanged)
		}
		return file, nil
	})
	if err != nil {
		return upgradeFacts{}, err
	}
	return inspectUpgradeFacts(meta)
}

func (a *upgradeRoutes) review(r *api.Request) (api.Response, error) {
	now := r.Now()
	key := api.Text(api.Length(1, 100))
	input, err := upgradeBody(r, api.Field{Name: "titleId", Check: key}, api.Field{Name: "episodeId", Check: api.Nullable(key)},
		api.Field{Name: "intent", Check: parseUpgradeIntent})
	if err != nil {
		return api.Response{}, err
	}
	id := input.text("titleId")
	episodeID, _ := input.Get("episodeId")
	intentValue, _ := input.Get("intent")
	var intent upgradeIntent
	if err := decodeUpgradeJSON(intentValue, &intent); err != nil {
		return api.Response{}, err
	}
	var bound upgradeBinding
	var entry upgradeEntry
	var episode media.Row
	err = r.Read(func(s *api.Scope) error {
		if err := requireUpgradeAdmin(s); err != nil {
			return err
		}
		title, _, err := acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		if err := a.acquisition.nativeScope(s, id); err != nil {
			return err
		}
		episode, err = upgradeEpisode(s, title, episodeID)
		if err != nil {
			return err
		}
		bound, entry, err = a.binding(s, title, episodeID)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	checkSource := func(s *api.Scope) error {
		if err := requireUpgradeAdmin(s); err != nil {
			return err
		}
		title, _, err := acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		current, _, err := a.binding(s, title, episodeID)
		if err == nil && upgradeBindingChange(bound, current) != "" {
			err = api.Fail(409, upgradeReviewChanged)
		}
		return err
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{bound.resource()}, func(s *api.Scope) error {
		if err := requireUpgradeAdmin(s); err != nil {
			return err
		}
		return a.acquisition.nativeScope(s, id)
	})
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	facts, err := a.inspectCurrent(acquisitionRequest(r), claim, bound, entry, func(s *api.Scope) error {
		if err := claim.Check(s); err != nil {
			return err
		}
		return checkSource(s)
	})
	if err != nil {
		return api.Response{}, err
	}
	var body upgradeReviewBody
	var review *jsjson.Object
	reviewID, expires := randomID(), now+upgradeReviewAge.Milliseconds()
	var digest string
	err = r.Read(func(s *api.Scope) error {
		if err := checkSource(s); err != nil {
			return err
		}
		title, original, err := acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		acquisition, _, err := downloadPolicyFor(s, title)
		if err != nil {
			return err
		}
		edition, _ := bound.Source.Edition.(string)
		context := upgradeContext{title: title, episode: episode, original: original, intent: intent, facts: facts, edition: edition}
		if problems := upgradeIntentProblems(context, acquisition); len(problems) > 0 {
			return api.Fail(409, strings.Join(problems, " "))
		}
		policy, err := upgradePolicyRow(s, id, bound.ItemID)
		if err != nil {
			return err
		}
		continues, err := upgradeContinuingJob(s, policy)
		if err != nil {
			return err
		}
		body = upgradeReviewBody{id, episodeID, bound.ItemID, intent, bound, facts, int64(api.Number(policy["revision"].JS())) + 1, continues.job["id"].JS()}
		raw, err := jsjson.Marshal([]any{"acquisition-upgrade-v1", reviewID, s.Profile.ID, s.Profile.AccountID, body, expires})
		if err != nil {
			return err
		}
		digest = digestText(string(raw))
		review, err = a.reviewDTO(s, reviewID, digest, now, expires, context, entry, body, acquisition, continues)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	saved, err := jsjson.Marshal(upgradeSavedReview{body, review})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := requireUpgradeAdmin(&w.Scope); err != nil {
			return err
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		if err := a.acquisition.nativeScope(&w.Scope, id); err != nil {
			return err
		}
		title, _, err := acquisitionTitle(&w.Scope, id)
		if err != nil {
			return err
		}
		change, err := a.bindingChangeInDB(&w.Scope, title, bound)
		if err != nil {
			return err
		}
		if change != "" {
			return api.Fail(409, upgradeReviewChanged)
		}
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{"DELETE FROM acquisition_upgrade_reviews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)", []any{now, now - upgradeReplayAge.Milliseconds()}},
			{"DELETE FROM acquisition_upgrade_reviews WHERE profile_id=? AND confirmed_at IS NULL", []any{w.Profile.ID}},
			{"DELETE FROM acquisition_upgrade_reviews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM acquisition_upgrade_reviews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)", nil},
			{"INSERT INTO acquisition_upgrade_reviews (id,digest,profile_id,account_id,title_id,episode_id,item_id,body,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
				[]any{reviewID, digest, w.Profile.ID, w.Profile.AccountID, id, episodeID, bound.ItemID, string(saved), now, expires}},
		} {
			if _, err := w.Exec(q.sql, q.args...); err != nil {
				return err
			}
		}
		return nil
	})
	result := api.JSON(review)
	result.Status = http.StatusCreated
	return result, err
}

func (a *upgradeRoutes) reviewDTO(s *api.Scope, id, digest string, now, expires int64, c upgradeContext, e upgradeEntry, body upgradeReviewBody, policy downloadJobPolicy, continues upgradeReviewDownload) (*jsjson.Object, error) {
	current := e.summary()
	current.Set("facts", c.facts)
	name := scanText(c.title, "name")
	kind, nameSuffix := "film", ""
	if c.episode != nil {
		name = fmt.Sprintf("S%sE%s · %s", api.JSString(c.episode["season"].JS()), api.JSString(c.episode["number"].JS()), scanText(c.episode, "name"))
		kind, nameSuffix = "episode", " and episode"
	}
	i := c.intent
	target := ""
	if i.TargetEdition != nil {
		target = versionEditions[*i.TargetEdition]
	}
	conditions := []string{}
	switch {
	case i.Goal == "edition":
		conditions = append(conditions, fmt.Sprintf("The switch to %s relies on the provider’s declared edition. Lantern does not verify which cut the new bytes are; the claim must be unambiguous and outside the title%s name.", target, nameSuffix))
	case c.edition != "":
		conditions = append(conditions, fmt.Sprintf("The quality upgrade keeps %s only as a provider assertion: the release must declare exactly that edition.", versionEditions[c.edition]))
	default:
		conditions = append(conditions, "The current cut is unknown and stays unknown: releases declaring any edition are refused, and Lantern does not claim the new file is the same cut.")
	}
	if i.DynamicRange != "either" && i.DynamicRange != c.facts.DynamicRange {
		conditions = append(conditions, fmt.Sprintf("Dynamic range changes explicitly from %s to %s.", strings.ToUpper(c.facts.DynamicRange), strings.ToUpper(i.DynamicRange)))
	}
	if i.MinAudioChannels < float64(c.facts.AudioChannels) {
		conditions = append(conditions, fmt.Sprintf("Audio may drop from %s to %s.", upgradeChannelLabel(float64(c.facts.AudioChannels)), upgradeChannelLabel(i.MinAudioChannels)))
	}
	enabled, err := upgradeEnabled(s)
	if err != nil {
		return nil, err
	}
	if !enabled {
		conditions = append(conditions, "Acquisition automation is off. This policy waits until an administrator turns automation on; confirming does not turn it on.")
	}
	var source any
	if e.playable.Kind == "file" {
		source = e.playable.FileID
	}
	continuing, err := upgradeContinuingProfiles(s, body.TitleID, body.ItemID, body.Binding.Source.Key, source)
	if err != nil {
		return nil, err
	}
	completion := fmt.Sprintf("Completes after one provider-declared %s release of at least %sp is probed, imported and made the default. It then stops.", target, api.JSString(i.MinHeight))
	if i.Goal == "quality" {
		upper := " or higher"
		if i.MaxHeight != nil {
			upper = fmt.Sprintf(" to %sp", api.JSString(*i.MaxHeight))
		}
		completion = fmt.Sprintf("Completes after one release of %sp%s is probed, imported and made the default. It then stops; it never upgrades again on its own.", api.JSString(i.MinHeight), upper)
	}
	effects := jsjson.NewObject()
	effects.Set("retained", "The current version stays: its file, bytes, links, location, label, catalogue binding, import record, downloader seeding, subtitles, and every profile’s positions and history. Nothing is deleted, moved, renamed or removed from the downloader.")
	effects.Set("defaultChange", fmt.Sprintf("The upgraded file becomes the default for future starts of this %s and is listed first. Open players keep playing what they opened.", kind))
	effects.Set("continuingProfiles", continuing)
	effects.Set("olderApps", "Positions are never moved between versions. Apps that predate version support cannot save progress for this item after the upgrade and are asked to update.")
	labels := "Neither version gets a label. Review labels separately; a provider-declared edition is shown as a provider assertion only."
	label := e.label["label"].JS()
	if label == nil {
		label = downloadNullable(versionEditions[c.edition])
	}
	if label != nil {
		labels = fmt.Sprintf("The current version keeps its reviewed label “%s”. The new file is not labelled; review its label afterwards.", label)
	}
	effects.Set("labels", labels)
	var continued any
	if continues.job != nil {
		job := jsjson.NewObject()
		job.Set("state", continues.job["state"].JS())
		job.Set("release", continues.job["release_title"].JS())
		continued = job
	}
	out := jsjson.NewObject()
	out.Set("id", id)
	out.Set("digest", digest)
	out.Set("createdAt", now)
	out.Set("expiresAt", expires)
	out.Set("titleId", body.TitleID)
	out.Set("episodeId", body.EpisodeID)
	out.Set("itemName", name)
	out.Set("current", current)
	out.Set("intent", i)
	out.Set("acquisition", upgradeAcquisitionDTO(policy))
	downloader, _ := a.acquisition.downloaderStatus().Get("label")
	out.Set("downloader", downloader)
	out.Set("completion", completion)
	out.Set("conditions", conditions)
	out.Set("effects", effects)
	out.Set("continuesDownload", continued)
	out.Set("revision", body.Revision)
	return out, nil
}

func decodeUpgradeJSON(value any, target any) error {
	raw, err := jsjson.Marshal(value)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, target)
}

func (a *upgradeRoutes) cancel(r *api.Request, id string) (api.Response, error) {
	if _, err := upgradeBody(r); err != nil {
		return api.Response{}, err
	}
	var count int64
	err := r.Write(func(w *api.Writing) error {
		if err := requireUpgradeAdmin(&w.Scope); err != nil {
			return err
		}
		result, err := w.Exec("DELETE FROM acquisition_upgrade_reviews WHERE id=? AND profile_id=? AND account_id=? AND confirmed_at IS NULL", id, w.Profile.ID, w.Profile.AccountID)
		if err == nil {
			count, err = result.RowsAffected()
		}
		return err
	})
	return api.JSON(struct {
		Cancelled bool `json:"cancelled"`
	}{count > 0}), err
}
