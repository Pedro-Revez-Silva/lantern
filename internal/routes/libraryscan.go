package routes

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync/atomic"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const LibraryScanGroup = "library-scanning"
const libraryScanNotReady = "library scanning requires the explicit file-record writer cutover"
const scanInterruptedMessage = "The scan was interrupted before it finished. " + scanKept

var scanLibraryID = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)

var libraryScanTables = append([]store.Table{
	{Name: "titles", Columns: []string{"id", "name", "kind", "year", "duration", "overview"}},
	{Name: "episodes", Columns: []string{"id", "title_id", "season", "number", "name"}},
	{Name: "files", Columns: []string{"id", "title_id", "episode_id", "path", "mime", "duration", "resolution", "present", "source", "library_id"}},
	{Name: "subtitles", Columns: []string{"id", "file_id", "path", "language", "label"}},
	{Name: "settings", Columns: []string{"key", "value"}},
	{Name: "library_probes", Columns: []string{"path", "library_id", "device", "inode", "size", "mtime", "ok", "duration", "resolution", "probed_at"}},
	{Name: "library_sources", Columns: []string{"id", "name", "kind", "state", "message", "scanned_at", "succeeded_at", "discovered", "probed", "reused", "skipped", "missing"}},
	{Name: "combined_episode_sets", Columns: []string{"file_id", "path", "library_id", "device", "inode", "size", "mtime"}},
	{Name: "catalogued_file_identities", Columns: []string{"file_id", "path", "device", "inode", "size", "mtime"}},
	{Name: "file_binding_current", Columns: []string{"file_id", "revision", "title_id", "episode_id", "correction_id", "updated_at"}},
	{Name: "file_binding_corrections", Columns: []string{"id", "file_id", "action", "revision", "base_revision", "from_title_id", "from_episode_id", "to_title_id", "to_episode_id", "carried_from", "device", "inode", "size", "mtime", "origin", "library_id", "provenance", "at"}},
	{Name: "file_episode_sources", Columns: []string{"file_id", "source_id", "source_revision", "source_season", "source_episode", "episode_id", "evidence", "origin", "actor_id", "created_at"}},
	{Name: "file_episode_coordinates", Columns: []string{"file_id", "source_id", "source_revision", "scheme", "coordinate", "episode_id", "origin", "created_at"}},
	{Name: "series_sources", Columns: []string{"id", "title_id", "kind", "indexer_id", "mode", "release_group", "revision", "evidence"}},
	{Name: "episode_aliases", Columns: []string{"source_id", "season", "number", "episode_id", "evidence"}},
	{Name: "episode_coordinate_aliases", Columns: []string{"source_id", "scheme", "coordinate", "episode_id", "evidence"}},
	{Name: "title_metadata", Columns: []string{"title_id"}},
}, api.ClaimTables...)

type libraryScanner struct {
	media   media.Options
	budget  string
	runner  *mediaproc.Runner
	running atomic.Bool
}

type scanAccess struct {
	ctx    context.Context
	kernel *api.Kernel
	read   func(func(recordingQueries) error) error
	write  func(func(scanWriter) error) error
	finish func(func(scanWriter) error) error
	claim  func(context.Context, []api.ClaimResource) (*api.Claim, error)
}

func libraryScanRoutes(env nodeenv.Options, vod *vodRoutes) []api.Route {
	return (&libraryScanner{media: env.Media, budget: env.LibraryScanMaxFiles}).routes(env, vod, newCompletedDownloader(env.CompletedDownloader))
}

