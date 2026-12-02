package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodepath"
	"lantern/internal/vod"
)

const (
	acquisitionChangedFile  = "The downloaded file changed during inspection. Review the files again."
	acquisitionFileMapping  = "This physical path is already mapped to a different title/episode. Resolve the mapping explicitly."
	acquisitionCombinedFile = "This file is a registered combined episode source (or a link to one) and cannot be imported as an ordinary file."
	acquisitionPartsFile    = "This path is one reviewed part of a joined episode, so a download cannot replace or re-import it. Nothing was changed."
)

var acquisitionVideoMIME = map[string]string{
	".mp4": "video/mp4", ".m4v": "video/mp4", ".mkv": "video/x-matroska",
	".webm": "video/webm", ".mov": "video/quicktime",
}

type AcquisitionImportedFile struct {
	FileID, EpisodeID string
	Height            int
	Duration          float64
}

type AcquisitionImportReview interface {
	Inspect(metadata any, index int, name string) error
	Commit(*api.Writing, []AcquisitionImportedFile) error
}

type importFileMapping struct {
	index                  int
	episode, audioEvidence string
}

type acquisitionImportPlan struct {
	job, title media.Row
	policy     downloadJobPolicy
	signature  string
	release    any
	seasons    []int
	target     downloadEndpoint
}

type acquisitionPreparedFile struct {
	AcquisitionImportedFile
	index                         int
	path, mime, evidence, library string
	stat                          syscall.Stat_t
	numbering                     *jsjson.Object
	raw                           sourceNumber
	claim                         *api.Claim
}

func (a *acquisitionRoutes) start(k *api.Kernel) string {
	a.runner = mediaproc.New(mediaproc.Config{Slots: playbackSlotLimit(a.env.Playback.Concurrency)})
	k.OnClose(a.runner.Close)
	return ""
}

func parseImportFile(value any) (any, bool) {
	row, err := api.Shape(value,
		api.Field{Name: "index", Check: api.Integer(0, maximumSafeInteger)},
		api.Field{Name: "episodeId", Check: api.Text(api.Length(0, 100)), Optional: true},
		api.Field{Name: "audioEvidence", Check: api.Text(api.Trim, api.Length(0, 2000)), Optional: true},
	)
	return row, err == nil
}

func (a *acquisitionRoutes) importDownload(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, []api.Field{{Name: "files", Check: checkedArray(100, parseImportFile)}})
	if err != nil {
		return api.Response{}, err
	}
	values := input.value("files").([]any)
	if len(values) == 0 {
		return api.Response{}, api.Fail(400, "Check the fields and try again.")
	}
	files := make([]importFileMapping, 0, len(values))
	for _, v := range values {
		files = append(files, importFileMapping{int(api.Number(vod.Optional(v, "index"))),
			downloaderValue(v, "episodeId"), downloaderValue(v, "audioEvidence")})
	}
	out, err := a.importAcquisition(acquisitionRequest(r), r.Param("job"), files, nil)
	return api.JSON(out), err
}

func (a *acquisitionRoutes) planImport(s *api.Scope, jobID string, review AcquisitionImportReview) (acquisitionImportPlan, error) {
	var plan acquisitionImportPlan
	if err := s.RequireAcquisitionAdministrator(); err != nil {
		return plan, err
	}
	var err error
	plan.job, err = acquisitionJob(s, jobID)
	if err != nil {
		return plan, err
	}
	plan.title, _, err = acquisitionTitle(s, scanText(plan.job, "title_id"))
	if err != nil {
		return plan, err
	}
	destination, err := a.upgradeDestination(s, jobID)
	if err != nil {
		return plan, err
	}
	if (destination != nil) != (review != nil) {
		if review == nil {
			return plan, api.Fail(409, acquisitionUpgradeImport)
		}
		return plan, api.Fail(409, "This download is not a reviewed upgrade.")
	}
	plan.policy, plan.signature, err = downloadPolicyFor(s, plan.title)
	if err != nil {
		return plan, err
	}
	raw, err := jsjson.Parse(scanText(plan.job, "policy"))
	if err != nil {
		return plan, api.ErrUnproven
	}
	if vod.Optional(raw, "signature") != plan.signature {
		return plan, api.Fail(409, "The acquisition policy changed. Review this download against the new policy before importing.")
	}
	plan.release = vod.Optional(raw, "release")
	if scanText(plan.title, "kind") == "series" {
		plan.seasons, err = downloadSeasons(scanText(plan.job, "scope"))
	}
	return plan, err
}

