package routes

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/tvsource"
)

const episodeLinkAiringGone = "This airing is no longer available for review. Load the current guide airings again."
const episodeLinkAiringChanged = "This airing, its guide identifier or the chosen episode changed since the review. Review it again."
const episodeLinkReviewGone = "This review is unavailable. Review the link again."

var dvrEpisodeHandle = regexp.MustCompile(`^((tv-[a-f0-9]{24})-[a-f0-9]{32})\.([0-7])$`)

func requireEpisodeAdministrator(s *api.Scope) error {
	if _, err := s.RequireAdministrator(); err != nil {
		return err
	}
	if s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, "Demo profiles cannot review episode links. Use a native administrator account.")
	}
	return nil
}

type dvrLinkSummary struct {
	ID      any                 `json:"id"`
	Class   any                 `json:"identityClass"`
	Native  *nativeEpisodeFacts `json:"native"`
	Title   any                 `json:"guideTitle"`
	Episode any                 `json:"guideEpisodeText"`
	At      any                 `json:"reviewedAt"`
	Actor   any                 `json:"reviewedBy"`
	Problem any                 `json:"problem"`
}

func episodeLinkSummary(q recordingQueries, row media.Row) (*dvrLinkSummary, error) {
	if row == nil {
		return nil, nil
	}
	native, title, err := linkedDVREpisode(q, row)
	if err != nil {
		return nil, err
	}
	out := &dvrLinkSummary{ID: row["id"].JS(), Class: row["identity_class"].JS(), Title: row["guide_title"].JS(),
		Episode: row["guide_episode"].JS(), At: row["created_at"].JS()}
	if native != nil && title != nil {
		out.Native = &nativeEpisodeFacts{Title: title["id"].JS(), Series: title["name"].JS(),
			nativeEpisodeView: nativeEpisodeView{native["id"].JS(), native["season"].JS(), native["number"].JS(), native["name"].JS()}}
	} else {
		out.Problem = episodeNativeChanged
	}
	actor, err := firstRow(q, "SELECT name FROM profiles WHERE id=?", row["actor_id"].JS())
	out.Actor = actor["name"].JS()
	return out, err
}

type episodeBroadcastFacts struct {
	Programme any            `json:"programmeId"`
	Channel   any            `json:"channelId"`
	Name      any            `json:"channelName"`
	Number    any            `json:"channelNumber"`
	Title     any            `json:"title"`
	Start     any            `json:"start"`
	End       any            `json:"end"`
	Episode   *jsjson.Object `json:"guideEpisode"`
}

func episodeBroadcast(channel media.Row, p tvProgrammeDTO) episodeBroadcastFacts {
	label, _ := p.GuideEpisode.Get()
	return episodeBroadcastFacts{Programme: p.ID, Channel: channel["id"].JS(), Name: channel["name"].JS(),
		Number: channel["number"].JS(), Title: p.Title, Start: p.Start, End: p.End, Episode: label}
}

type reviewedLinkFacts struct {
	broadcast      episodeBroadcastFacts
	namespace, key string
	item           scopedEpisodeIdentifier
	guard          episodeCoordinateGuard
	current        media.Row
	facts          string
	title, episode string
}

