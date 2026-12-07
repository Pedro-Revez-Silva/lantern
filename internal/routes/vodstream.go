package routes

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	vodChunk                  = 64 * 1024
	vodNotReady               = "VOD playback switches on together with the Jellyfin-compatible API (slice 9)"
	messageFileUnavailable    = "The media file is unavailable."
	messageFileTooLarge       = "The media file is too large."
	messageFileBindingChanged = "The media file binding changed. Open it again."
	messageFileChanged        = "The media file changed. Open it again."
	messageReadStopped        = "The media read stopped."
	messageRangeInvalid       = "Invalid byte range."
	messageSubtitleGone       = "Subtitle unavailable."
	messageSubtitleTooLarge   = "Subtitle file exceeds the PoC size limit."
	messageSubtitleChanged    = "The subtitle source changed. Open it again."
	subtitleLimit             = 2_000_000
)

var (
	vodTables = append([]store.Table{
		{Name: "files", Columns: []string{"id", "title_id", "episode_id", "path", "mime", "library_id", "present"}},
		{Name: "titles", Columns: []string{"id", "age_rating"}},
		{Name: "subtitles", Columns: []string{"id", "file_id", "path"}},
	}, api.ClaimTables...)
	srtTimestamp  = regexp.MustCompile(`(\d{2}:\d{2}:\d{2}),(\d{3})`)
	rangeGrammar  = regexp.MustCompile(`^bytes=(\d*)-(\d*)$`)
	migrationID   = regexp.MustCompile(`^[a-f0-9]{32}$`)
	bindingFields = []string{"path", "title_id", "episode_id", "library_id"}
)

type vodRoutes struct {
	media      media.Options
	standalone bool
	ownership  *vodOwnership
	manager    *vodManager
	*vodRuntime
}

type vodRuntime struct {
	playback     nodeenv.Playback
	media        media.Options
	kernel       *api.Kernel
	life         context.Context
	stop         context.CancelFunc
	tasks        *api.Tasks
	runner       *mediaproc.Runner
	encoder      *vodEncoder
	socket       *involvementListener
	cache        *playbackCache
	metricsCache atomic.Pointer[playbackCache]
	probes       *vodProbes
	captions     *vodCaptionIndexes
}

func playbackSlotLimit(configured string) int {
	n := api.Number(configured)
	if n == 0 || math.IsNaN(n) || math.IsInf(n, 0) {
		return mediaproc.DefaultSlots
	}
	return int(math.Max(1, math.Min(4, math.Floor(n))))
}

func configuredPlaybackCacheBytes(configured string) float64 {
	bytes := api.Number(configured) * 1048576
	if bytes > 0 && !math.IsInf(bytes, 0) {
		return max(65536, bytes)
	}
	return 0
}

func playbackCacheBytes(configured string) int64 {
	bytes := configuredPlaybackCacheBytes(configured)
	if bytes >= float64(math.MaxInt64/2) {
		return math.MaxInt64 / 2
	}
	return int64(bytes)
}

func (v vodRoutes) open(kernel *api.Kernel) string {
	runner := mediaproc.New(mediaproc.Config{Slots: playbackSlotLimit(v.playback.Concurrency)})
	cache, err := openPlaybackCache(v.media, playbackCacheBytes(v.playback.CacheMB), runner, kernel)
	if err != nil {
		runner.Close()
		return err.Error()
	}
	var socket *involvementListener
	if v.playback.InvolvementSocket != "" {
		socket, err = listenForInvolvement(v.playback.InvolvementSocket)
		if err != nil {
			cache.shutdown()
			runner.Close()
			cache.release()
			return "the playback involvement socket could not be bound: " + err.Error()
		}
	}
	v.ownership.start(kernel)
	if err := kernel.BackgroundRead(kernel.Context(), func(b *api.Background) error { return v.ownership.observe(b) }); err != nil {
		if socket != nil {
			socket.Close()
			socket.release()
		}
		cache.shutdown()
		runner.Close()
		cache.release()
		return "the library lifecycle policy could not be read: " + err.Error()
	}
	v.tasks = kernel.Tasks()
	v.kernel, v.runner, v.cache = kernel, runner, cache
	v.life, v.stop = context.WithCancel(kernel.Context())
	v.probes = newVodProbes(v.life, v.tasks.Go)
	v.encoder = newVODEngine(v.playback)
	if v.encoder.config.backend == "vaapi" {
		_, _ = v.beginEncoderCheck(false)
	}
	v.socket = socket
	v.captions = newVODCaptionIndexes(v.life, v.tasks.Go)
	v.tasks.Go(v.sweep)
	if socket != nil && !v.tasks.Go(func() { v.serveInvolvement(socket) }) {
		socket.Close()
		socket.release()
		v.socket = nil
	}
	kernel.OnClose(v.close)
	return ""
}

