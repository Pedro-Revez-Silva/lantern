package routes

import (
	"crypto/rand"
	"encoding/hex"
	"math"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	messageRangeMode    = "Reviewed episode ranges play in Auto only: Original and Remux would expose the whole combined file."
	messageRangeCaption = "This caption track was not part of this episode’s review, so it cannot be burned in. Choose Off or a text caption."
	messageRangeForced  = "This caption track marks none of this episode’s captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off."
	reviewedGrantTTL    = 12 * 3600000
)

type playbackExpectation struct {
	title   string
	episode any
	segment string
}

type vodRangeSource struct {
	id, set, digest string
	plan            vod.ReviewedPlan
}

type ownedSidecar struct {
	id, path string
	identity syscall.Stat_t
}

func versionMediaItem(s *api.Scope, title string, episode any) error {
	if _, err := s.TitleRow(title); err != nil {
		return err
	}
	row, err := firstRow(s, "SELECT kind FROM titles WHERE id=?", title)
	if err != nil {
		return err
	}
	kind, _ := row["kind"].Text()
	switch kind {
	case "series":
		if !vod.Truthy(episode) {
			return api.Fail(400, "Choose an episode.")
		}
		row, err := firstRow(s, "SELECT id FROM episodes WHERE id=? AND title_id=?", episode, title)
		if err != nil {
			return err
		}
		if row != nil {
			return nil
		}
	case "movie":
		if !vod.Truthy(episode) {
			return nil
		}
	default:
		return api.ErrUnproven
	}
	return api.Fail(404, "This episode is not available for this title.")
}

func rangeRows(q media.DB, fileID string, expected playbackExpectation) (media.Row, error) {
	return firstRow(q, `SELECT c.*,s.id AS segment_id,s.first_frame,s.end_frame,s.episode_id
		FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id
		WHERE s.id=? AND c.file_id=? AND c.title_id=? AND s.title_id=? AND s.episode_id=?`,
		expected.segment, fileID, expected.title, expected.title, expected.episode)
}

func checkRangeRows(q media.DB, ref sourceRef) (media.Row, error) {
	row, err := rangeRows(q, ref.fileID, *ref.expected)
	if err != nil {
		return nil, err
	}
	rangeSource := ref.reviewed
	if row == nil || !jsEqual(row["id"], rangeSource.set) || !jsEqual(row["timeline_digest"], rangeSource.digest) ||
		!vod.JSEqual(row["first_frame"].JS(), float64(rangeSource.plan.First)) || !vod.JSEqual(row["end_frame"].JS(), float64(rangeSource.plan.End)) {
		return nil, api.Fail(409, messageSourceChanged)
	}
	return row, nil
}

func sameReviewedRange(a, b *vodRangeSource) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.set == b.set && a.id == b.id && a.digest == b.digest && a.plan.First == b.plan.First && a.plan.End == b.plan.End
}

func reviewedBitmapCapability(stream, video any, duration float64, formatStart any, reviewed *vodRangeSource) *vod.Capability {
	allowed := vod.BitmapCapability(stream, video, duration, formatStart)
	if reviewed == nil || allowed == nil || !allowed.Available {
		return allowed
	}
	for _, track := range reviewed.plan.Timeline.Subtitles {
		if vod.JSEqual(vod.Optional(stream, "index"), float64(track.Index)) && vod.JSEqual(vod.Optional(stream, "codec_name"), track.Codec) {
			return allowed
		}
	}
	return &vod.Capability{Reason: messageRangeCaption}
}

func reviewedTracks(r *vodRangeSource, video any, streams []any, audio []vod.Track) ([]vod.Track, error) {
	timeline := r.plan.Timeline
	tracked := timeline.Video
	if !vod.JSEqual(vod.Optional(video, "index"), float64(tracked.Index)) || !vod.JSEqual(vod.Optional(video, "codec_name"), tracked.Codec) ||
		api.Number(vod.Optional(video, "width")) != float64(tracked.Width) || api.Number(vod.Optional(video, "height")) != float64(tracked.Height) {
		return nil, api.Fail(409, messageSourceReopen)
	}
	for _, index := range timeline.Audio {
		if !slices.ContainsFunc(streams, func(stream any) bool {
			return vod.JSEqual(vod.Optional(stream, "index"), float64(index.Index)) && vod.JSEqual(vod.Optional(stream, "codec_type"), "audio")
		}) {
			return nil, api.Fail(409, messageSourceReopen)
		}
	}
	return slices.DeleteFunc(audio, func(track vod.Track) bool {
		return !slices.ContainsFunc(timeline.Audio, func(wanted vod.ReviewedAudio) bool { return vod.JSEqual(track.Index, float64(wanted.Index)) })
	}), nil
}