func (d *DVRCapture) episodeLinkFacts(s *api.Scope, handle string, now int64) (reviewedLinkFacts, error) {
	out := reviewedLinkFacts{}
	parts := dvrEpisodeHandle.FindStringSubmatch(handle)
	if len(parts) == 0 {
		return out, api.Fail(404, episodeLinkAiringGone)
	}
	model, err := d.nativeProgrammeSearchModel(s)
	if err != nil {
		return out, err
	}
	channel, err := firstRow(s, "SELECT * FROM tv_channels WHERE id=?", parts[2])
	if err != nil {
		return out, err
	}
	facts, err := model.searchChannel(channel)
	if err != nil {
		return out, err
	}
	if facts == nil {
		return out, api.Fail(404, episodeLinkAiringGone)
	}
	found, reason, err := d.live.currentDVREpisodeEvidence(s, channel, parts[1])
	if err != nil {
		return out, err
	}
	if reason != "" {
		return out, api.Fail(409, reason)
	}
	start, err := captureTime(found.programme, "starts_at")
	if err != nil {
		return out, err
	}
	if found.programme["ends_at"].IsNull() {
		return out, api.Fail(404, episodeLinkAiringGone)
	}
	end, err := captureTime(found.programme, "ends_at")
	if err != nil {
		return out, err
	}
	p, err := model.storedProgramme(found.programme, facts.channel.AgeRating)
	if err != nil {
		return out, err
	}
	if p.Restricted || end <= float64(now) || start > float64(now)+tvProgrammeHorizon {
		return out, api.Fail(404, episodeLinkAiringGone)
	}
	ids, reason := scopedEpisodeIDs(found.evidence)
	if reason != "" {
		return out, api.Fail(409, reason)
	}
	slot, _ := strconv.Atoi(parts[3])
	index := slices.IndexFunc(ids, func(id scopedEpisodeIdentifier) bool { return id.slot == slot })
	if index < 0 {
		return out, api.Fail(409, episodeGuideNone)
	}
	guard := episodeGuard(found.evidence)
	if guard.Status != "absent" && guard.Status != "listed" {
		return out, api.Fail(409, "The guide’s season or episode numbers for this airing are malformed or conflicting, so its identifier cannot be linked.")
	}
	out.item, out.namespace, out.guard = ids[index], found.namespace, guard
	out.key = episodeIdentityKey(found.namespace, out.item)
	out.current, err = currentDVREpisodeLink(s, out.key)
	if err != nil {
		return out, err
	}
	ratings := dvrTextOr(found.programme, "ratings", "[]")
	raw, err := jsjson.Marshal([]any{"episode-link-facts-v1", parts[2], facts.channel.Name, facts.channel.Number, facts.channel.AgeRating,
		p.ID, p.Title, p.Description, p.Start, p.End, ratings, found.namespace, out.item.system, out.item.value, guard})
	out.facts = string(raw)
	out.broadcast = episodeBroadcast(channel, p)
	out.title = truncateDVREpisodeText(p.Title)
	out.episode = truncateDVREpisodeText(dvrGuideEpisodeText(found.evidence))
	return out, err
}

func truncateDVREpisodeText(text string) string {
	units := jsstring.Units(text)
	return jsstring.WellFormed(jsstring.FromUnits(units[:min(len(units), 200)]))
}

func dvrGuideEpisodeText(e tvsource.Evidence) string {
	var parts []string
	c := e.Coordinates
	if c.Status == "listed" {
		var numbers []string
		if c.Season != nil {
			numbers = append(numbers, fmt.Sprintf("S%d", *c.Season))
		}
		if c.Episode != nil {
			numbers = append(numbers, episodeIndexText("E", c.Episode, c.EpisodeTotal))
		}
		if c.Part != nil && (c.PartTotal == nil || *c.PartTotal != 1) {
			numbers = append(numbers, episodeIndexText("Part ", c.Part, c.PartTotal))
		}
		if len(numbers) > 0 {
			parts = append(parts, strings.Join(numbers, " "))
		}
	} else if e.OnScreen != nil && *e.OnScreen != "" {
		parts = append(parts, *e.OnScreen)
	}
	switch e.Newness {
	case "new":
		parts = append(parts, "Guide: new")
	case "repeat":
		parts = append(parts, "Guide: repeat")
	case "conflicting":
		parts = append(parts, "Guide: new/repeat labels conflict")
	}
	if e.Premiere {
		parts = append(parts, "Guide: premiere")
	}
	return strings.Join(parts, " · ")
}

func episodeIndexText(prefix string, index, total *int) string {
	label := prefix + strconv.Itoa(*index)
	if total != nil {
		label += " of " + strconv.Itoa(*total)
	}
	return label
}

type episodeLinkEffects struct {
	Future    bool `json:"futureOnly"`
	Scheduled int  `json:"unstartedSchedules"`
	Captured  int  `json:"capturedRecordings"`
}

