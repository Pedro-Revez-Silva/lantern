package routes

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

type dvrTrim struct {
	dvr      *DVRCapture
	kernel   *api.Kernel
	runner   *mediaproc.Runner
	preview  chan struct{}
	wake     chan struct{}
	dispatch sync.Mutex
	scratch  sync.Mutex
	mu       sync.Mutex
	job      string
	cancel   context.CancelFunc
}

func newDVRTrim(dvr *DVRCapture, kernel *api.Kernel) *dvrTrim {
	trim := &dvrTrim{dvr: dvr, kernel: kernel, runner: mediaproc.New(mediaproc.Config{Slots: 3}),
		preview: make(chan struct{}, 2), wake: make(chan struct{}, 1)}
	kernel.OnClose(trim.runner.Close)
	return trim
}

type trimSource struct {
	row         media.Row
	age         any
	storage     string
	revision    string
	permissions []any
	tracks      []*trimTrack
}

type trimTrack struct {
	id, kind  string
	attrs     map[string]string
	fragments []media.Row
	sections  [][]media.Row
}

func (d *DVRCapture) trimSource(s *api.Scope, row media.Row, collect bool) (trimSource, error) {
	result := trimSource{row: row}
	env := d.live.env
	var err error
	result.age, err = env.classification(s, row)
	if err != nil {
		return result, err
	}
	if !env.recordsConfig {
		return result, api.Fail(409, media.MessageArchiveUnconfigured)
	}
	p := s.Profile
	if p.AccountID == api.DemoHousehold {
		return result, api.Fail(403, "Demo profiles cannot create recordings.")
	}
	manage, err := canManageRecording(s, p, row)
	if err != nil {
		return result, err
	}
	if !manage {
		return result, api.Fail(403, "Only the recording owner, its household manager or a server administrator can trim this recording.")
	}
	if !recordingAllowed(p, result.age) {
		return result, api.Fail(403, "This recording is unavailable under your content limits.")
	}
	if !p.CanRecord {
		return result, api.Fail(403, "Recording is disabled for this profile or household.")
	}
	if _, err := captureOwnerProfile(s, tunerRowText(row, "profile_id")); err != nil {
		return result, err
	}
	id := tunerRowText(row, "id")
	state, err := recordingMediaState(s, id)
	if err != nil {
		return result, err
	}
	switch {
	case state != "available":
		return result, api.Fail(409, "This recording’s media is unavailable now.")
	case (!jsEqual(row["state"], "complete") && !jsEqual(row["state"], "partial") && !jsEqual(row["state"], "cancelled")) || row["lease_owner"].Truthy():
		return result, api.Fail(409, "Wait until this recording has finished before trimming it.")
	case tunerRowInt(row, "ends_at") > s.Now():
		return result, api.Fail(409, "This recording can still resume its window. Trim it after the window ends.")
	case !row["master"].Truthy():
		return result, api.Fail(409, "This recording has no captured media.")
	}
	empty, err := firstRow(s, `SELECT t.id FROM dvr_tracks t WHERE t.recording_id=?
		AND NOT EXISTS (SELECT 1 FROM dvr_fragments f WHERE f.track_id=t.id)
		UNION ALL SELECT ? WHERE NOT EXISTS (SELECT 1 FROM dvr_tracks WHERE recording_id=?) LIMIT 1`, id, id, id)
	if err != nil {
		return result, err
	}
	if empty != nil {
		return result, api.Fail(409, "Some tracks of this recording have no captured media.")
	}
	if !collect {
		return result, nil
	}
	result.permissions = []any{p.ID, p.AccountID, p.AgeLimit, p.CanRecord, p.IsManager, manage, true, row["profile_id"].JS()}
	storage, err := firstRow(s, "SELECT value FROM settings WHERE key='recording_storage_id'")
	if err != nil {
		return result, err
	}
	result.storage = tunerRowText(storage, "value")
	result.revision, result.tracks, err = trimSourceRevision(s, row, result.age)
	return result, err
}