func (scanner *libraryScanner) routes(env nodeenv.Options, vod *vodRoutes, downloader *completedDownloader) []api.Route {
	combined := &combinedRoutes{media: env.Media, vod: vod}
	withheld := env.Media.NodeRelative()
	if !env.LanterndOwnsFileRecords() {
		withheld = "Node owns file records"
	}
	status := catalogueRoutes{media: env.Media, acquisition: env.AcquisitionReady}
	definitions := []api.Route{{
		Group: LibraryScanGroup, Method: http.MethodPost, Path: "library/scan",
		Tables: libraryScanTables, StartupOnly: true, Withheld: withheld, NotReady: libraryScanNotReady,
		Start: func(kernel *api.Kernel) string {
			if reason := scanner.start(kernel); reason != "" {
				return reason
			}
			if vod != nil && vod.runner != nil {
				combined.runner = vod.runner
			} else {
				combined.runner = mediaproc.New(mediaproc.Config{Slots: playbackSlotLimit(env.Playback.Concurrency)})
				kernel.OnClose(combined.runner.Close)
			}
			return ""
		}, Handle: scanner.handle,
	}, {
		Group: LibraryScanGroup, Method: http.MethodGet, Path: "library/status",
		Withheld: withheld, NotReady: libraryScanNotReady, Handle: status.status,
	}, fileBindingRoutes{media: env.Media}.route(withheld)}
	definitions = append(definitions, consolidationRoutes(withheld)...)
	definitions = append(definitions, combined.browseRoutes(withheld)...)
	definitions = append(definitions, combined.reviewRoutes(withheld)...)
	definitions = append(definitions, (partsAdmin{combined}).routes()...)
	return append(definitions, (combinedDownloadAdmin{combined, downloader}).routes(env.Standalone)...)
}

func (s *libraryScanner) start(kernel *api.Kernel) string {
	s.runner = mediaproc.New(mediaproc.Config{Slots: 1})
	kernel.OnClose(s.runner.Close)
	return ""
}

func scanAdministrator(scope *api.Scope) error {
	_, err := scope.RequireAdministrator()
	return err
}