type episodeLinkPreviewDTO struct {
	ID        string                `json:"id"`
	Digest    string                `json:"digest"`
	CreatedAt int64                 `json:"createdAt"`
	ExpiresAt int64                 `json:"expiresAt"`
	Class     string                `json:"identityClass"`
	Broadcast episodeBroadcastFacts `json:"broadcast"`
	Airings   int                   `json:"airings"`
	Current   *dvrLinkSummary       `json:"current"`
	Proposed  *nativeEpisodeFacts   `json:"proposed"`
	Effects   episodeLinkEffects    `json:"effects"`
}

func episodeLinkTarget(s *api.Scope, id any) (*nativeEpisodeFacts, error) {
	if id == nil {
		return nil, nil
	}
	facts, err := nativeDVRFacts(s, id)
	if err != nil {
		return nil, err
	}
	if facts != nil {
		if _, err := episodeSeries(s, api.JSString(facts.Title), true); err == nil {
			return facts, nil
		} else {
			var refusal *api.Error
			if !errors.As(err, &refusal) {
				return nil, err
			}
		}
	}
	return nil, api.Fail(400, "Choose an existing Lantern episode of a series.")
}

func episodeReviewTarget(f *nativeEpisodeFacts) (episode, title, season, number any) {
	if f != nil {
		return f.ID, f.Title, f.Season, f.Number
	}
	return
}