func readRangePlan(row media.Row) (vod.ReviewedPlan, error) {
	raw, ok := row["timeline"].Text()
	if !ok {
		return vod.ReviewedPlan{}, api.ErrUnproven
	}
	timeline, err := vod.ReadReviewedTimeline([]byte(raw))
	if err != nil {
		return vod.ReviewedPlan{}, api.ErrUnproven
	}
	first, firstOK := row["first_frame"].JS().(float64)
	end, endOK := row["end_frame"].JS().(float64)
	if !firstOK || !endOK || first != math.Trunc(first) || end != math.Trunc(end) || first < 0 || end <= first || end > float64(timeline.Video.Frames) {
		return vod.ReviewedPlan{}, api.ErrUnproven
	}
	return vod.ReviewedPlan{Timeline: timeline, First: int(first), End: int(end)}, nil
}

func (v vodRoutes) rangeSource(s *api.Scope, file media.Row, fileID string, expected playbackExpectation) (playbackSource, error) {
	row, err := rangeRows(s, fileID, expected)
	if err != nil {
		return playbackSource{}, err
	}
	if row == nil || !jsEqual(file["title_id"], expected.title) {
		return playbackSource{}, api.Fail(404, messageWrongItem)
	}
	if err := v.fileVisible(s, file); err != nil {
		return playbackSource{}, err
	}
	if err := versionMediaItem(s, expected.title, expected.episode); err != nil {
		return playbackSource{}, err
	}
	stored, _ := file["path"].Text()
	resolver := media.NewPointResolver(v.media, s)
	path, err := resolver.MediaPath(stored)
	if err != nil {
		return playbackSource{}, refusal(err)
	}
	identity, err := statPath(path)
	if err != nil || identity.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return playbackSource{}, api.Fail(404, messageThisFileGone)
	}
	allowed, err := resolver.ReviewedRangeAllowed(row, path, identity)
	if err != nil {
		return playbackSource{}, err
	}
	if !allowed {
		return playbackSource{}, api.Fail(404, messageThisFileGone)
	}
	plan, err := readRangePlan(row)
	if err != nil {
		return playbackSource{}, err
	}
	set, _ := row["id"].Text()
	digest, _ := row["timeline_digest"].Text()
	mtime, _ := row["mtime"].Text()
	return playbackSource{file: file, path: path, identity: identity,
		fingerprint: fingerprintOf(path, identity, mtime), binding: expected.title + "|segment:" + expected.segment,
		target:   playbackTarget{fileID: fileID, path: path, titleID: expected.title, episodeID: expected.episode},
		expected: &expected, reviewed: &vodRangeSource{id: expected.segment, set: set, digest: digest, plan: plan},
	}, nil
}

func (v vodRoutes) rangeSidecars(s *api.Scope, ref sourceRef) ([]ownedSidecar, error) {
	rows, err := scanRows(s, "SELECT id,path FROM subtitles WHERE file_id=? ORDER BY rowid LIMIT 63", ref.fileID)
	if err != nil {
		return nil, err
	}
	resolver := media.NewPointResolver(v.media, s)
	var result []ownedSidecar
	for _, row := range rows {
		id, _ := row["id"].Text()
		stored, _ := row["path"].Text()
		path, err := resolver.MediaPath(stored)
		if err != nil {
			continue
		}
		identity, err := statPath(path)
		if err == nil && identity.Mode&syscall.S_IFMT == syscall.S_IFREG {
			result = append(result, ownedSidecar{id: id, path: stored, identity: identity})
		}
	}
	return result, nil
}

