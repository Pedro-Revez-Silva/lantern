package routes

import (
	"context"
	"errors"
	"math"
	"net/url"

	"lantern/internal/api"
	"lantern/internal/dvr"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (r *captureRun) checkAdmission(ctx context.Context) error {
	return r.kernel.BackgroundRead(ctx, r.verifyAdmission)
}

func (r *captureRun) verifyAdmission(b *api.Background) error {
	if _, err := r.authority(b); err != nil {
		return err
	}
	if now := float64(b.Now()); r.starts > now || r.ends <= now {
		return api.Fail(409, "The recording window changed.")
	}
	return nil
}

func episodeIdentityRefusal(reason string) error {
	return api.Fail(403, "Not captured: this schedule records a reviewed Lantern episode link. "+reason+" Retry to check the guide again.")
}

func (r *captureRun) episodeAdmission(ctx context.Context) error {
	var present bool
	err := r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := dvrEpisodeSnapshot(b, r.recording)
		present = row != nil
		return err
	})
	if err != nil || !present {
		return err
	}
	var reason string
	err = r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		actor, err := r.authority(b)
		if err != nil {
			return err
		}
		rechecked, found, err := r.live.readCaptureEpisodeCheck(&b.As(actor).Scope, r.recording, r.channel)
		if err != nil || !found {
			return err
		}
		reason = rechecked
		var at, message any
		if reason != "" {
			at, message = b.Now(), reason
		}
		_, err = b.Exec("UPDATE dvr_recording_episode_identity SET refused_at=?,refused_reason=? WHERE recording_id=?",
			at, message, r.recording)
		return err
	})
	if err == nil && reason != "" {
		return episodeIdentityRefusal(reason)
	}
	return err
}

func (r *captureRun) guideAdmission(ctx context.Context) error {
	var reason string
	err := r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if _, err := r.authority(b); err != nil {
			return err
		}
		var found bool
		var err error
		reason, found, err = r.guideAdmissionProblem(b)
		if err != nil || !found {
			return err
		}
		var at, message any
		if reason != "" {
			at, message = b.Now(), reason
		}
		_, err = b.Exec("UPDATE dvr_recording_guide_policy SET refused_at=?,refused_reason=? WHERE recording_id=?", at, message, r.recording)
		return err
	})
	if err == nil && reason != "" {
		return api.Fail(403, "Not captured: this schedule records only broadcasts the guide labels as new. "+reason+" Retry to check the guide again.")
	}
	return err
}

func (r *captureRun) readGuideAdmission(q recordingQueries) (string, error) {
	reason, _, err := r.guideAdmissionProblem(q)
	return reason, err
}

func (r *captureRun) guideAdmissionProblem(q recordingQueries) (string, bool, error) {
	snapshot, err := firstRow(q, "SELECT * FROM dvr_recording_guide_policy WHERE recording_id=?", r.recording)
	if err != nil || !jsEqual(snapshot["policy"], "guide-new-only") {
		return "", false, err
	}
	recording, err := recordingRow(q, r.recording)
	if err != nil {
		return "", true, err
	}
	programme, ok := snapshot["programme_id"].Text()
	if !ok {
		return "", true, api.ErrUnproven
	}
	if !jsEqual(recording["programme_id"], programme) {
		return "The guide no longer lists this airing.", true, nil
	}
	reason, err := r.guidePolicyProblem(q, programme, snapshot["namespace"].JS())
	return reason, true, err
}

func (r *captureRun) guidePolicyProblem(q recordingQueries, programme string, expected any) (string, error) {
	channel, err := firstRow(q, "SELECT * FROM tv_channels WHERE id=? AND present=1", r.channel)
	if err != nil {
		return "", err
	}
	if channel == nil {
		return dvrGuideMissing, nil
	}
	namespace, reason, err := r.live.guideEvidenceForDVR(q, channel, programme)
	if err == nil && reason == "" && expected != namespace {
		reason = dvrGuideSource
	}
	return reason, err
}