func captureOwnerProfile(s *api.Scope, id string) (api.Profile, error) {
	p, found, err := s.LiveProfile(id)
	if err != nil {
		return p, err
	}
	if !found {
		return p, api.Fail(403, "The recording owner is unavailable.")
	}
	if !p.CanRecord {
		return p, api.Fail(403, "Recording is disabled for this profile or household.")
	}
	return p, nil
}

func trimSourceRevision(q recordingQueries, row media.Row, age any) (string, []*trimTrack, error) {
	tracks, err := scanRows(q, "SELECT id,track_index,kind,attributes FROM dvr_tracks WHERE recording_id=? ORDER BY track_index", row["id"].JS())
	if err != nil {
		return "", nil, err
	}
	fragments, err := scanRows(q, `SELECT f.id,f.track_id,f.run_id,f.asset,f.duration,f.starts_at,f.discontinuity,f.init_asset,f.key_asset,f.iv
		FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? ORDER BY t.track_index,f.created_at,f.rowid`, row["id"].JS())
	if err != nil {
		return "", nil, err
	}
	out := make([]*trimTrack, 0, len(tracks))
	byID := make(map[string]*trimTrack)
	trackJSON := make([]*jsjson.Object, 0, len(tracks))
	for _, row := range tracks {
		t := &trimTrack{id: tunerRowText(row, "id"), kind: tunerRowText(row, "kind")}
		if json.Unmarshal([]byte(tunerRowText(row, "attributes")), &t.attrs) != nil || t.attrs == nil {
			return "", nil, api.ErrUnproven
		}
		byID[t.id] = t
		out = append(out, t)
		trackJSON = append(trackJSON, trimRowObject(row, "id", "track_index", "kind", "attributes"))
	}
	fragmentJSON := make([]*jsjson.Object, 0, len(fragments))
	for _, row := range fragments {
		t := byID[tunerRowText(row, "track_id")]
		if t == nil {
			return "", nil, api.ErrUnproven
		}
		if len(t.sections) == 0 || !jsEqual(t.fragments[len(t.fragments)-1]["run_id"], tunerRowText(row, "run_id")) || row["discontinuity"].Truthy() {
			t.sections = append(t.sections, nil)
		}
		section := len(t.sections) - 1
		t.sections[section] = append(t.sections[section], row)
		t.fragments = append(t.fragments, row)
		fragmentJSON = append(fragmentJSON, trimRowObject(row, "id", "track_id", "run_id", "asset", "duration", "starts_at", "discontinuity", "init_asset", "key_asset", "iv"))
	}
	body, err := jsjson.Marshal([]any{row["id"].JS(), row["profile_id"].JS(), row["channel_id"].JS(), row["state"].JS(),
		row["master"].JS(), age, row["ends_at"].JS(), row["lease_owner"].JS(), row["title"].JS(), row["description"].JS(), trackJSON, fragmentJSON})
	return digestText(string(body)), out, err
}

func trimRowObject(row media.Row, fields ...string) *jsjson.Object {
	out := jsjson.NewObject()
	for _, field := range fields {
		out.Set(field, row[field].JS())
	}
	return out
}

type trimWork struct {
	parent, root *os.Root
	name         string
}

func (w trimWork) close() {
	_ = w.root.Close()
	_ = w.parent.RemoveAll(w.name)
	_ = w.parent.Close()
}