func (v vodRoutes) close() {
	v.encoder.mu.Lock()
	v.encoder.closed = true
	v.encoder.mu.Unlock()
	v.stop()
	if v.socket != nil {
		v.socket.Close()
	}
	v.closeSessions()
	v.cache.shutdown()
	v.tasks.Wait()
	v.runner.Close()
	v.ownership.tasks.Wait()
	v.cache.release()
}

type streamSource struct {
	file     media.Row
	path     string
	identity syscall.Stat_t
	resource api.ClaimResource
}

func sameReadIdentity(a, b syscall.Stat_t) bool {
	return b.Mode&syscall.S_IFMT == syscall.S_IFREG && a.Dev == b.Dev && a.Ino == b.Ino && a.Size == b.Size && a.Mtim == b.Mtim
}

func statPath(path string) (syscall.Stat_t, error) {
	var info syscall.Stat_t
	err := syscall.Stat(path, &info)
	return info, err
}

func refusal(err error) error {
	var known *media.Refusal
	if errors.As(err, &known) {
		return api.Fail(known.Status, known.Message)
	}
	return err
}

func (v vodRoutes) fileAllowed(s *api.Scope, file media.Row) (bool, error) {
	restricted, allowed, err := s.LibraryAccess()
	if err != nil || !restricted {
		return err == nil, err
	}
	library, ok := file["library_id"].Text()
	return ok && slices.Contains(allowed, library), nil
}

func (v vodRoutes) fileVisible(s *api.Scope, file media.Row) error {
	if _, err := s.TitleRow(api.JSString(file["title_id"].JS())); err != nil {
		return err
	}
	allowed, err := v.fileAllowed(s, file)
	if err != nil {
		return err
	}
	if !allowed {
		return api.Fail(404, messageFileUnavailable)
	}
	return nil
}

func (v vodRoutes) excluded(s *api.Scope, fileID any, path string) (bool, error) {
	allowed, err := media.NewPointResolver(v.media, s).WholeFileAllowed(api.JSString(fileID), path)
	return !allowed, err
}

func presentFile(s *api.Scope, fileID string) (media.Row, error) {
	return firstRow(s, "SELECT * FROM files WHERE id=? AND present=1", fileID)
}

func (v vodRoutes) resolveStream(s *api.Scope, fileID string) (streamSource, error) {
	file, err := presentFile(s, fileID)
	if err != nil {
		return streamSource{}, err
	}
	if file == nil {
		return streamSource{}, api.Fail(404, messageFileUnavailable)
	}
	if err := v.fileVisible(s, file); err != nil {
		return streamSource{}, err
	}
	stored, _ := file["path"].Text()
	path, err := media.NewPointResolver(v.media, s).MediaPath(stored)
	if err != nil {
		return streamSource{}, refusal(err)
	}
	if excluded, err := v.excluded(s, file["id"].JS(), path); err != nil || excluded {
		if err == nil {
			err = api.Fail(404, messageFileUnavailable)
		}
		return streamSource{}, err
	}
	info, err := statPath(path)
	if err != nil || info.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return streamSource{}, api.Fail(404, messageFileUnavailable)
	}
	if info.Size > 1<<53-1 {
		return streamSource{}, api.Fail(413, messageFileTooLarge)
	}
	library, _ := file["library_id"].Text()
	return streamSource{file: file, path: path, identity: info, resource: api.FileScope(api.JSString(file["id"].JS()), library, uint64(info.Dev), info.Ino)}, nil
}

func sameBinding(a, b media.Row) bool {
	for _, field := range bindingFields {
		if !strictlyEqual(a[field], b[field]) {
			return false
		}
	}
	return true
}