func (v vodRoutes) rangeDTO(r *api.Request, s *vodSession) (*jsjson.Object, error) {
	rangeSource := s.src.reviewed
	plan := rangeSource.plan
	details := jsjson.NewObject()
	details.Set("segmentId", rangeSource.id)
	details.Set("versionKey", "segment:"+rangeSource.id)
	details.Set("timeline", "episode-relative")
	details.Set("mediaTimeOffset", float64(1024)/48000)
	details.Set("allowedModes", []string{"auto"})
	position := jsjson.NewObject()
	position.Set("start", plan.Timeline.ClockTime(float64(plan.First)))
	position.Set("end", plan.Timeline.ClockTime(float64(plan.End)))
	details.Set("sourceRange", position)
	sidecars := []*jsjson.Object{}
	err := v.live(r, func(scope *api.Scope) error {
		rows, err := scanRows(scope, "SELECT id,language,label,path FROM subtitles WHERE file_id=? ORDER BY rowid", s.fileID)
		if err != nil {
			return err
		}
		resolver := media.NewPointResolver(v.media, scope)
		for _, row := range rows {
			stored, _ := row["path"].Text()
			if _, err := resolver.MediaPath(stored); err != nil {
				continue
			}
			item := jsjson.NewObject()
			for _, key := range []string{"id", "language", "label"} {
				item.Set(key, row[key].JS())
			}
			id, _ := row["id"].Text()
			item.Set("url", "/api/playback/"+s.id+"/sidecar/"+id+".vtt?profile="+mustEncode(s.profile))
			sidecars = append(sidecars, item)
		}
		return nil
	})
	details.Set("sidecars", sidecars)
	return details, err
}

func (v vodRoutes) issueReviewedGrant(r *api.Request, s *vodSession) (string, error) {
	var random [24]byte
	_, _ = rand.Read(random[:])
	token := hex.EncodeToString(random[:])
	now := r.Now()
	name := "episode_segment_grants"
	if s.parts != nil {
		name = "episode_part_grants"
	}
	err := r.Write(func(w *api.Writing) error {
		if err := v.checkCurrentSessionRows(&w.Scope, s); err != nil {
			return err
		}
		if err := s.owner.claim.Check(&w.Scope); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM "+name+" WHERE expires_at<?", now); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM "+name+` WHERE profile_id=? AND token_hash NOT IN
			(SELECT token_hash FROM `+name+` WHERE profile_id=? ORDER BY created_at DESC,rowid DESC LIMIT 63)`, w.Profile.ID, w.Profile.ID); err != nil {
			return err
		}
		if s.parts != nil {
			_, err := w.Exec(`INSERT INTO episode_part_grants (token_hash,profile_id,device,set_id,title_id,item_id,timeline_digest,created_at,expires_at)
				VALUES (?,?,?,?,?,?,?,?,?)`, api.Digest(token), w.Profile.ID, w.Device, s.parts.id, s.parts.title, s.parts.episode, s.parts.digest, now, now+reviewedGrantTTL)
			return err
		}
		_, err := w.Exec(`INSERT INTO episode_segment_grants (token_hash,profile_id,device,segment_id,file_id,title_id,item_id,timeline_digest,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?,?,?)`, api.Digest(token), w.Profile.ID, w.Device, s.src.reviewed.id, s.fileID, s.target.titleID,
			s.target.episodeID, s.src.reviewed.digest, now, now+reviewedGrantTTL)
		return err
	})
	return token, err
}

func rangeSegmentKey(s *vodSession, level vod.PlaybackLevel, index int) string {
	r := s.src.reviewed
	audio := ""
	if s.audio != nil {
		audio = strconv.Itoa(*s.audio)
	}
	levelKey := level.ID + ":" + jsjson.FormatNumber(level.Width) + "x" + jsjson.FormatNumber(level.VideoHeight) + ":" + jsjson.FormatNumber(level.Bitrate)
	return strings.Join([]string{"segment-range-v3", strconv.Itoa(segmentContract), s.fingerprint, r.set, r.id,
		strconv.Itoa(r.plan.First), strconv.Itoa(r.plan.End), r.digest, strconv.Itoa(s.video), audio,
		levelKey, jsjson.FormatNumber(s.dto.frameRate), strconv.Itoa(index)}, "|")
}
