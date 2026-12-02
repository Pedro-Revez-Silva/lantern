package routes

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	"lantern/internal/api"
	"lantern/internal/dvr"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const trimLease = 30000
const trimAttempts = 3

type trimJob struct {
	id, token, copy string
	claim           *api.Claim
	trim            *dvrTrim
}

func (d *DVRCapture) DispatchEdit(ctx context.Context, job string) (bool, error) {
	if d.trim == nil {
		return false, errors.New("DVR trims have not started")
	}
	return d.trim.dispatchJob(ctx, job)
}

func (t *dvrTrim) signal() {
	select {
	case t.wake <- struct{}{}:
	default:
	}
}

func (t *dvrTrim) interrupt(id string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.job == id {
		t.cancel()
	}
}

func (t *dvrTrim) run(ctx context.Context) {
	timer := time.NewTicker(2 * time.Second)
	defer timer.Stop()
	t.signal()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		case <-t.wake:
		}
		_, _ = t.dispatchJob(ctx, "")
	}
}

func (t *dvrTrim) dispatchJob(ctx context.Context, jobID string) (bool, error) {
	t.dispatch.Lock()
	defer t.dispatch.Unlock()
	if err := t.dvr.live.checkOwner(); err != nil {
		return false, err
	}
	t.mu.Lock()
	busy := t.job != ""
	t.mu.Unlock()
	if busy {
		return false, nil
	}
	var row media.Row
	err := t.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if _, err := b.Exec(`UPDATE dvr_edit_jobs SET state=CASE WHEN attempts>=? THEN 'failed' ELSE 'retry' END,
			phase=CASE WHEN attempts>=? THEN 'done' ELSE 'waiting' END, lease_owner=NULL,lease_until=0,next_at=?,
			message=CASE WHEN attempts>=? THEN 'The trim was interrupted too many times. No copy was saved; the original is unchanged.'
			ELSE 'The trim was interrupted and will start again. The original is unchanged.' END,updated_at=?
			WHERE state='running' AND lease_until<?`, trimAttempts, trimAttempts, b.Now(), trimAttempts, b.Now(), b.Now()); err != nil {
			return err
		}
		var err error
		row, err = firstRow(b, `SELECT id,source_id FROM dvr_edit_jobs WHERE state IN ('queued','retry')
			AND next_at<=? AND (?='' OR id=?) ORDER BY created_at,id LIMIT 1`, b.Now(), jobID, jobID)
		return err
	})
	if err != nil || row == nil {
		return false, err
	}
	id, source := tunerRowText(row, "id"), tunerRowText(row, "source_id")
	job := trimJob{id: id, token: newID(), copy: newID(), trim: t}
	job.claim, err = t.kernel.AcquireIOClaim(ctx, "trim", []api.ClaimResource{api.RecordingScope(source), api.RecordingScope(job.copy)})
	if err != nil {
		var problem *api.Error
		if errors.As(err, &problem) && problem.Status == 409 {
			err = t.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				_, err := b.Exec(`UPDATE dvr_edit_jobs SET next_at=?,message='Media maintenance is using this recording. The trim will retry.'
					WHERE id=? AND state IN ('queued','retry')`, b.Now()+2000, id)
				return err
			})
		}
		return false, err
	}
	handedOff := false
	defer func() {
		if !handedOff {
			job.claim.Release()
		}
	}()
	var claimed bool
	err = t.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if err := job.claim.CheckBackground(b); err != nil {
			return err
		}
		result, err := b.Exec(`UPDATE dvr_edit_jobs SET state='running',phase='checking',progress=0,attempts=attempts+1,
			lease_owner=?,lease_until=?,message='Checking the original recording.',updated_at=? WHERE id=?
			AND state IN ('queued','retry') AND next_at<=?`, job.token, b.Now()+trimLease, b.Now(), id, b.Now())
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		claimed = count == 1
		return err
	})
	if err != nil || !claimed {
		return false, err
	}
	jobCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	t.mu.Lock()
	t.job, t.cancel = id, cancel
	t.mu.Unlock()
	handedOff = t.kernel.Go(func(life context.Context) {
		defer func() {
			cancel()
			job.claim.Release()
			t.mu.Lock()
			t.job, t.cancel = "", nil
			t.mu.Unlock()
			t.signal()
		}()
		defer context.AfterFunc(life, cancel)()
		defer context.AfterFunc(job.claim.Context(), cancel)()
		err := job.execute(jobCtx, cancel)
		if err != nil {
			job.settle(life.Err() != nil, err)
		}
	})
	if !handedOff {
		cancel()
		t.mu.Lock()
		t.job, t.cancel = "", nil
		t.mu.Unlock()
		job.settle(true, api.Fail(499, "The server is stopping; the trim will resume."))
	}
	return handedOff, nil
}