func (t *dvrTrim) trimWorkRoot() (string, error) {
	env := t.dvr.live.env
	path := env.tv.RecordingEditsRoot
	if path == "" {
		path = ".data/recording-edit-work"
	}
	physical := func(path string) (string, error) {
		full, err := filepath.Abs(path)
		if err != nil {
			return "", err
		}
		found, err := filepath.EvalSymlinks(full)
		if errors.Is(err, os.ErrNotExist) {
			return full, nil
		}
		return found, err
	}
	root, err := physical(path)
	if err != nil {
		return "", err
	}
	playback, live := env.media.PlaybackCacheRoot, env.media.LiveCacheRoot
	if playback == "" {
		playback = ".data/playback-cache"
	}
	if live == "" {
		live = ".data/iptv-cache"
	}
	for _, other := range append([]string{env.media.RecordingsRoot, playback, live, env.media.NativeCacheRoot}, env.media.MediaRoots()...) {
		if other == "" {
			continue
		}
		verified, err := physical(other)
		if err != nil {
			return "", err
		}
		if media.Inside(verified, root) || media.Inside(root, verified) {
			return "", api.Fail(503, "The trim work directory must be separate from recordings, media and caches.")
		}
	}
	return filepath.Abs(path)
}

func trimWorkMarker(storage string) (string, error) {
	if !tunerPreviewID.MatchString(storage) {
		return "", api.Fail(503, "Recording archive ownership is unavailable. Check recording storage first.")
	}
	return "{\"format\":\"lantern-recording-edits-v1\",\"archive\":\"" + storage + "\"}\n", nil
}

func (t *dvrTrim) openTrimWork(storage, name string) (trimWork, error) {
	t.scratch.Lock()
	defer t.scratch.Unlock()
	path, err := t.trimWorkRoot()
	if err != nil {
		return trimWork{}, err
	}
	marker, err := trimWorkMarker(storage)
	if err != nil {
		return trimWork{}, err
	}
	if err := os.MkdirAll(path, 0700); err != nil {
		return trimWork{}, err
	}
	physical, err := filepath.EvalSymlinks(path)
	if err != nil || physical != path {
		return trimWork{}, api.Fail(503, "The trim work directory must be a real directory.")
	}
	parent, err := os.OpenRoot(path)
	if err != nil {
		return trimWork{}, err
	}
	work, err := prepareTrimWork(parent, marker, name)
	if err != nil {
		parent.Close()
	}
	return work, err
}

func prepareTrimWork(parent *os.Root, marker, name string) (trimWork, error) {
	info, err := parent.Lstat(".owner")
	if errors.Is(err, os.ErrNotExist) {
		root, err := parent.Open(".")
		if err != nil {
			return trimWork{}, err
		}
		names, err := root.Readdirnames(1)
		root.Close()
		if err != nil && !errors.Is(err, io.EOF) {
			return trimWork{}, err
		}
		if len(names) != 0 {
			return trimWork{}, api.Fail(503, "Choose an empty directory for trim work.")
		}
		file, err := parent.OpenFile(".owner", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return trimWork{}, err
		}
		_, err = io.WriteString(file, marker)
		closeErr := file.Close()
		if err := errors.Join(err, closeErr); err != nil {
			return trimWork{}, err
		}
	} else if err != nil {
		return trimWork{}, err
	} else {
		if !info.Mode().IsRegular() || info.Size() > 512 {
			return trimWork{}, api.Fail(503, "The trim work directory belongs to something else.")
		}
		owner, err := parent.ReadFile(".owner")
		if err != nil || string(owner) != marker {
			return trimWork{}, api.Fail(503, "The trim work directory belongs to something else.")
		}
	}
	if err := parent.Mkdir(name, 0700); err != nil {
		return trimWork{}, err
	}
	root, err := parent.OpenRoot(name)
	if err != nil {
		_ = parent.Remove(name)
		return trimWork{}, err
	}
	return trimWork{parent, root, name}, nil
}

func (t *dvrTrim) trimSourceBudget() int64 {
	bytes := api.Number(t.dvr.live.env.tv.RecordingEditsSourceMB) * 1048576
	if bytes >= float64(math.MaxInt64) {
		return math.MaxInt64
	}
	if bytes > 0 {
		return int64(bytes)
	}
	return 8 << 30
}