func (l *liveRoutes) guideEvidenceForDVR(q recordingQueries, channel media.Row, programme string) (string, string, error) {
	id := tunerRowText(channel, "id")
	env := l.env
	binding := l.catalog.selection.binding(id)
	state, err := env.tvGuideState(q, channel, binding)
	if err != nil {
		return "", "", err
	}
	if state.status != "matched" || !truthy(state.id) {
		return "", dvrGuideUnavailable, nil
	}
	row, err := firstRow(q, `SELECT p.id,e.programme_id evidence_id,e.namespace,e.newness FROM tv_programmes p
		LEFT JOIN tv_programme_episode_evidence e ON p.id=e.programme_id WHERE p.id=? AND p.channel_id=?`, programme, id)
	if err != nil {
		return "", "", err
	}
	if row == nil {
		return "", dvrGuideMissing, nil
	}
	namespace := digestText("guide-episode-evidence:" + env.guideKey + ":" + api.JSString(state.id) + binding)[:32]
	if !row["evidence_id"].IsNull() && !jsEqual(row["namespace"], namespace) {
		return "", dvrGuideSource, nil
	}
	switch row["newness"].JS() {
	case "new":
		return namespace, "", nil
	case "repeat":
		return "", dvrGuideRepeat, nil
	case "conflicting":
		return "", dvrGuideConflicting, nil
	default:
		return "", dvrGuideUnknown, nil
	}
}

func (r *captureRun) segmentAge(b *api.Background, part dvr.Part) (any, error) {
	channel, err := firstRow(b, "SELECT * FROM tv_channels WHERE id=?", r.channel)
	if err != nil {
		return nil, err
	}
	env := r.live.env
	floor, err := env.classificationAge(channel)
	if err != nil {
		return nil, err
	}
	state, err := env.tvGuideState(b, channel, r.live.catalog.selection.binding(r.channel))
	if err != nil || state.status == "disabled" {
		return floor, err
	}
	if state.status != "matched" || part.At == nil {
		return nil, nil
	}
	end := *part.At + part.Duration*1000
	from, err := jsdate.ISOString(*part.At)
	if err != nil {
		return nil, err
	}
	until, err := jsdate.ISOString(end)
	if err != nil {
		return nil, err
	}
	entries, err := scanRows(b, `SELECT p.*,r.ratings FROM tv_programmes p
		LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id WHERE p.channel_id=?
		AND p.starts_at<? AND (p.ends_at>? OR p.ends_at IS NULL) ORDER BY p.starts_at LIMIT 101`, r.channel, until, from)
	if err != nil || len(entries) > 100 {
		return nil, err
	}
	covered, age := *part.At, floor
	for _, entry := range entries {
		start, err := captureTime(entry, "starts_at")
		if err != nil {
			return nil, err
		}
		if entry["ends_at"].IsNull() || start > covered {
			return nil, nil
		}
		end, err := captureTime(entry, "ends_at")
		if err != nil {
			return nil, err
		}
		value, err := env.programmeAge(b, floor, entry)
		if err != nil || value == nil {
			return nil, err
		}
		age, covered = math.Max(api.Number(age), api.Number(value)), max(covered, end)
	}
	if covered < end {
		return nil, nil
	}
	return age, nil
}

func captureTime(row media.Row, column string) (float64, error) {
	value, ok := row[column].Text()
	if !ok {
		return 0, api.ErrUnproven
	}
	at, ok := jsdate.Parse(value)
	if !ok {
		return 0, api.ErrUnproven
	}
	return at, nil
}

func fragmentDuplicate(q recordingQueries, track, run, key string, at *float64, asset any, native bool) (bool, error) {
	var found bool
	err := q.QueryRow(`SELECT EXISTS(SELECT 1 FROM dvr_fragments WHERE track_id=? AND
		((run_id=? AND source_key=?) OR starts_at=? OR (source_key=? AND asset=? AND (? OR (starts_at IS NULL AND ? IS NULL)))))`,
		track, run, key, at, key, asset, native, at).Scan(&found)
	return found, err
}

type heldCaptureAsset struct {
	hash  string
	claim *api.Claim
}

