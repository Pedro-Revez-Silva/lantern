package routes

import (
	"encoding/json"
	"regexp"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/tvsource"
)

const (
	episodeGuideUnavailable = "The channel guide is unavailable, so this airing’s episode identifier cannot be checked."
	episodeGuideSource      = "This airing’s guide identifiers are not from the channel’s current guide source."
	episodeGuideNone        = "The guide gives no supported episode identifier for this airing."
	episodeGuideAmbiguous   = "The guide gives several different episode identifiers for this airing."
	episodeGuideUnlinked    = "No administrator has reviewed a link from this airing’s episode identifier to a Lantern episode."
	episodeGuideConflicting = "This airing’s reviewed identifiers link to different Lantern episodes."
	episodeGuideDrift       = "The guide’s season or episode numbers for this identifier changed since the link was reviewed."
	episodeNativeChanged    = "The linked Lantern episode changed or is no longer available."
	episodeLinkChanged      = "The reviewed link for this airing’s identifier was corrected or retired."
	episodeNotInScope       = "This airing’s Lantern episode is not part of the rule."
	episodeAlreadyClaimed   = "Another airing of this Lantern episode is already scheduled, recording or recorded for this profile."
	episodeContentAccess    = "This Lantern series is unavailable under the owner’s content limits."
	episodeNoEnd            = "The guide has no end time for this airing."
	episodeRestricted       = "Unavailable under the owner’s content limits, or its classification is unknown."
)

var schedulesDirectID = regexp.MustCompile(`^EP([0-9]{8})\.?([0-9]{4})$`)
var tvdbEpisodeID = regexp.MustCompile(`^episode/([0-9]{1,10})$`)

type scopedEpisodeIdentifier struct {
	system, value, kind string
	slot                int
}

func scopedEpisodeIDs(evidence tvsource.Evidence) ([]scopedEpisodeIdentifier, string) {
	items := make([]scopedEpisodeIdentifier, 0)
	systems := make(map[string]bool)
	for slot, raw := range evidence.Identifiers {
		item := scopedEpisodeIdentifier{system: raw.System, slot: slot}
		switch raw.System {
		case "dd_progid":
			parts := schedulesDirectID.FindStringSubmatch(raw.Value)
			if len(parts) == 0 || parts[2] == "0000" {
				continue
			}
			item.value, item.kind = "EP"+parts[1]+"."+parts[2], "schedules-direct-episode"
		case "thetvdb.com":
			parts := tvdbEpisodeID.FindStringSubmatch(raw.Value)
			if len(parts) == 0 {
				continue
			}
			n, _ := strconv.ParseUint(parts[1], 10, 64)
			if n == 0 {
				continue
			}
			item.value, item.kind = "episode/"+strconv.FormatUint(n, 10), "thetvdb-episode"
		default:
			continue
		}
		if slices.ContainsFunc(items, func(a scopedEpisodeIdentifier) bool { return a.system == item.system && a.value == item.value }) {
			continue
		}
		if systems[item.system] {
			return nil, episodeGuideAmbiguous
		}
		systems[item.system] = true
		items = append(items, item)
	}
	if len(items) == 0 {
		return nil, episodeGuideNone
	}
	return items, ""
}

type episodeCoordinateGuard struct {
	Status  string `json:"status"`
	Season  *int   `json:"season"`
	Episode *int   `json:"episode"`
	Part    *int   `json:"part"`
}

func episodeGuard(evidence tvsource.Evidence) episodeCoordinateGuard {
	c := evidence.Coordinates
	guard := episodeCoordinateGuard{Status: c.Status}
	if c.Status == "listed" {
		guard.Season, guard.Episode, guard.Part = c.Season, c.Episode, c.Part
	}
	return guard
}

func sameEpisodeGuard(a, b episodeCoordinateGuard) bool {
	equal := func(a, b *int) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }
	return a.Status == b.Status && equal(a.Season, b.Season) && equal(a.Episode, b.Episode) && equal(a.Part, b.Part)
}

func episodeIdentityKey(namespace string, item scopedEpisodeIdentifier) string {
	return digestText("dvr-episode-identity-v1:" + namespace + ":" + item.system + ":" + item.value)[:32]
}