func (t *dvrTrim) openTrimAsset(ctx context.Context, claim *api.Claim, value any) (*os.File, error) {
	var file *os.File
	err := t.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		if err := claim.CheckBackground(b); err != nil {
			return err
		}
		var err error
		file, err = media.OpenForServing(t.dvr.live.env.media, b, media.ArchiveAsset(api.JSString(value)))
		return err
	})
	if err != nil && file != nil {
		file.Close()
	}
	var refusal *media.Refusal
	if errors.As(err, &refusal) {
		return nil, api.Fail(refusal.Status, refusal.Message)
	}
	return file, err
}

func (t *dvrTrim) archiveBytes(ctx context.Context, claim *api.Claim, value any) ([]byte, error) {
	file, err := t.openTrimAsset(ctx, claim, value)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, media.ArchiveAssetLimit+1))
	if len(data) > media.ArchiveAssetLimit {
		return nil, api.Fail(503, media.MessageAssetInvalid)
	}
	return data, err
}

func trimFreeBytes(root *os.Root) (int64, error) {
	file, err := root.Open(".")
	if err != nil {
		return 0, err
	}
	defer file.Close()
	var stat unix.Statfs_t
	err = unix.Fstatfs(int(file.Fd()), &stat)
	return int64(stat.Bavail) * stat.Bsize, err
}

func (t *dvrTrim) runTrimProcess(ctx context.Context, job mediaproc.Job) (string, error) {
	started := false
	defer func() {
		if !started && job.Stream != nil {
			close(job.Stream)
		}
	}()
	if t.runner.Available(job.Program) != nil {
		program := "FFprobe"
		if job.Program == mediaproc.FFmpeg {
			program = "FFmpeg"
		}
		return "", api.Fail(503, program+" is required.")
	}
	slot, err := t.runner.Acquire(ctx)
	if err != nil {
		return "", err
	}
	defer slot.Release()
	started = true
	raw, err := t.runner.Run(ctx, slot, job)
	if err == nil {
		return raw, nil
	}
	if ctx.Err() != nil {
		return "", api.Fail(499, "The trim was cancelled.")
	}
	var failure *mediaproc.Failure
	if errors.As(err, &failure) {
		switch failure.Message {
		case mediaproc.MessageTooSlow:
			return "", api.Fail(503, "The recording encoder took too long.")
		case mediaproc.MessageOutputTooLarge:
			return "", api.Fail(503, "The media inspection output is too large.")
		}
	}
	return "", api.Fail(503, "The recording encoder could not process this range.")
}

func trimSettingNumber(number string) float64 {
	a, b, ok := strings.Cut(number, "/")
	if !ok {
		return 0
	}
	p, e1 := strconv.ParseUint(a, 10, 64)
	q, e2 := strconv.ParseUint(b, 10, 64)
	if e1 != nil || e2 != nil || q == 0 {
		return 0
	}
	return float64(p) / float64(q)
}

var trimWorkName = regexp.MustCompile(`^(job|preview)-[a-f0-9]{32}-[a-f0-9]{32}$`)

func (t *dvrTrim) sweep(ctx context.Context) {
	var identity string
	err := t.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := firstRow(b, "SELECT value FROM settings WHERE key='recording_storage_id'")
		identity = tunerRowText(row, "value")
		return err
	})
	if err != nil {
		return
	}
	marker, err := trimWorkMarker(identity)
	if err != nil {
		return
	}
	path, err := t.trimWorkRoot()
	if err != nil {
		return
	}
	physical, err := filepath.EvalSymlinks(path)
	if err != nil || physical != path {
		return
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return
	}
	defer root.Close()
	info, err := root.Lstat(".owner")
	if err != nil || !info.Mode().IsRegular() || info.Size() > 512 {
		return
	}
	owner, err := root.ReadFile(".owner")
	if err != nil || string(owner) != marker {
		return
	}
	names, err := os.ReadDir(path)
	if err != nil {
		return
	}
	for _, entry := range names {
		if entry.IsDir() && trimWorkName.MatchString(entry.Name()) {
			_ = root.RemoveAll(entry.Name())
		}
	}
}