func (r *captureRun) putCaptureAsset(ctx context.Context, data []byte) (heldCaptureAsset, error) {
	hash := media.ArchiveHash(data)
	claim, err := r.kernel.AcquireIOClaim(ctx, "capture", []api.ClaimResource{api.AssetScope(hash)})
	if err != nil {
		return heldCaptureAsset{}, err
	}
	check := func() error {
		return r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
			if _, err := r.authority(b); err != nil {
				return err
			}
			return claim.CheckBackground(b)
		})
	}
	err = r.archive.Publish(r.live.env.media, r.identity, api.Number(r.live.env.maximumBytes), hash, data, check)
	if err != nil {
		claim.Release()
		var refusal *media.Refusal
		if errors.As(err, &refusal) {
			err = api.Fail(refusal.Status, refusal.Message)
		}
		return heldCaptureAsset{}, err
	}
	return heldCaptureAsset{hash: hash, claim: claim}, nil
}

func (r *captureRun) capturePart(ctx context.Context, source captureProvider, base *url.URL, track string, part dvr.Part) (bool, error) {
	raw, err := jsjson.Marshal([]any{part.Sequence, part.URI, part.Range})
	if err != nil {
		return false, err
	}
	key := digestText(string(raw))
	var duplicate bool
	err = r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		duplicate, err = fragmentDuplicate(b, track, r.run, key, part.At, nil, false)
		if err != nil || duplicate {
			return err
		}
		_, err = r.fragmentAuthority(b, part)
		return err
	})
	if err != nil || duplicate {
		return false, err
	}
	if part.Map != nil && part.Key != nil {
		return false, api.Fail(502, "Encrypted initialization fragments are not supported by recording yet.")
	}
	var held []heldCaptureAsset
	defer func() {
		for _, asset := range held {
			asset.claim.Release()
		}
	}()
	put := func(bytes []byte) (string, error) {
		asset, err := r.putCaptureAsset(ctx, bytes)
		if err != nil {
			return "", err
		}
		held = append(held, asset)
		return asset.hash, nil
	}
	bytes, err := source.asset(ctx, base, part.Resource)
	if err != nil {
		return false, err
	}
	native := source.transport != nil
	if part.At == nil || native {
		err = r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
			var err error
			duplicate, err = fragmentDuplicate(b, track, r.run, key, part.At, media.ArchiveHash(bytes), native)
			return err
		})
		if err != nil || duplicate {
			return false, err
		}
	}
	asset, err := put(bytes)
	if err != nil {
		return false, err
	}
	var init, keyAsset, iv any
	if part.Map != nil {
		bytes, err := source.asset(ctx, base, *part.Map)
		if err != nil {
			return false, err
		}
		init, err = put(bytes)
		if err != nil {
			return false, err
		}
	}
	if part.Key != nil {
		bytes, err := source.asset(ctx, base, dvr.Resource{URI: part.Key.URI})
		if err != nil {
			return false, err
		}
		if len(bytes) != 16 {
			return false, api.Fail(502, "A recording key is not a valid AES-128 key.")
		}
		keyAsset, err = put(bytes)
		if err != nil {
			return false, err
		}
		iv = part.Key.IV
	}
	err = r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		age, err := r.fragmentAuthority(b, part)
		if err != nil {
			return err
		}
		for _, asset := range held {
			if err := asset.claim.CheckBackground(b); err != nil {
				return err
			}
		}
		duplicate, err = fragmentDuplicate(b, track, r.run, key, part.At, asset, native)
		if err != nil || duplicate {
			return err
		}
		_, err = b.Exec("UPDATE dvr_recordings SET age_rating=MAX(age_rating,?),updated_at=? WHERE id=?", age, b.Now(), r.recording)
		if err != nil {
			return err
		}
		_, err = b.Exec("INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
			newID(), track, r.run, key, asset, part.Duration, part.At, part.Discontinuity, init, keyAsset, iv, b.Now())
		return err
	})
	return err == nil && !duplicate, err
}

func (r *captureRun) fragmentAuthority(b *api.Background, part dvr.Part) (any, error) {
	actor, err := r.authority(b)
	if err != nil {
		return nil, err
	}
	age, err := r.segmentAge(b, part)
	if err == nil && !recordingAllowed(actor, age) {
		err = api.Fail(403, captureFragmentLimit)
	}
	return age, err
}