func (d *DVRCapture) previewEpisodeLink(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "handle", Check: api.Text(api.Matches(dvrEpisodeHandle))},
		{Name: "episodeId", Check: api.Nullable(api.Text(api.Length(1, 100)))},
	})
	if err != nil {
		return api.Response{}, err
	}
	out := episodeLinkPreviewDTO{ID: newID(), CreatedAt: r.Now(), Effects: episodeLinkEffects{Future: true}}
	out.ExpiresAt = out.CreatedAt + 600000
	var facts reviewedLinkFacts
	err = r.Write(func(w *api.Writing) error {
		if err := requireEpisodeAdministrator(&w.Scope); err != nil {
			return err
		}
		var err error
		facts, err = d.episodeLinkFacts(&w.Scope, input.text("handle"), out.CreatedAt)
		if err != nil {
			return err
		}
		target, err := episodeLinkTarget(&w.Scope, input.value("episodeId"))
		if err != nil {
			return err
		}
		if target == nil && facts.current == nil {
			return api.Fail(400, "This identifier has no current link to retire.")
		}
		if target != nil && target.ID == facts.current["episode_id"].JS() {
			episode, title, err := linkedDVREpisode(w, facts.current)
			if err != nil {
				return err
			}
			if episode != nil && title != nil {
				return api.Fail(400, "This identifier already links to that episode.")
			}
		}
		episode, title, season, number := episodeReviewTarget(target)
		from := facts.current["id"].JS()
		bound, err := jsjson.Marshal([]any{"episode-link-v1", out.ID, w.Profile.ID, w.Profile.AccountID,
			input.text("handle"), facts.facts, from, episode, title, season, number, out.ExpiresAt})
		if err != nil {
			return err
		}
		guard, err := jsjson.Marshal(facts.guard)
		if err != nil {
			return err
		}
		out.Proposed, out.Digest = target, digestText(string(bound))
		if err := pruneDVRPreviews(w, "dvr_episode_link_previews", 50, out.CreatedAt); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO dvr_episode_link_previews
			(id,digest,profile_id,account_id,programme_id,channel_id,identity_key,namespace,system,value,
			 identity_class,guard,guide_title,guide_episode,facts,from_link_id,to_title_id,to_episode_id,to_season,to_number,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, out.ID, out.Digest, w.Profile.ID, w.Profile.AccountID,
			facts.broadcast.Programme, facts.broadcast.Channel, facts.key, facts.namespace, facts.item.system, facts.item.value,
			facts.item.kind, string(guard), facts.title, facts.episode, string(bound), from, title, episode, season, number, out.CreatedAt, out.ExpiresAt)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	out.Broadcast, out.Class = facts.broadcast, facts.item.kind
	err = r.Read(func(s *api.Scope) error {
		if err := requireEpisodeAdministrator(s); err != nil {
			return err
		}
		var err error
		out.Airings, err = dvrLinkAiringCount(s, facts.namespace, facts.item, out.CreatedAt)
		if err != nil || facts.current == nil {
			return err
		}
		out.Current, err = episodeLinkSummary(s, facts.current)
		if err != nil {
			return err
		}
		return s.QueryRow(`SELECT count(CASE WHEN r.state='scheduled' THEN 1 END),count(CASE WHEN r.state IN ('recording','complete','partial') THEN 1 END)
			FROM dvr_recording_episode_identity i JOIN dvr_recordings r ON r.id=i.recording_id WHERE i.link_id=?`, facts.current["id"].JS()).
			Scan(&out.Effects.Scheduled, &out.Effects.Captured)
	})
	return api.Response{Status: 201, Body: out}, err
}

func dvrLinkAiringCount(q recordingQueries, namespace string, item scopedEpisodeIdentifier, now int64) (int, error) {
	from, err := jsdate.ISOString(float64(now))
	if err != nil {
		return 0, err
	}
	rows, err := scanRows(q, `SELECT e.evidence FROM tv_programme_episode_evidence e JOIN tv_programmes p ON p.id=e.programme_id
		WHERE e.namespace=? AND p.ends_at>? ORDER BY p.starts_at,p.id LIMIT 5000`, namespace, from)
	if err != nil {
		return 0, err
	}
	total := 0
	for _, row := range rows {
		evidence, err := parseDVREpisodeEvidence(tunerRowText(row, "evidence"))
		if err != nil {
			return 0, err
		}
		ids, _ := scopedEpisodeIDs(evidence)
		if slices.ContainsFunc(ids, func(id scopedEpisodeIdentifier) bool { return id.system == item.system && id.value == item.value }) {
			total++
		}
	}
	return total, nil
}

func (d *DVRCapture) confirmEpisodeLink(r *api.Request, id string) (api.Response, error) {
	if !tunerPreviewID.MatchString(id) {
		return api.Response{}, api.Fail(404, episodeLinkReviewGone)
	}
	digest, err := episodeConfirmation(r)
	if err != nil {
		return api.Response{}, err
	}
	var change string
	var replayed bool
	err = r.Write(func(w *api.Writing) error {
		if err := requireEpisodeAdministrator(&w.Scope); err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT * FROM dvr_episode_link_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		switch {
		case row == nil:
			return api.Fail(404, episodeLinkReviewGone)
		case !jsEqual(row["digest"], digest):
			return api.Fail(409, "This review does not match. Review the link again.")
		case !row["confirmed_at"].IsNull():
			replayed, change = true, tunerRowText(row, "change_id")
			return nil
		case tunerRowInt(row, "expires_at") <= w.Now():
			return api.Fail(409, "This review expired. Review the link again.")
		}
		bound, err := jsjson.Parse(tunerRowText(row, "facts"))
		list, ok := bound.([]any)
		if err != nil || !ok || len(list) != 12 {
			return api.ErrUnproven
		}
		handle, ok := list[4].(string)
		if !ok {
			return api.ErrUnproven
		}
		facts, err := d.episodeLinkFacts(&w.Scope, handle, w.Now())
		if err != nil {
			var refusal *api.Error
			if errors.As(err, &refusal) && refusal.Status < 500 {
				return api.Fail(409, episodeLinkAiringChanged)
			}
			return err
		}
		if facts.facts != list[5] || !jsEqual(row["identity_key"], facts.key) || facts.current["id"].JS() != row["from_link_id"].JS() {
			return api.Fail(409, episodeLinkAiringChanged)
		}
		target, err := episodeLinkTarget(&w.Scope, row["to_episode_id"].JS())
		if err != nil {
			var refusal *api.Error
			if errors.As(err, &refusal) && refusal.Status < 500 {
				return api.Fail(409, episodeLinkAiringChanged)
			}
			return err
		}
		if target != nil && (target.Title != row["to_title_id"].JS() || target.Season != row["to_season"].JS() || target.Number != row["to_number"].JS()) {
			return api.Fail(409, episodeLinkAiringChanged)
		}
		change, err = publishEpisodeLink(w, row, facts.current, target)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	d.episodeRules.Wake()
	return d.episodeLinkReceipt(r, change, replayed)
}

func publishEpisodeLink(w *api.Writing, row, current media.Row, target *nativeEpisodeFacts) (string, error) {
	change, now := newID(), w.Now()
	action, oldState := "linked", "superseded"
	var targetLink any
	episode, title, _, _ := episodeReviewTarget(target)
	if target == nil {
		action, oldState, title = "retired", "retired", current["title_id"].JS()
	} else if current != nil {
		action = "corrected"
	}
	if current != nil {
		if _, err := w.Exec("UPDATE dvr_episode_links SET state=?,ended_at=? WHERE id=? AND state='current'", oldState, now, current["id"].JS()); err != nil {
			return "", err
		}
	}
	if target != nil {
		targetLink = newID()
		if _, err := w.Exec(`INSERT INTO dvr_episode_links
			(id,identity_key,namespace,system,value,identity_class,guard,title_id,episode_id,native_season,native_number,
			guide_title,guide_episode,state,change_id,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'current',?,?,?)`,
			targetLink, row["identity_key"].JS(), row["namespace"].JS(), row["system"].JS(), row["value"].JS(),
			row["identity_class"].JS(), row["guard"].JS(), title, episode, target.Season, target.Number,
			row["guide_title"].JS(), row["guide_episode"].JS(), change, w.Profile.ID, now); err != nil {
			return "", err
		}
	}
	if _, err := w.Exec(`INSERT INTO dvr_episode_link_changes
		(id,identity_key,action,from_link_id,to_link_id,from_episode_id,to_episode_id,title_id,identity_class,guide_title,
		 actor_id,actor_account_id,preview_id,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		change, row["identity_key"].JS(), action, current["id"].JS(), targetLink, current["episode_id"].JS(), episode,
		title, row["identity_class"].JS(), row["guide_title"].JS(), w.Profile.ID, w.Profile.AccountID, row["id"].JS(), now); err != nil {
		return "", err
	}
	_, err := w.Exec("UPDATE dvr_episode_link_previews SET confirmed_at=?,change_id=? WHERE id=?", now, change, row["id"].JS())
	return change, err
}

type episodeLinkReceiptCurrent struct {
	Link       *dvrLinkSummary `json:"link"`
	Superseded bool            `json:"superseded"`
}

func (d *DVRCapture) episodeLinkReceipt(r *api.Request, change string, replayed bool) (api.Response, error) {
	out := struct {
		Change   any                       `json:"changeId"`
		Replayed bool                      `json:"replayed"`
		At       any                       `json:"at"`
		Action   any                       `json:"action"`
		To       *nativeEpisodeFacts       `json:"to"`
		Current  episodeLinkReceiptCurrent `json:"current"`
	}{Change: change, Replayed: replayed}
	err := r.Read(func(s *api.Scope) error {
		if err := requireEpisodeAdministrator(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM dvr_episode_link_changes WHERE id=? AND actor_id=? AND actor_account_id=?", change, s.Profile.ID, s.Profile.AccountID)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, episodeLinkReviewGone)
		}
		out.At, out.Action = row["at"].JS(), row["action"].JS()
		out.To, err = nativeDVRFacts(s, row["to_episode_id"].JS())
		if err != nil {
			return err
		}
		link, err := currentDVREpisodeLink(s, tunerRowText(row, "identity_key"))
		if err != nil {
			return err
		}
		out.Current.Link, err = episodeLinkSummary(s, link)
		out.Current.Superseded = link["id"].JS() != row["to_link_id"].JS()
		return err
	})
	return api.JSON(out), err
}