func (j trimJob) authority(b *api.Background) (media.Row, trimSource, error) {
	if err := j.trim.dvr.live.checkOwner(); err != nil {
		return nil, trimSource{}, err
	}
	if err := j.claim.CheckBackground(b); err != nil {
		return nil, trimSource{}, err
	}
	job, err := firstRow(b, "SELECT * FROM dvr_edit_jobs WHERE id=? AND lease_owner=? AND lease_until>=? AND state='running'", j.id, j.token, b.Now())
	if err != nil {
		return nil, trimSource{}, err
	}
	if job == nil {
		return nil, trimSource{}, api.Fail(499, "The trim was cancelled.")
	}
	p, err := captureOwner(b, tunerRowText(job, "requester_id"))
	if err != nil {
		return nil, trimSource{}, err
	}
	row, err := recordingRow(b, tunerRowText(job, "source_id"))
	if err != nil {
		return nil, trimSource{}, err
	}
	source, err := j.trim.dvr.trimSource(&b.As(p).Scope, row, true)
	if err != nil {
		return nil, trimSource{}, err
	}
	if source.revision != tunerRowText(job, "source_revision") {
		return nil, trimSource{}, api.Fail(409, "The original recording changed while trimming. Review the trim again.")
	}
	return job, source, nil
}

func (j trimJob) phase(ctx context.Context, phase, message string) error {
	return j.trim.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if _, _, err := j.authority(b); err != nil {
			return err
		}
		_, err := b.Exec("UPDATE dvr_edit_jobs SET phase=?,message=?,updated_at=? WHERE id=? AND lease_owner=?",
			phase, message, b.Now(), j.id, j.token)
		return err
	})
}

func (j trimJob) execute(ctx context.Context, cancel context.CancelFunc) (result error) {
	heartbeat, stopped := make(chan error, 1), make(chan struct{})
	if !j.trim.kernel.Go(func(context.Context) {
		defer close(stopped)
		timer := time.NewTicker(5 * time.Second)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				err := j.trim.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
					if _, _, err := j.authority(b); err != nil {
						return err
					}
					_, err := b.Exec("UPDATE dvr_edit_jobs SET lease_until=? WHERE id=? AND lease_owner=?", b.Now()+trimLease, j.id, j.token)
					return err
				})
				if err != nil && ctx.Err() == nil {
					heartbeat <- err
					cancel()
					return
				}
			}
		}
	}) {
		return api.Fail(499, "The server is stopping; the trim will resume.")
	}
	defer func() {
		interrupted := ctx.Err() != nil
		cancel()
		<-stopped
		select {
		case err := <-heartbeat:
			result = err
		default:
			if interrupted && result != nil {
				result = api.Fail(499, "The trim was cancelled.")
			}
		}
	}()
	var row media.Row
	var source trimSource
	if err := j.trim.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		row, source, err = j.authority(b)
		return err
	}); err != nil {
		return err
	}
	work, err := j.trim.openTrimWork(source.storage, "job-"+j.id+"-"+j.token)
	if err != nil {
		return err
	}
	defer work.close()
	if err := j.phase(ctx, "checking", "Checking the original recording and the reviewed frames."); err != nil {
		return err
	}
	requested := trimRange{api.Number(row["requested_start"].JS()), api.Number(row["requested_end"].JS())}
	plan, err := j.trim.analyseTrim(ctx, j.claim, source, work.root, requested)
	if err != nil {
		return err
	}
	if plan.preview.Confirmation != tunerRowText(row, "confirmation") {
		return api.Fail(409, "The recording, the requester’s access or the selected frames changed. Review the trim again.")
	}
	phase := func(name, message string) error { return j.phase(ctx, name, message) }
	progress := func(value float64) {
		_ = j.trim.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
			_, err := b.Exec("UPDATE dvr_edit_jobs SET progress=?,updated_at=? WHERE id=? AND lease_owner=?",
				value, b.Now(), j.id, j.token)
			return err
		})
	}
	encoded, err := j.trim.encodeTrim(ctx, j.claim, work, plan, phase, progress)
	defer encoded.close()
	if err != nil {
		return err
	}
	return j.publish(ctx, plan, encoded)
}