func (s *libraryScanner) handle(r *api.Request) (api.Response, error) {
	if err := r.Read(scanAdministrator); err != nil {
		return api.Response{}, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	body, ok := raw.(*jsjson.Object)
	if !ok {
		return api.Response{}, api.Fail(400, api.MessageInvalidFields)
	}
	var library string
	if value, exists := body.Get("library"); exists {
		library, ok = value.(string)
		if !ok || !scanLibraryID.MatchString(library) {
			return api.Response{}, api.Fail(400, api.MessageInvalidFields)
		}
	}
	if body.Len() > 1 || body.Len() == 1 && library == "" {
		return api.Response{}, api.Fail(400, api.MessageInvalidFields)
	}
	if err := r.Read(scanAdministrator); err != nil {
		return api.Response{}, err
	}
	write := func(req *api.Request, work func(scanWriter) error) error {
		return req.Write(func(w *api.Writing) error {
			if err := scanAdministrator(&w.Scope); err != nil {
				return err
			}
			return work(w)
		})
	}
	access := scanAccess{
		ctx: r.Context(), kernel: r.Kernel(),
		read: func(work func(recordingQueries) error) error {
			return r.Read(func(scope *api.Scope) error { return work(scope) })
		},
		write: func(work func(scanWriter) error) error { return write(r, work) },
		finish: func(work func(scanWriter) error) error {
			finish := *r
			finish.HTTP = r.HTTP.WithContext(r.Kernel().Context())
			return write(&finish, work)
		},
		claim: func(ctx context.Context, resources []api.ClaimResource) (*api.Claim, error) {
			return r.AcquireClaim(ctx, "scan", resources, scanAdministrator)
		},
	}
	result, err := s.run(access, library)
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(result), nil
}

func (s *libraryScanner) run(access scanAccess, id string) (scanResult, error) {
	config := s.media.Resolve()
	targets := config.Libraries
	if len(targets) == 0 {
		message := "Configure LANTERN_LIBRARIES or LANTERN_MEDIA_ROOT before scanning your library."
		if config.Error != nil {
			message = "Library configuration is invalid: " + *config.Error
		}
		return scanResult{}, api.Fail(400, message)
	}
	configured := map[string]bool{}
	var target *media.Library
	for _, library := range targets {
		configured[library.ID] = true
		if library.ID == id {
			target = &library
		}
	}
	if id != "" {
		if target == nil {
			return scanResult{}, api.Fail(404, "Unknown library.")
		}
		targets = []media.Library{*target}
	}
	budget, err := scanBudget(s.budget)
	if err != nil {
		return scanResult{}, err
	}
	if !s.running.CompareAndSwap(false, true) {
		return scanResult{}, api.Fail(409, "A library scan is already running.")
	}
	defer s.running.Store(false)
	ctx, cancel := access.kernel.WithCancellation(access.ctx, access.kernel.Context())
	defer cancel()
	result := scanResult{Libraries: make([]scanOutcome, 0, len(targets))}
	titles := map[string]bool{}
	var failed []string
	var first *api.Error
	offline := true
	for _, library := range targets {
		root := scanRoot{Library: library}
		commit, err := s.scan(ctx, access, root, configured, budget)
		if err == nil {
			result.Libraries = append(result.Libraries, commit.outcome)
			result.Files += commit.outcome.Files
			for _, item := range commit.items {
				titles[item.title] = true
			}
			continue
		}
		state, failure := scanError(err)
		message := failure.Message
		outcome := scanOutcome{ID: root.ID, Name: root.Name, State: state, Message: &message}
		if state == "interrupted" {
			if access.kernel.Context().Err() == nil {
				outcome.Message = textPointer(scanInterruptedMessage)
				if err := access.finish(func(w scanWriter) error { return writeScanOutcome(w, root, outcome) }); err != nil {
					return scanResult{}, err
				}
			}
			return scanResult{}, failure
		}
		if err := access.write(func(w scanWriter) error { return writeScanOutcome(w, root, outcome) }); err != nil {
			return scanResult{}, err
		}
		result.Libraries = append(result.Libraries, outcome)
		if first == nil {
			first = failure
		}
		failed = append(failed, root.Name+": "+message)
		offline = offline && state == "offline"
	}
	if first != nil {
		if len(targets) == 1 {
			return scanResult{}, first
		}
		status := 409
		if offline {
			status = 503
		}
		message := strings.Join(failed, " ")
		if len(failed) < len(targets) {
			message += " The other libraries were scanned."
		}
		return scanResult{}, api.Fail(status, message)
	}
	result.Titles = len(titles)
	return result, nil
}

func textPointer(text string) *string { return &text }

type scanInterruption struct {
	cause *api.Error
}

func (err *scanInterruption) Error() string { return err.cause.Error() }

func scanError(err error) (string, *api.Error) {
	var interrupted *scanInterruption
	if errors.As(err, &interrupted) {
		return "interrupted", interrupted.cause
	}
	var failure *scanFailure
	if errors.As(err, &failure) {
		return failure.state, &api.Error{Status: failure.status, Message: failure.message}
	}
	var known *api.Error
	if errors.As(err, &known) {
		if known.Status == 499 {
			return "interrupted", known
		}
		return "failed", known
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return "interrupted", &api.Error{Status: 499, Message: "Library scan interrupted."}
	}
	return "failed", &api.Error{Status: 500, Message: "Lantern could not read part of this library. " + scanKept}
}

func scanCheck(ctx context.Context, claim *api.Claim) error {
	if claim.Lost() {
		return &scanInterruption{&api.Error{Status: 409, Message: "Media operation protection was lost. Nothing further may be committed."}}
	}
	return ctx.Err()
}

func scanCheckClaim(q recordingQueries, claim *api.Claim) error {
	var err error
	switch scope := q.(type) {
	case *api.Scope:
		err = claim.Check(scope)
	case *api.Writing:
		err = claim.Check(&scope.Scope)
	case *api.Background:
		err = claim.CheckBackground(scope)
	}
	if err != nil {
		var known *api.Error
		if errors.As(err, &known) {
			return &scanInterruption{known}
		}
	}
	return err
}

func (s *libraryScanner) scan(ctx context.Context, access scanAccess, root scanRoot, configured map[string]bool, budget int) (*scanCommit, error) {
	resources := []api.ClaimResource{{Scope: "library", ID: root.ID, LibraryID: root.ID}}
	claim, err := access.claim(ctx, resources)
	if err != nil {
		return nil, err
	}
	defer claim.Release()
	if root.Problem != "" {
		return nil, scanFail(409, "invalid", root.Problem)
	}
	if !root.Online || root.Physical == "" {
		return nil, scanFail(503, "offline", fmt.Sprintf("%s is unavailable. %s", root.name(), scanKept))
	}
	ctx, cancel := access.kernel.WithCancellation(ctx, claim.Context())
	defer cancel()
	guard := func() error { return scanCheck(ctx, claim) }
	paths, err := root.walk(guard, budget)
	if err != nil {
		return nil, err
	}
	if root.entries == 0 {
		if err := scanEmpty(access, root, configured); err != nil {
			return nil, err
		}
	}
	commit, err := s.prepare(ctx, access, root, configured, claim, paths)
	if err != nil {
		return nil, err
	}
	beforePublish := func() error {
		if err := guard(); err != nil {
			return err
		}
		if !root.stable() {
			return scanFail(503, "offline", fmt.Sprintf("%s became unavailable during the scan. %s", root.name(), scanKept))
		}
		return nil
	}
	if err := beforePublish(); err != nil {
		return nil, err
	}
	if err := commit.publish(access, func(w scanWriter) error { return scanCheckClaim(w, claim) }, beforePublish); err != nil {
		return nil, err
	}
	return commit, nil
}

func scanEmpty(access scanAccess, root scanRoot, configured map[string]bool) error {
	return access.read(func(q recordingQueries) error {
		rows, err := scanAdoptable(q, root, configured)
		if err != nil {
			return err
		}
		row, err := firstRow(q, "SELECT COUNT(*) n FROM files WHERE source='library' AND present=1 AND library_id=?", root.ID)
		if err != nil {
			return err
		}
		members := scanInt(row, "n") + len(rows)
		if members > 0 {
			return scanFail(503, "offline", fmt.Sprintf("%s is empty, as if its drive were not mounted. %d catalogued files were kept; restore the drive and rescan.", root.name(), members))
		}
		return nil
	})
}

func (s *libraryScanner) prepare(ctx context.Context, access scanAccess, root scanRoot, configured map[string]bool, claim *api.Claim, paths []string) (*scanCommit, error) {
	commit := &scanCommit{root: root, configured: configured, outcome: scanOutcome{ID: root.ID, Name: root.Name, State: "ready"}}
	located, catalog, err := s.locate(ctx, access, root, claim, paths, &commit.outcome)
	if err != nil {
		return nil, err
	}
	index := scanIndex{counts: map[scanIdentity]int{}, paths: map[string]bool{}}
	for _, file := range located {
		index.counts[file.identity]++
		index.paths[file.verified] = true
	}
	titles := map[string]bool{}
	var relocated, deferred int
	for _, file := range located {
		if err := scanCheck(ctx, claim); err != nil {
			return nil, err
		}
		var item *scanItem
		var descriptor *os.File
		err := access.read(func(q recordingQueries) error {
			if err := scanCheckClaim(q, claim); err != nil {
				return err
			}
			resolver := media.NewPointResolver(s.media, q)
			held, err := resolver.LifecycleUnavailable(file.verified, file.identity.device, file.identity.inode)
			if err != nil {
				return err
			}
			if held {
				commit.outcome.Skipped++
				return nil
			}
			combined, err := scanCombined(q, file)
			if err != nil {
				return err
			}
			if combined != nil {
				if scanText(combined, "path") != file.verified || scanText(combined, "library_id") != root.ID || !file.identity.matches(combined) {
					relocated++
					return nil
				}
				commit.kept = append(commit.kept, scanKeptSource{located: file, id: scanText(combined, "file_id")})
				return nil
			}
			var postponed bool
			item, postponed, err = scanClassify(q, catalog, root, file, index)
			if err != nil {
				return err
			}
			if item == nil {
				commit.outcome.Skipped++
				if postponed {
					deferred++
				}
				return nil
			}
			if item.probe.ok {
				return nil
			}
			descriptor, err = media.OpenForServing(s.media, q, media.LibraryFile(file.path))
			if err != nil {
				return refusal(err)
			}
			return nil
		})
		if err != nil {
			if descriptor != nil {
				descriptor.Close()
			}
			return nil, err
		}
		if item == nil {
			continue
		}
		if descriptor != nil {
			if err := s.probeItem(ctx, access.kernel, item, descriptor); err != nil {
				return nil, err
			}
			commit.outcome.Probed++
		} else {
			commit.outcome.Reused++
		}
		if !item.probe.ok {
			commit.outcome.Unprobed++
		}
		titles[item.title] = true
		commit.items = append(commit.items, item)
	}
	if err := access.read(func(q recordingQueries) error {
		if err := scanCheckClaim(q, claim); err != nil {
			return err
		}
		return commit.readSidecars(media.NewPointResolver(s.media, q), func() error { return scanCheck(ctx, claim) })
	}); err != nil {
		return nil, err
	}
	for _, item := range commit.items {
		if err := scanVerifyPath(item.scanLocated); err != nil {
			return nil, err
		}
	}
	for _, kept := range commit.kept {
		if err := scanVerifyPath(kept.located); err != nil {
			return nil, err
		}
	}
	commit.outcome.Files, commit.outcome.Titles = len(commit.items), len(titles)
	commit.outcome.Message = scanMessage(relocated, deferred)
	return commit, nil
}

func (s *libraryScanner) locate(ctx context.Context, access scanAccess, root scanRoot, claim *api.Claim, paths []string, outcome *scanOutcome) ([]scanLocated, scanCatalogue, error) {
	var located []scanLocated
	var catalog scanCatalogue
	err := access.read(func(q recordingQueries) error {
		resolver := media.NewResolver(s.media, q)
		retention, err := resolver.Table("media_file_availability")
		if err != nil {
			return err
		}
		for _, path := range paths {
			if err := scanCheck(ctx, claim); err != nil {
				return err
			}
			if retention {
				var stats syscall.Stat_t
				if err := syscall.Lstat(path, &stats); err != nil {
					return err
				}
				identity := scanIdentityOf(stats)
				held, err := resolver.LifecycleUnavailable(path, identity.device, identity.inode)
				if err != nil {
					return err
				}
				if held {
					outcome.Skipped++
					continue
				}
			}
			actual, err := resolver.MediaPath(path)
			if err != nil {
				return refusal(err)
			}
			if !root.contains(actual) {
				return api.Fail(403, "A file in this library resolves outside it. "+scanKept)
			}
			stats, err := statPath(actual)
			if err != nil {
				return err
			}
			located = append(located, scanLocated{path, actual, scanIdentityOf(stats), stats})
		}
		catalog, err = scanLoadCatalogue(q)
		return err
	})
	return located, catalog, err
}

func scanVerifyPath(source scanLocated) error {
	actual, err := media.Realpath(source.path)
	if err != nil || actual != source.verified {
		return api.Fail(409, messageFileChanged)
	}
	stats, err := statPath(actual)
	if err != nil || !sameReadIdentity(source.stat, stats) {
		return api.Fail(409, messageFileChanged)
	}
	return nil
}

func (s *libraryScanner) probeItem(ctx context.Context, kernel *api.Kernel, item *scanItem, descriptor *os.File) error {
	defer descriptor.Close()
	check := func() error {
		var info syscall.Stat_t
		if err := syscall.Fstat(int(descriptor.Fd()), &info); err != nil || !sameReadIdentity(item.stat, info) {
			return api.Fail(409, messageFileChanged)
		}
		return nil
	}
	if err := check(); err != nil {
		return err
	}
	item.probe = s.probe(ctx, descriptor)
	item.probe.at = kernel.Now()
	if err := ctx.Err(); err != nil {
		return err
	}
	return check()
}

func scanMessage(relocated, deferred int) *string {
	var messages []string
	if relocated == 1 {
		messages = append(messages, "1 registered combined episode source was moved, renamed, linked or replaced. It stays unavailable and is not catalogued as ordinary files; relocation review is not supported yet.")
	} else if relocated > 1 {
		messages = append(messages, fmt.Sprintf("%d registered combined episode sources were moved, renamed, linked or replaced. They stay unavailable and are not catalogued as ordinary files; relocation review is not supported yet.", relocated))
	}
	if deferred == 1 {
		messages = append(messages, "1 file with combined or ambiguous episode numbers was skipped. Review each file’s episode boundaries before adding it.")
	} else if deferred > 1 {
		messages = append(messages, fmt.Sprintf("%d files with combined or ambiguous episode numbers were skipped. Review each file’s episode boundaries before adding it.", deferred))
	}
	if len(messages) == 0 {
		return nil
	}
	return textPointer(strings.Join(messages, " "))
}

func (s *libraryScanner) runJob(ctx context.Context, kernel *api.Kernel, id, owner, revision string) (libraryJobOutcome, error) {
	scheduled := libraryJob{id: id, owner: owner, revision: revision}
	return scheduled.run(ctx, kernel, s)
}