func parseDVREpisodeEvidence(raw string) (tvsource.Evidence, error) {
	var evidence tvsource.Evidence
	if json.Unmarshal([]byte(raw), &evidence) != nil || evidence.Identifiers == nil || evidence.Coordinates.Status == "" {
		return evidence, api.ErrUnproven
	}
	return evidence, nil
}

type dvrEpisodeEvidence struct {
	programme media.Row
	evidence  tvsource.Evidence
	namespace string
}

func (l *liveRoutes) currentDVREpisodeEvidence(q recordingQueries, channel media.Row, programme string) (dvrEpisodeEvidence, string, error) {
	var out dvrEpisodeEvidence
	id := tunerRowText(channel, "id")
	binding := l.catalog.selection.binding(id)
	state, err := l.env.tvGuideState(q, channel, binding)
	if err != nil {
		return out, "", err
	}
	if state.status != "matched" || !truthy(state.id) {
		return out, episodeGuideUnavailable, nil
	}
	row, err := firstRow(q, `SELECT p.*,r.ratings,e.namespace,e.evidence episode_evidence FROM tv_programmes p
		LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
		LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id WHERE p.id=? AND p.channel_id=?`, programme, id)
	if err != nil {
		return out, "", err
	}
	if row == nil {
		return out, dvrGuideMissing, nil
	}
	if row["episode_evidence"].IsNull() {
		return out, episodeGuideNone, nil
	}
	namespace := digestText("guide-episode-evidence:" + l.env.guideKey + ":" + api.JSString(state.id) + binding)[:32]
	if !jsEqual(row["namespace"], namespace) {
		return out, episodeGuideSource, nil
	}
	evidence, err := parseDVREpisodeEvidence(tunerRowText(row, "episode_evidence"))
	return dvrEpisodeEvidence{programme: row, evidence: evidence, namespace: namespace}, "", err
}

type dvrEpisodeIdentity struct {
	dvrEpisodeEvidence
	key, class    string
	guard         episodeCoordinateGuard
	link, episode media.Row
	title         media.Row
}

func (l *liveRoutes) nativeEpisodeIdentity(q recordingQueries, channel media.Row, programme string) (dvrEpisodeIdentity, []string, string, error) {
	found, reason, err := l.currentDVREpisodeEvidence(q, channel, programme)
	out := dvrEpisodeIdentity{dvrEpisodeEvidence: found}
	if err != nil || reason != "" {
		return out, nil, reason, err
	}
	items, reason := scopedEpisodeIDs(found.evidence)
	if reason != "" {
		return out, nil, reason, nil
	}
	type reviewedLink struct {
		row        media.Row
		key, class string
	}
	links := make([]reviewedLink, 0, len(items))
	titles := make([]string, 0, len(items))
	targets := make(map[[2]string]bool)
	for _, item := range items {
		key := episodeIdentityKey(found.namespace, item)
		link, err := currentDVREpisodeLink(q, key)
		if err != nil {
			return out, nil, "", err
		}
		if link != nil {
			links = append(links, reviewedLink{link, key, item.kind})
			title, episode := tunerRowText(link, "title_id"), tunerRowText(link, "episode_id")
			if !slices.Contains(titles, title) {
				titles = append(titles, title)
			}
			targets[[2]string{title, episode}] = true
		}
	}
	if len(links) == 0 {
		return out, nil, episodeGuideUnlinked, nil
	}
	if len(targets) > 1 {
		return out, titles, episodeGuideConflicting, nil
	}
	out.guard = episodeGuard(found.evidence)
	for _, link := range links {
		var reviewed episodeCoordinateGuard
		if json.Unmarshal([]byte(tunerRowText(link.row, "guard")), &reviewed) != nil {
			return out, titles, "", api.ErrUnproven
		}
		if !sameEpisodeGuard(reviewed, out.guard) {
			return out, titles, episodeGuideDrift, nil
		}
	}
	out.link, out.key, out.class = links[0].row, links[0].key, links[0].class
	out.episode, out.title, err = linkedDVREpisode(q, out.link)
	if err != nil {
		return out, titles, "", err
	}
	if out.episode == nil || out.title == nil {
		return out, titles, episodeNativeChanged, nil
	}
	return out, titles, "", nil
}