func (v vodRoutes) revalidateStream(s *api.Scope, src streamSource) error {
	current, err := presentFile(s, api.JSString(src.file["id"].JS()))
	if err != nil {
		return err
	}
	if current == nil || !sameBinding(current, src.file) {
		return api.Fail(409, messageFileBindingChanged)
	}
	if err := v.fileVisible(s, current); err != nil {
		return err
	}
	stored, _ := current["path"].Text()
	path, err := media.NewPointResolver(v.media, s).MediaPath(stored)
	if err != nil || path != src.path {
		return api.Fail(409, messageFileChanged)
	}
	info, err := statPath(path)
	if err != nil || !sameReadIdentity(src.identity, info) {
		return api.Fail(409, messageFileChanged)
	}
	if excluded, err := v.excluded(s, current["id"].JS(), path); err != nil || excluded {
		if err == nil {
			err = api.Fail(409, messageFileChanged)
		}
		return err
	}
	return nil
}

type byteRange struct {
	start, end int64
}

func jsSafeInteger(digits string) (int64, bool) {
	value, err := strconv.ParseFloat(digits, 64)
	if err != nil || value > 1<<53-1 {
		return 0, false
	}
	return int64(value), true
}

func parseRange(values []string, size int64) (*byteRange, bool) {
	header := strings.Join(values, ", ")
	if header == "" {
		return nil, true
	}
	match := rangeGrammar.FindStringSubmatch(header)
	if match == nil || (match[1] == "" && match[2] == "") || size <= 0 {
		return nil, false
	}
	var start, end int64
	if match[1] == "" {
		suffix, ok := jsSafeInteger(match[2])
		if !ok || suffix <= 0 {
			return nil, false
		}
		start, end = max(0, size-suffix), size-1
	} else {
		var ok bool
		if start, ok = jsSafeInteger(match[1]); !ok {
			return nil, false
		}
		end = size - 1
		if match[2] != "" {
			last, err := strconv.ParseFloat(match[2], 64)
			if err != nil && !math.IsInf(last, 1) {
				return nil, false
			}
			last = math.Min(last, float64(size-1))
			if last > 1<<53-1 {
				return nil, false
			}
			end = int64(last)
		}
	}
	if start < 0 || start >= size || end < start {
		return nil, false
	}
	return &byteRange{start, end}, true
}

type fileBody struct {
	file              *os.File
	identity          syscall.Stat_t
	requireChangeTime bool
	position          int64
	end               int64
}

func (b *fileBody) unchanged() error {
	var now syscall.Stat_t
	if err := syscall.Fstat(int(b.file.Fd()), &now); err != nil || !sameReadIdentity(b.identity, now) ||
		(b.requireChangeTime && b.identity.Ctim != now.Ctim) {
		return api.Fail(409, messageFileChanged)
	}
	return nil
}

func (b *fileBody) next() ([]byte, error) {
	if err := b.unchanged(); err != nil {
		return nil, err
	}
	chunk := make([]byte, min(vodChunk, b.end-b.position))
	n, err := b.file.ReadAt(chunk, b.position)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, api.Fail(409, messageFileChanged)
	}
	if err := b.unchanged(); err != nil {
		return nil, err
	}
	if n == 0 {
		return nil, api.Fail(409, messageFileChanged)
	}
	b.position += int64(n)
	return chunk[:n], nil
}

func (v vodRoutes) openBody(r *api.Request, target string, identity syscall.Stat_t, check func(*api.Scope) error, span *byteRange) (*fileBody, error) {
	if err := r.Read(check); err != nil {
		return nil, err
	}
	var file *os.File
	err := r.Read(func(s *api.Scope) error {
		opened, err := media.OpenForServing(v.media, s, media.LibraryFile(target))
		if err != nil {
			return refusal(err)
		}
		file = opened
		return nil
	})
	if err != nil {
		return nil, err
	}
	body := &fileBody{file: file, identity: identity, end: identity.Size}
	if span != nil {
		body.position, body.end = span.start, span.end+1
	}
	if err := body.unchanged(); err != nil {
		file.Close()
		return nil, err
	}
	if err := r.Read(check); err != nil {
		file.Close()
		return nil, err
	}
	return body, nil
}

func (v vodRoutes) stream(r *api.Request) (api.Response, error) {
	return v.streamFile(r, r.Param("file"))
}