func (j trimJob) publish(ctx context.Context, plan trimPlan, output trimEncoded) error {
	if err := j.phase(ctx, "publishing", "Saving the copy to the archive."); err != nil {
		return err
	}
	env := j.trim.dvr.live.env
	archive := &j.trim.dvr.worker.archive
	used, err := archive.Usage(env.media, plan.source.storage)
	if err != nil {
		return trimArchiveError(err)
	}
	var needed int64
	for _, track := range output.tracks {
		for _, part := range track.parts {
			needed += (part.size + 4095) / 4096 * 4096
		}
	}
	maximum := api.Number(env.maximumBytes)
	if float64(used+needed) > maximum {
		return api.Fail(507, "Recording storage is full. No copy was saved; the original is unchanged.")
	}
	var held []*api.Claim
	defer func() {
		for _, claim := range held {
			claim.Release()
		}
	}()
	for i := range output.tracks {
		for k := range output.tracks[i].parts {
			part := &output.tracks[i].parts[k]
			data, err := part.bytes(output.out)
			if err != nil {
				return err
			}
			part.hash = media.ArchiveHash(data)
			claim, err := j.trim.kernel.AcquireIOClaim(ctx, "trim", []api.ClaimResource{api.AssetScope(part.hash)})
			if err != nil {
				return err
			}
			held = append(held, claim)
			check := func() error {
				return j.trim.kernel.BackgroundRead(ctx, func(b *api.Background) error {
					if err := j.claim.CheckBackground(b); err != nil {
						return err
					}
					return claim.CheckBackground(b)
				})
			}
			if err := archive.Publish(env.media, plan.source.storage, maximum, part.hash, data, check); err != nil {
				return trimArchiveError(err)
			}
		}
	}
	return j.trim.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		job, source, err := j.authority(b)
		if err != nil {
			return err
		}
		for _, claim := range held {
			if err := claim.CheckBackground(b); err != nil {
				return err
			}
		}
		if !jsEqual(job["confirmation"], plan.preview.Confirmation) {
			return api.Fail(409, "The trim changed.")
		}
		return j.commitCopy(b, source, job, plan, output)
	})
}

func trimArchiveError(err error) error {
	var refusal *media.Refusal
	if !errors.As(err, &refusal) {
		return err
	}
	return api.Fail(refusal.Status, refusal.Message)
}