func currentDVREpisodeLink(q recordingQueries, key string) (media.Row, error) {
	return firstRow(q, "SELECT * FROM dvr_episode_links WHERE identity_key=? AND state='current'", key)
}

func linkedDVREpisode(q recordingQueries, link media.Row) (media.Row, media.Row, error) {
	episode, err := firstRow(q, "SELECT * FROM episodes WHERE id=? AND title_id=? AND season=? AND number=?",
		link["episode_id"].JS(), link["title_id"].JS(), link["native_season"].JS(), link["native_number"].JS())
	if err != nil || episode == nil {
		return episode, nil, err
	}
	title, err := firstRow(q, "SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0", link["title_id"].JS())
	return episode, title, err
}

func dvrEpisodeSnapshot(q recordingQueries, recording string) (media.Row, error) {
	table, err := firstRow(q, "SELECT 1 FROM sqlite_master WHERE name='dvr_recording_episode_identity' AND type='table'")
	if err != nil || table == nil {
		return nil, err
	}
	return firstRow(q, "SELECT * FROM dvr_recording_episode_identity WHERE recording_id=?", recording)
}

func dvrEpisodeClaim(q recordingQueries, profile, episode, except string, includeScheduled bool) (media.Row, error) {
	return firstRow(q, `SELECT r.id,r.state,s.rule_id,s.programme_id
		FROM dvr_recording_episode_identity s JOIN dvr_recordings r ON r.id=s.recording_id
		WHERE s.profile_id=? AND r.profile_id=s.profile_id AND s.episode_id=? AND r.id<>?
		AND (r.state IN ('recording','complete') OR (? AND r.state='scheduled')) ORDER BY r.created_at,r.id LIMIT 1`,
		profile, episode, except, includeScheduled)
}

func (l *liveRoutes) readCaptureEpisodeCheck(s *api.Scope, recording, channel string) (string, bool, error) {
	snapshot, err := dvrEpisodeSnapshot(s, recording)
	if err != nil || snapshot == nil {
		return "", false, err
	}
	r, err := recordingRow(s, recording)
	if err != nil {
		return "", true, err
	}
	row, err := firstRow(s, "SELECT * FROM tv_channels WHERE id=? AND present=1", channel)
	if err != nil {
		return "", true, err
	}
	programme := tunerRowText(snapshot, "programme_id")
	if row == nil || !jsEqual(r["programme_id"], programme) {
		return dvrGuideMissing, true, nil
	}
	found, _, reason, err := l.nativeEpisodeIdentity(s, row, programme)
	if err != nil || reason != "" {
		return reason, true, err
	}
	if !jsEqual(snapshot["link_id"], tunerRowText(found.link, "id")) || !jsEqual(snapshot["identity_key"], found.key) ||
		!jsEqual(snapshot["namespace"], found.namespace) || !jsEqual(snapshot["episode_id"], tunerRowText(found.episode, "id")) {
		return episodeLinkChanged, true, nil
	}
	if !s.AgeAllows(found.title["age_rating"]) {
		return episodeContentAccess, true, nil
	}
	claim, err := dvrEpisodeClaim(s, tunerRowText(snapshot, "profile_id"), tunerRowText(snapshot, "episode_id"), recording, false)
	if err != nil {
		return "", true, err
	}
	if claim != nil {
		return episodeAlreadyClaimed, true, nil
	}
	return "", true, nil
}

func writeDVREpisodeSnapshot(w *api.Writing, identity dvrEpisodeIdentity, recording, rule, channel, source string) error {
	guard, err := jsjson.Marshal(identity.guard)
	if err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO dvr_recording_episode_identity
		(recording_id,profile_id,rule_id,programme_id,channel_id,link_id,identity_key,namespace,
		identity_class,guard,title_id,episode_id,native_season,native_number,series_name,episode_name,source_key,created_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		recording, w.Profile.ID, rule, identity.programme["id"].JS(), channel, identity.link["id"].JS(), identity.key,
		identity.namespace, identity.class, string(guard), identity.title["id"].JS(), identity.episode["id"].JS(),
		identity.episode["season"].JS(), identity.episode["number"].JS(), identity.title["name"].JS(), identity.episode["name"].JS(),
		source, w.Now())
	return err
}