func (v vodRoutes) streamFile(r *api.Request, fileID string) (api.Response, error) {
	head := r.HTTP.Method == http.MethodHead
	var src streamSource
	if err := r.Read(func(s *api.Scope) error {
		var err error
		if src, err = v.resolveStream(s, fileID); err != nil {
			return err
		}
		return v.ownership.observe(s)
	}); err != nil {
		return api.Response{}, err
	}
	read, err := v.ownership.rawRead(src.resource, head)
	if err != nil {
		return api.Response{}, err
	}
	handed := false
	defer func() {
		if !handed {
			read.done()
		}
	}()
	held := func(scope *api.Scope) error {
		if err := v.ownership.observe(scope); err != nil {
			return err
		}
		if err := read.check(); err != nil {
			return err
		}
		return v.revalidateStream(scope, src)
	}
	if err := r.Read(held); err != nil {
		return api.Response{}, err
	}
	span, ok := parseRange(r.HTTP.Header.Values("Range"), src.identity.Size)
	if !ok {
		return invalidVODRange(src.identity.Size), nil
	}
	claim, err := r.Kernel().AcquireIOClaim(r.Context(), "playback", []api.ClaimResource{src.resource})
	if err != nil {
		return api.Response{}, err
	}
	check := func(s *api.Scope) error {
		if err := claim.Check(s); err != nil {
			return err
		}
		return held(s)
	}
	response, err := v.serveOriginal(r, src, span, read, check, func() error { return r.Read(check) }, func() { claim.Release() })
	handed = err == nil
	if !handed {
		claim.Release()
	}
	return response, err
}

func invalidVODRange(size int64) api.Response {
	return api.Response{Status: http.StatusRequestedRangeNotSatisfiable, Stream: func(w http.ResponseWriter, status int) {
		h := w.Header()
		h.Del("Cache-Control")
		h.Del("Content-Type")
		h.Del("X-Content-Type-Options")
		h.Set("Content-Range", "bytes */"+strconv.FormatInt(size, 10))
		h.Set("Accept-Ranges", "bytes")
		w.WriteHeader(status)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
	}}
}

func (v vodRoutes) serveOriginal(r *api.Request, src streamSource, span *byteRange, read *vodRead, held func(*api.Scope) error, current func() error, release func()) (api.Response, error) {
	size := src.identity.Size
	status, length := http.StatusOK, size
	if span != nil {
		status, length = http.StatusPartialContent, span.end-span.start+1
	}
	headers := func(h http.Header) {
		h.Set("Accept-Ranges", "bytes")
		h.Set("Content-Length", strconv.FormatInt(length, 10))
		if span != nil {
			h.Set("Content-Range", "bytes "+strconv.FormatInt(span.start, 10)+"-"+strconv.FormatInt(span.end, 10)+"/"+strconv.FormatInt(size, 10))
		}
	}
	contentType := api.JSString(src.file["mime"].JS())
	if r.HTTP.Method == http.MethodHead {
		if err := r.Read(held); err != nil {
			return api.Response{}, err
		}
		return api.Response{Status: status, ContentType: contentType, CacheControl: vodPrivate, Stream: func(w http.ResponseWriter, status int) {
			defer read.done()
			defer release()
			headers(w.Header())
			w.WriteHeader(status)
		}}, nil
	}
	body, err := v.openBody(r, api.JSString(src.file["path"].JS()), src.identity, held, span)
	if err != nil {
		return api.Response{}, err
	}
	if err := current(); err != nil {
		body.file.Close()
		return api.Response{}, err
	}
	return api.Response{Status: status, ContentType: contentType, CacheControl: vodPrivate, Stream: func(w http.ResponseWriter, status int) {
		defer read.done()
		defer release()
		closed := false
		defer func() {
			if !closed {
				body.file.Close()
			}
		}()
		headers(w.Header())
		w.WriteHeader(status)
		writeVodBody(r.Context(), w, body, read, current)
		closed = true
		if err := body.file.Close(); err != nil {
			panic(http.ErrAbortHandler)
		}
	}}, nil
}