func (a *acquisitionRoutes) importAcquisition(access acquisitionAccess, id string, mappings []importFileMapping, review AcquisitionImportReview) (*jsjson.Object, error) {
	var plan acquisitionImportPlan
	err := access.read(func(s *api.Scope) error {
		var err error
		plan, err = a.planImport(s, id, review)
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := a.reconcile(access, id, true); err != nil {
		return nil, err
	}
	err = access.read(func(s *api.Scope) error {
		job, err := acquisitionJob(s, id)
		if err == nil && scanText(job, "state") != "validating" {
			err = api.Fail(409, "The downloader must report completion before file import.")
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	payload, err := a.payload(access, id)
	if err != nil {
		return nil, err
	}
	if !payload.torrent.complete || payload.torrent.failed {
		return nil, api.Fail(409, "The downloader no longer reports verified completion. Refresh before importing.")
	}
	chosen := make(map[int]bool, len(mappings))
	for _, mapping := range mappings {
		if chosen[mapping.index] {
			return nil, api.Fail(400, "Choose distinct downloaded files to import.")
		}
		chosen[mapping.index] = true
	}
	if len(mappings) == 0 {
		return nil, api.Fail(400, "Choose distinct downloaded files to import.")
	}
	plan.target, err = a.client.endpoint()
	if err != nil {
		return nil, err
	}
	var prepared []acquisitionPreparedFile
	var claims []*api.Claim
	defer func() {
		for _, claim := range claims {
			claim.Release()
		}
	}()
	for _, mapping := range mappings {
		entry, err := prepareAcquisitionFile(access, payload, plan, mapping)
		if err != nil {
			return nil, err
		}
		check := func(s *api.Scope) error {
			return validateAcquisitionImport(s, plan, entry, claims)
		}
		device, inode := uint64(entry.stat.Dev), entry.stat.Ino
		entry.claim, err = access.claim(access.ctx, "import", []api.ClaimResource{api.FileScope(entry.FileID, entry.library, device, inode)}, check)
		if err != nil {
			return nil, err
		}
		claims = append(claims, entry.claim)
		var proof any
		proof, err = a.probeAcquisitionFile(access, payload.root, entry, check)
		if err != nil {
			return nil, err
		}
		if review != nil {
			var name string
			for _, file := range payload.files {
				if file.Index == mapping.index {
					name = file.Name
					break
				}
			}
			if err := review.Inspect(proof, mapping.index, name); err != nil {
				return nil, err
			}
		}
		entry.Height, entry.Duration, entry.evidence, err = validateAcquisitionMedia(proof, plan, mapping.audioEvidence)
		if err != nil {
			return nil, err
		}
		prepared = append(prepared, entry)
	}
	err = access.write(func(w *api.Writing) error {
		if err := validateAcquisitionImportPolicy(&w.Scope, plan); err != nil {
			return err
		}
		job, err := acquisitionJob(&w.Scope, id)
		if err != nil {
			return err
		}
		identity, _, err := readDownloadIdentity(&w.Scope, job)
		if err != nil {
			return err
		}
		if identity != payload.identity {
			return api.Fail(409, "The tracked downloader identity changed during review. Refresh before retrying.")
		}
		if scanText(job, "state") != "validating" {
			return api.Fail(409, "The downloader must report completion before file import.")
		}
		titleID := scanText(plan.title, "id")
		if access.background && review == nil && scanText(plan.title, "kind") == "series" {
			if err := validateImportSeasonScope(&w.Scope, titleID, prepared); err != nil {
				return err
			}
		}
		for _, claim := range claims {
			if err := claim.Check(&w.Scope); err != nil {
				return err
			}
		}
		imported := make([]AcquisitionImportedFile, 0, len(prepared))
		for _, entry := range prepared {
			if err := validateImportFileIdentity(&w.Scope, entry); err != nil {
				return err
			}
			if err := commitAcquisitionFile(w, id, titleID, plan.signature, payload.identity, entry); err != nil {
				return err
			}
			imported = append(imported, entry.AcquisitionImportedFile)
		}
		if review != nil {
			if err := review.Commit(w, imported); err != nil {
				return err
			}
		}
		return finishAcquisitionImport(w, job, payload.files)
	})
	if err != nil {
		return nil, err
	}
	if review != nil && access.readAfterImport != nil {
		access.read = access.readAfterImport
	}
	return a.resultJob(access, id)
}

func validateImportSeasonScope(s *api.Scope, titleID string, files []acquisitionPreparedFile) error {
	scope, err := approvedAcquisitionScope(s, titleID)
	if err != nil {
		return err
	}
	changed := api.Fail(409, "The approved season scope changed during validation.")
	if !scope.Approved {
		return changed
	}
	if scope.Seasons != nil {
		for _, file := range files {
			row, err := firstRow(s, "SELECT season FROM episodes WHERE id=? AND title_id=?", file.EpisodeID, titleID)
			if err != nil {
				return err
			}
			if row == nil || !slices.Contains(scope.Seasons, int(api.Number(row["season"].JS()))) {
				return changed
			}
		}
	}
	return nil
}

func prepareAcquisitionFile(access acquisitionAccess, payload acquisitionPayload, plan acquisitionImportPlan, mapping importFileMapping) (acquisitionPreparedFile, error) {
	var out acquisitionPreparedFile
	var file *completedPayloadFile
	for i := range payload.files {
		if payload.files[i].Index == mapping.index {
			file = &payload.files[i]
			break
		}
	}
	if file == nil {
		return out, api.Fail(409, "This file is not in the selected payload.")
	}
	if !file.Complete {
		return out, api.Fail(409, "This file is not completely downloaded.")
	}
	titleID := scanText(plan.title, "id")
	err := access.read(func(s *api.Scope) error {
		if scanText(plan.title, "kind") == "series" {
			episode, err := firstRow(s, "SELECT season FROM episodes WHERE id=? AND title_id=?", mapping.episode, titleID)
			if err != nil {
				return err
			}
			if mapping.episode == "" || episode == nil {
				return api.Fail(400, "Map every series file to its exact native episode. Scene numbers are not inferred.")
			}
			if plan.seasons != nil && !slices.Contains(plan.seasons, int(api.Number(episode["season"].JS()))) {
				return api.Fail(400, "This episode is outside the selected native season scope.")
			}
			out.numbering, _, err = matchAcquisitionFile(s, titleID, plan.release, file.Name)
			out.raw = classifyAcquisitionNumber(file.Name)
			return err
		}
		if mapping.episode != "" {
			return api.Fail(400, "A movie file cannot be mapped to an episode.")
		}
		return nil
	})
	if err != nil {
		return out, err
	}
	name := strings.ReplaceAll(file.Name, "\\", "/")
	if filepath.IsAbs(name) || strings.ContainsRune(name, 0) || slices.Contains(strings.Split(name, "/"), "..") {
		return out, api.Fail(409, "The downloader supplied a path outside the library mapping.")
	}
	path, err := media.Realpath(filepath.Join(payload.root, name))
	if err != nil {
		return out, api.Fail(409, "The downloaded file is not readable on this server.")
	}
	out.stat, err = statPath(path)
	if err != nil || path == payload.root || !scanInside(payload.root, path) || out.stat.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return out, api.Fail(409, "The downloaded file is outside the configured root.")
	}
	out.mime = acquisitionVideoMIME[strings.ToLower(nodepath.Ext(path))]
	if out.mime == "" {
		return out, api.Fail(400, "Choose a supported video file.")
	}
	out.path, out.EpisodeID, out.index = path, mapping.episode, mapping.index
	err = access.read(func(s *api.Scope) error {
		if err := acquisitionWholeFile(s, out); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT id,library_id FROM files WHERE path=?", path)
		if err != nil {
			return err
		}
		out.FileID, out.library = scanText(row, "id"), scanText(row, "library_id")
		if out.FileID == "" {
			out.FileID = "download-" + digestText(path)[:24]
		}
		return nil
	})
	return out, err
}

func acquisitionWholeFile(s *api.Scope, file acquisitionPreparedFile) error {
	device, inode := media.CanonicalPhysical(strconv.FormatUint(uint64(file.stat.Dev), 10)), media.CanonicalPhysical(strconv.FormatUint(file.stat.Ino, 10))
	for _, part := range []struct{ table, message string }{
		{"combined_episode_sets", acquisitionCombinedFile}, {"episode_part_members", acquisitionPartsFile},
	} {
		found, err := present(s.QueryRow("SELECT 1 FROM "+part.table+" WHERE path=? OR (device=? AND inode=?) LIMIT 1", file.path, device, inode))
		if err != nil {
			return err
		}
		if found {
			return api.Fail(409, part.message)
		}
	}
	return nil
}

func validateAcquisitionImportPolicy(s *api.Scope, plan acquisitionImportPlan) error {
	if err := s.RequireAcquisitionAdministrator(); err != nil {
		return err
	}
	job, err := acquisitionJob(s, scanText(plan.job, "id"))
	if err != nil {
		return err
	}
	title, _, err := acquisitionTitle(s, scanText(job, "title_id"))
	if err != nil {
		return err
	}
	_, signature, err := downloadPolicyFor(s, title)
	if err != nil {
		return err
	}
	if signature != plan.signature || scanText(job, "policy") != scanText(plan.job, "policy") || scanText(job, "scope") != scanText(plan.job, "scope") {
		return api.Fail(409, "The policy changed during inspection. Review the files again.")
	}
	return requireAcquisitionBinding(s, scanText(job, "id"), plan.target)
}

func validateAcquisitionImport(s *api.Scope, plan acquisitionImportPlan, entry acquisitionPreparedFile, claims []*api.Claim) error {
	if err := validateAcquisitionImportPolicy(s, plan); err != nil {
		return err
	}
	for _, claim := range claims {
		if err := claim.Check(s); err != nil {
			return err
		}
	}
	return validateImportFileIdentity(s, entry)
}

func validateImportFileIdentity(s *api.Scope, entry acquisitionPreparedFile) error {
	canonical, err := media.Realpath(entry.path)
	if err != nil || canonical != entry.path {
		return api.Fail(409, acquisitionChangedFile)
	}
	info, err := statPath(canonical)
	if err != nil || !sameReadIdentity(entry.stat, info) {
		return api.Fail(409, acquisitionChangedFile)
	}
	return acquisitionWholeFile(s, entry)
}

func (a *acquisitionRoutes) probeAcquisitionFile(access acquisitionAccess, root string, file acquisitionPreparedFile, check func(*api.Scope) error) (any, error) {
	return a.inspectAcquisitionFile(access, file.claim, check, func(*api.Scope) (*os.File, error) {
		opened, err := os.OpenRoot(root)
		if err != nil {
			return nil, api.Fail(409, acquisitionChangedFile)
		}
		defer opened.Close()
		name, err := filepath.Rel(root, file.path)
		if err != nil || name == "." || strings.HasPrefix(name, "../") {
			return nil, api.Fail(409, acquisitionChangedFile)
		}
		f, err := opened.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			return nil, api.Fail(409, acquisitionChangedFile)
		}
		var observed syscall.Stat_t
		location, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(int(f.Fd())))
		if err != nil || location != file.path || syscall.Fstat(int(f.Fd()), &observed) != nil || !sameReadIdentity(file.stat, observed) {
			f.Close()
			return nil, api.Fail(409, acquisitionChangedFile)
		}
		return f, nil
	})
}

func (a *acquisitionRoutes) inspectAcquisitionFile(access acquisitionAccess, claim *api.Claim, check func(*api.Scope) error, open func(*api.Scope) (*os.File, error)) (any, error) {
	if a.runner == nil {
		return nil, api.Fail(503, "FFprobe is required for media import.")
	}
	ctx, cancel := access.kernel.WithCancellation(access.ctx, claim.Context())
	defer cancel()
	slot, err := a.runner.Acquire(ctx)
	if err != nil {
		return nil, acquisitionProbeError(err)
	}
	defer slot.Release()
	var f *os.File
	err = access.read(func(s *api.Scope) error {
		if err := check(s); err != nil {
			return err
		}
		f, err = open(s)
		return err
	})
	if err != nil {
		if f != nil {
			f.Close()
		}
		return nil, err
	}
	defer f.Close()
	argv := append(mediaproc.Args("-v", "error"), mediaproc.LocalProtocol(), mediaproc.LocalFormat())
	argv = append(argv, mediaproc.Args("-show_streams", "-show_format", "-of", "json")...)
	argv = append(argv, mediaproc.InputAt(0))
	raw, err := a.runner.Run(ctx, slot, mediaproc.Job{Program: mediaproc.FFprobe, Args: argv, Inputs: []mediaproc.Input{mediaproc.Source(f)}, Timeout: 15 * time.Second, MaxOutput: 1_000_000})
	if err != nil {
		return nil, acquisitionProbeError(err)
	}
	if err := access.read(check); err != nil {
		return nil, err
	}
	body, err := jsjson.Parse(raw)
	if err != nil {
		return nil, api.Fail(409, "The media file could not be inspected.")
	}
	return body, nil
}

func acquisitionProbeError(err error) error {
	switch err.Error() {
	case mediaproc.MessageCancelled, mediaproc.MessageQueueCancelled, mediaproc.MessageStopping:
		return api.Fail(499, "Media inspection was cancelled.")
	case mediaproc.MessageTooSlow:
		return api.Fail(409, "Media inspection timed out.")
	case mediaproc.MessageOutputTooLarge:
		return api.Fail(409, "Media inspection exceeded its response limit.")
	case mediaproc.MessageNotConverted:
		return api.Fail(409, "FFprobe could not validate this media file.")
	case "FFprobe is required for this playback mode.":
		return api.Fail(503, "FFprobe is required for media import.")
	default:
		return err
	}
}

func validateAcquisitionMedia(meta any, plan acquisitionImportPlan, evidence string) (int, float64, string, error) {
	var video any
	tags := []string{}
	streams, _ := vod.Optional(meta, "streams").([]any)
	for _, stream := range streams {
		switch vod.Optional(stream, "codec_type") {
		case "video":
			if video == nil && !vod.Truthy(vod.Optional(vod.Optional(stream, "disposition"), "attached_pic")) {
				video = stream
			}
		case "audio":
			tags = append(tags, strings.ToLower(releaseString(vod.Optional(vod.Optional(stream, "tags"), "language"), "")))
		}
	}
	if video == nil {
		return 0, 0, "", api.Fail(409, "A valid video stream is required.")
	}
	duration := api.Number(vod.Optional(vod.Optional(meta, "format"), "duration"))
	if !vod.Truthy(duration) {
		duration = api.Number(vod.Optional(video, "duration"))
	}
	if !(duration > 0) {
		return 0, 0, "", api.Fail(409, "A valid video stream and duration are required.")
	}
	width, height := api.Number(vod.Optional(video, "width")), api.Number(vod.Optional(video, "height"))
	if !(width > 0 && height > 0) {
		return 0, 0, "", api.Fail(409, "Valid video dimensions are required.")
	}
	nominal := vod.ResolutionHeight(width, height)
	if match := releaseHeight.FindStringSubmatch(scanText(plan.job, "release_title")); match != nil && nominal < api.Number(match[1]) {
		return 0, 0, "", api.Fail(409, "The actual video resolution is below the selected release label. Review the payload before import.")
	}
	policy := plan.policy
	if nominal < api.Number(policy.MinHeight) || policy.MaxHeight != nil && nominal > api.Number(policy.MaxHeight) {
		return 0, 0, "", api.Fail(409, "The file does not meet the current resolution policy.")
	}
	if len(tags) == 0 {
		return 0, 0, "", api.Fail(409, "No audio stream was found in this file.")
	}
	proven := acquisitionAudioMatches(tags, policy.OriginalLanguage)
	if policy.Audio == "pt-PT" {
		proven = false
		for _, tag := range tags {
			proven = proven || tag == "pt-pt" || tag == "pt_pt"
		}
	}
	evidence = jsstring.Trim(evidence)
	if !proven && jsstring.Length(evidence) < 8 {
		message := "Verify the required original audio and record evidence for untagged or ambiguous tracks."
		if policy.Audio == "pt-PT" {
			message = "Verify the Portugal Portuguese audio variant and record evidence; generic por/pt tags are not variant proof."
		}
		return 0, 0, "", api.Fail(409, message)
	}
	if policy.Audio == "blocked" {
		return 0, 0, "", api.Fail(409, "The acquisition policy is not classified.")
	}
	if proven {
		evidence = "Explicit audio stream language: " + strings.Join(tags, ", ") + "."
	}
	return int(nominal), duration, evidence, nil
}

func commitAcquisitionFile(w *api.Writing, jobID, titleID, signature string, identity downloadIdentity, file acquisitionPreparedFile) error {
	row, err := firstRow(w, "SELECT id,title_id,episode_id FROM files WHERE path=?", file.path)
	if err != nil {
		return err
	}
	episode := downloadNullable(file.EpisodeID)
	if row != nil && (scanText(row, "id") != file.FileID || scanText(row, "title_id") != titleID || row["episode_id"].JS() != episode) {
		return api.Fail(409, acquisitionFileMapping)
	}
	_, err = w.Exec(`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,source)
		VALUES (?,?,?,?,?,?,?,'download') ON CONFLICT(id) DO UPDATE SET present=1,duration=excluded.duration,resolution=excluded.resolution`,
		file.FileID, titleID, episode, file.path, file.mime, file.Duration, fmt.Sprintf("%dp", file.Height))
	if err != nil {
		return err
	}
	st := scanIdentityOf(file.stat)
	_, err = w.Exec("INSERT OR IGNORE INTO catalogued_file_identities (file_id,path,device,inode,size,mtime) VALUES (?,?,?,?,?,?)",
		file.FileID, file.path, strconv.FormatUint(uint64(file.stat.Dev), 10), strconv.FormatUint(file.stat.Ino, 10), st.size, st.mtime)
	if err != nil {
		return err
	}
	audit := jsjson.NewObject()
	audit.Set("index", file.index)
	audit.Set("fileId", file.FileID)
	audit.Set("episodeId", episode)
	audit.Set("audioEvidence", file.evidence)
	audit.Set("quality", file.Height)
	audit.Set("policy", signature)
	audit.Set("numbering", file.numbering)
	hashes := jsjson.NewObject()
	hashes.Set("v1", downloadNullable(identity.v1))
	hashes.Set("v2", downloadNullable(identity.v2))
	audit.Set("torrent", hashes)
	if err := acquisitionAudit(w, jobID, "file-import", audit); err != nil {
		return err
	}
	if file.EpisodeID != "" {
		if err := commitAcquisitionNumbering(w, file); err != nil {
			return err
		}
	}
	_, err = w.Exec(`INSERT INTO download_files (job_id,file_index,file_id,evidence,verified_by) VALUES (?,?,?,?,?)
		ON CONFLICT(job_id,file_index) DO UPDATE SET evidence=excluded.evidence,verified_by=excluded.verified_by`,
		jobID, file.index, file.FileID, file.evidence, w.Profile.ID)
	return err
}

func commitAcquisitionNumbering(w *api.Writing, file acquisitionPreparedFile) error {
	var source, revision, season, number any
	evidence := "Explicit per-file native episode selection; no reusable source rule was inferred."
	matches := vod.Optional(file.numbering, "episodeId") == file.EpisodeID
	if matches {
		source, revision = vod.Optional(file.numbering, "sourceId"), vod.Optional(file.numbering, "sourceRevision")
		season, number = vod.Optional(file.numbering, "sourceSeason"), vod.Optional(file.numbering, "sourceEpisode")
		evidence = downloaderValue(file.numbering, "message")
	} else if file.raw.kind == "episode" {
		season, number = file.raw.season, file.raw.number
	}
	result, err := w.Exec(`INSERT OR IGNORE INTO file_episode_sources
		(file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin,actor_id)
		VALUES (?,?,?,?,?,?,?,'download',?)`, file.FileID, source, revision, season, number, file.EpisodeID, evidence, w.Profile.ID)
	if err != nil {
		return err
	}
	coordinate, _ := vod.Optional(file.numbering, "sourceCoordinate").(*sourceCoordinate)
	count, err := result.RowsAffected()
	if err != nil || count != 1 || !matches || coordinate == nil {
		return err
	}
	_, err = w.Exec(`INSERT OR IGNORE INTO file_episode_coordinates
		(file_id,source_id,source_revision,scheme,coordinate,episode_id,origin,created_at)
		VALUES (?,?,?,?,?,?,'download',?)`, file.FileID, source, revision, coordinate.Kind, coordinate.Value, file.EpisodeID, w.Now())
	return err
}

func finishAcquisitionImport(w *api.Writing, job media.Row, files []completedPayloadFile) error {
	id := job["id"].JS()
	state, message := "imported", "Media files imported. Subtitle verification remains pending; no audio tracks or seeding settings were changed."
	hasVideos := false
	for _, file := range files {
		if !file.Selected || !sourceVideoSuffix.MatchString(file.Name) {
			continue
		}
		hasVideos = true
		linked, err := present(w.QueryRow("SELECT 1 FROM download_files WHERE job_id=? AND file_index=?", id, file.Index))
		if err != nil {
			return err
		}
		if !linked {
			hasVideos = false
			break
		}
	}
	if !hasVideos {
		state, message = "validating", "Some files are imported. Review the remaining media files."
	}
	return acquisitionUpdate(w, job, state, message, "", nil)
}