func (j trimJob) commitCopy(b *api.Background, source trimSource, job media.Row, p trimPlan, output trimEncoded) error {
	link, err := firstRow(b, "SELECT recording_id FROM dvr_edit_links WHERE source_id=? AND range_key=?", source.row["id"].JS(), p.rangeKey)
	if err != nil {
		return err
	}
	if link != nil {
		return api.Fail(409, "A trimmed copy of exactly these frames already exists. Open it from the original’s trims.")
	}
	now := b.Now()
	sourceEnd := api.Number(source.row["ends_at"].JS())
	start := min(trimRound(api.Number(api.AddNumber(source.row["starts_at"].JS(), p.preview.Start.Time*1000))), sourceEnd-1)
	end := max(start+1, min(sourceEnd, start+trimRound(p.preview.Duration*1000), float64(now)))
	tracks := make([]dvr.Track, 0, len(output.tracks))
	for _, track := range output.tracks {
		tracks = append(tracks, track.Track)
	}
	title := tunerRowText(source.row, "title")
	if _, err := b.Exec(`INSERT INTO dvr_recordings (id,profile_id,channel_id,programme_id,title,description,starts_at,ends_at,age_rating,
		source_key,state,message,master,lease_owner,lease_until,retry_at,created_at,updated_at,padding_before,padding_after,priority)
		VALUES (?,?,?,NULL,?,?,?,?,?,?,'complete',?,?,NULL,0,0,?,?,0,0,?)`, j.copy, source.row["profile_id"].JS(),
		source.row["channel_id"].JS(), p.preview.Title, source.row["description"].JS(), start, end, source.age, source.row["source_key"].JS(),
		"Trimmed copy of “"+title+"”. The original is unchanged.", dvr.Master(j.copy, tracks), now, now, source.row["priority"].JS()); err != nil {
		return err
	}
	for i, track := range output.tracks {
		id := dvr.TrackID(j.copy, i)
		attrs, err := jsjson.Marshal(track.Attributes)
		if err != nil {
			return err
		}
		if _, err := b.Exec("INSERT INTO dvr_tracks VALUES (?,?,?,?,?)", id, j.copy, i, track.Kind, string(attrs)); err != nil {
			return err
		}
		var elapsed float64
		for k, part := range track.parts {
			key, err := jsjson.Marshal([]any{j.id, id, k})
			if err != nil {
				return err
			}
			var wall any
			if p.wallStart != nil {
				wall = trimRound(*p.wallStart + elapsed*1000)
			}
			if _, err := b.Exec("INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
				newID(), id, j.id, digestText(string(key)), part.hash, part.duration, wall, 0, nil, nil, nil, now); err != nil {
				return err
			}
			elapsed += part.duration
		}
	}
	sourceTracks := []string{p.top.id}
	for _, audio := range p.audio {
		sourceTracks = append(sourceTracks, audio.track.id)
	}
	for _, subtitle := range p.subs {
		sourceTracks = append(sourceTracks, subtitle.id)
	}
	omitted := make([][]string, 0, len(p.omitted))
	for _, track := range p.omitted {
		omitted = append(omitted, []string{track.track.id, track.action})
	}
	provenance := jsjson.NewObject()
	provenance.Set("version", "lantern-trim-v1")
	provenance.Set("requester", job["requester_id"].JS())
	provenance.Set("section", p.section)
	provenance.Set("startPts", p.preview.Start.pts)
	provenance.Set("endPts", p.preview.End.pts)
	provenance.Set("timeBase", p.timeBase)
	provenance.Set("sourceTracks", sourceTracks)
	provenance.Set("omitted", omitted)
	raw, err := jsjson.Marshal(provenance)
	if err != nil {
		return err
	}
	sourceID := tunerRowText(source.row, "id")
	if _, err := b.Exec("INSERT INTO dvr_edit_links VALUES (?,?,?,?,?,?,?,?,?,?)", j.copy, sourceID, j.id, p.preview.Start.Time,
		p.preview.End.Time, output.frames, source.revision, p.rangeKey, string(raw), now); err != nil {
		return err
	}
	span := trimTime(p.preview.Start.Time) + "–" + trimTime(p.preview.End.Time)
	if err := captureEvent(b, j.copy, "trimmed", fmt.Sprintf("Trimmed copy of “%s” (%s, %d frames). The original recording, its media and viewing history are unchanged.", title, span, output.frames)); err != nil {
		return err
	}
	if err := captureEvent(b, sourceID, "trim-copy", fmt.Sprintf("A trimmed copy (%s) was saved as a new recording. This recording is unchanged.", span)); err != nil {
		return err
	}
	_, err = b.Exec(`UPDATE dvr_edit_jobs SET state='complete',phase='done',progress=1,frames=?,copy_id=?,lease_owner=NULL,lease_until=0,
		message='Saved as a new recording. The original is unchanged.',updated_at=? WHERE id=? AND lease_owner=?`,
		output.frames, j.copy, now, j.id, j.token)
	return err
}

var trimNothingSaved = regexp.MustCompile(`\s*Nothing was saved\.?$`)

func (j trimJob) settle(stopping bool, failure error) {
	problem := &api.Error{Status: 503, Message: "The trim could not finish."}
	var typed *api.Error
	if errors.As(failure, &typed) {
		problem = typed
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = j.trim.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		job, err := firstRow(b, "SELECT attempts FROM dvr_edit_jobs WHERE id=? AND lease_owner=? AND state='running'", j.id, j.token)
		if err != nil || job == nil {
			return err
		}
		attempts := tunerRowInt(job, "attempts")
		state, phase, next := "failed", "done", int64(0)
		message := trimNothingSaved.ReplaceAllString(problem.Message, "") + " No copy was saved; the original is unchanged."
		switch {
		case problem.Status == 499 && stopping:
			state, phase = "queued", "waiting"
			message = "The server stopped; the trim will start again. The original is unchanged."
		case problem.Status >= 500 && problem.Status != 507 && attempts < trimAttempts:
			state, phase, next = "retry", "waiting", b.Now()+15000*attempts
			message = problem.Message + " Lantern will try again. The original is unchanged."
		case problem.Status == 499:
			state = "cancelled"
		}
		retryable := 0
		if problem.Status >= 500 || problem.Status == 499 {
			retryable = 1
		}
		_, err = b.Exec(`UPDATE dvr_edit_jobs SET state=?,phase=?,lease_owner=NULL,lease_until=0,next_at=?,retryable=?,message=?,updated_at=?
			WHERE id=? AND lease_owner=?`, state, phase, next, retryable, message, b.Now(), j.id, j.token)
		return err
	})
}