func (v vodRoutes) inspectSubtitle(r *api.Request) (bool, error) {
	if r.Standalone() || !migrationID.MatchString(r.Param("subtitle")) {
		return false, nil
	}
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		present, err := sourceTableExists(s, "jellyfin_migration_subtitles")
		toNode = present
		return err
	})
	return toNode, err
}

type subtitleSource struct {
	subtitle, owner     media.Row
	path, sourcePath    string
	identity, ownerInfo syscall.Stat_t
	migrated            bool
}

func (v vodRoutes) resolveSubtitle(s *api.Scope, id string) (subtitleSource, error) {
	sub, err := firstRow(s, "SELECT s.*,f.title_id FROM subtitles s JOIN files f ON f.id=s.file_id WHERE s.id=? AND f.present=1", id)
	if err != nil {
		return subtitleSource{}, err
	}
	if sub == nil {
		return subtitleSource{}, api.Fail(404, messageSubtitleGone)
	}
	if _, err := s.TitleRow(api.JSString(sub["title_id"].JS())); err != nil {
		return subtitleSource{}, err
	}
	owner, err := firstRow(s, "SELECT * FROM files WHERE id=?", sub["file_id"].JS())
	if err != nil {
		return subtitleSource{}, err
	}
	allowed, err := v.fileAllowed(s, owner)
	if err != nil {
		return subtitleSource{}, err
	}
	if !allowed {
		return subtitleSource{}, api.Fail(404, messageFileUnavailable)
	}
	ownerPath, _ := owner["path"].Text()
	if excluded, err := v.excluded(s, sub["file_id"].JS(), ownerPath); err != nil || excluded {
		if err == nil {
			err = api.Fail(404, messageSubtitleGone)
		}
		return subtitleSource{}, err
	}
	resolver := media.NewPointResolver(v.media, s)
	stored, _ := sub["path"].Text()
	path, err := resolver.MediaPath(stored)
	if err != nil {
		return subtitleSource{}, refusal(err)
	}
	sourcePath, err := resolver.MediaPath(ownerPath)
	if err != nil {
		return subtitleSource{}, refusal(err)
	}
	info, err := statPath(path)
	if err != nil {
		return subtitleSource{}, api.Fail(500, api.MessageInternal)
	}
	ownerInfo, err := statPath(sourcePath)
	if err != nil {
		return subtitleSource{}, api.Fail(500, api.MessageInternal)
	}
	if info.Mode&syscall.S_IFMT != syscall.S_IFREG || ownerInfo.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return subtitleSource{}, api.Fail(404, messageSubtitleGone)
	}
	if info.Size > subtitleLimit {
		return subtitleSource{}, api.Fail(400, messageSubtitleTooLarge)
	}
	return subtitleSource{subtitle: sub, owner: owner, path: path, sourcePath: sourcePath, identity: info, ownerInfo: ownerInfo}, nil
}

func (v vodRoutes) revalidateSubtitle(s *api.Scope, src subtitleSource) error {
	if src.migrated {
		return v.revalidateMigrationSubtitle(s, src)
	}
	current, err := presentFile(s, api.JSString(src.subtitle["file_id"].JS()))
	if err != nil {
		return err
	}
	currentSub, err := firstRow(s, "SELECT file_id,path FROM subtitles WHERE id=?", src.subtitle["id"].JS())
	if err != nil {
		return err
	}
	if current == nil || currentSub == nil || !strictlyEqual(currentSub["file_id"], src.subtitle["file_id"]) || !strictlyEqual(currentSub["path"], src.subtitle["path"]) || !sameBinding(current, src.owner) {
		return api.Fail(409, messageSubtitleChanged)
	}
	if _, err := s.TitleRow(api.JSString(src.owner["title_id"].JS())); err != nil {
		return err
	}
	allowed, err := v.fileAllowed(s, src.owner)
	if err != nil {
		return err
	}
	if !allowed {
		return api.Fail(404, messageFileUnavailable)
	}
	resolver := media.NewPointResolver(v.media, s)
	ownerPath, _ := src.owner["path"].Text()
	subPath, _ := src.subtitle["path"].Text()
	sourcePath, sourceErr := resolver.MediaPath(ownerPath)
	path, pathErr := resolver.MediaPath(subPath)
	info, statErr := statPath(src.sourcePath)
	if sourceErr != nil || pathErr != nil || sourcePath != src.sourcePath || path != src.path || statErr != nil || !sameReadIdentity(src.ownerInfo, info) {
		return api.Fail(409, messageSubtitleChanged)
	}
	if excluded, err := v.excluded(s, src.subtitle["file_id"].JS(), src.sourcePath); err != nil || excluded {
		if err == nil {
			err = api.Fail(409, messageSubtitleChanged)
		}
		return err
	}
	claimed, err := resolver.PathClaimed(src.path)
	if err != nil || claimed {
		if err == nil {
			err = api.Fail(409, messageSubtitleChanged)
		}
		return err
	}
	return nil
}

func (v vodRoutes) subtitle(r *api.Request) (api.Response, error) {
	id := r.Param("subtitle")
	var src subtitleSource
	if err := r.Read(func(s *api.Scope) error {
		var err error
		if r.Standalone() {
			var found bool
			src, found, err = v.resolveMigrationSubtitle(s, id)
			if err != nil || found {
				return err
			}
		}
		src, err = v.resolveSubtitle(s, id)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if src.migrated && scanText(src.subtitle, "origin") != "local" {
		bytes, _ := src.subtitle["bytes"].JS().(jsjson.Uint8Array)
		return migrationSubtitleReply(bytes, scanText(src.subtitle, "format"))
	}
	library, _ := src.owner["library_id"].Text()
	claim, err := r.Kernel().AcquireIOClaim(r.Context(), "playback", []api.ClaimResource{
		api.FileScope(api.JSString(src.subtitle["file_id"].JS()), library, uint64(src.ownerInfo.Dev), src.ownerInfo.Ino),
		api.FileScope("subtitle:"+id, library, uint64(src.identity.Dev), src.identity.Ino),
	})
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	held := func(s *api.Scope) error {
		if err := claim.Check(s); err != nil {
			return err
		}
		return v.revalidateSubtitle(s, src)
	}
	body, err := v.openBody(r, api.JSString(src.subtitle["path"].JS()), src.identity, held, nil)
	if err != nil {
		return api.Response{}, err
	}
	closed := false
	defer func() {
		if !closed {
			body.file.Close()
		}
	}()
	var contents bytes.Buffer
	for body.position < body.end {
		if err := r.Read(held); err != nil {
			return api.Response{}, err
		}
		chunk, err := body.next()
		if err != nil {
			return api.Response{}, err
		}
		if err := r.Read(held); err != nil {
			return api.Response{}, err
		}
		contents.Write(chunk)
	}
	closed = true
	if err := body.file.Close(); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(held); err != nil {
		return api.Response{}, err
	}
	if src.migrated {
		return migrationSubtitleReply(contents.Bytes(), scanText(src.subtitle, "format"))
	}
	text := strings.TrimPrefix(jsstring.DecodeStrippingBOM(contents.Bytes()), "\uFEFF")
	if strings.ToLower(nodepath.Ext(src.path)) == ".srt" {
		text = "WEBVTT\n\n" + srtTimestamp.ReplaceAllString(text, "$1.$2")
	}
	return api.Response{Status: http.StatusOK, Payload: []byte(text), ContentType: "text/vtt; charset=utf-8", CacheControl: "private, no-store"}, nil
}

func newVODRoutes(env mediaEnv) vodRoutes {
	return vodRoutes{media: env.media, ownership: newVodOwnership(), manager: newVodManager(), vodRuntime: &vodRuntime{playback: env.playback, media: env.media}}
}

func vodGroup(env mediaEnv) []api.Route {
	return newVODRoutes(env).routes()
}

func (v vodRoutes) routes() []api.Route {
	withheld := v.media.NodeRelative()
	var routes []api.Route
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		routes = append(routes, api.Route{Group: "vod", Method: method, Path: "stream/:file/*", Tables: vodTables, Withheld: withheld, NotReady: vodNotReady, Start: v.open, Handle: v.stream})
	}
	routes = append(routes, api.Route{Group: "vod", Method: http.MethodGet, Path: "subtitles/:subtitle/*", Tables: vodTables, Withheld: withheld, NotReady: vodNotReady, Inspect: v.inspectSubtitle, Handle: v.subtitle})
	return append(routes, v.sessionRoutes()...)
}

type mediaEnv struct {
	media    media.Options
	playback nodeenv.Playback
}
