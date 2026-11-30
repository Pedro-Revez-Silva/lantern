package routes

import (
	"context"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/media"
)

const (
	shiftEnded      = "This paused range has ended. Return to live or choose a point again."
	shiftRestricted = "restricted"
	shiftUnknown    = "Unknown live resource."
)

var shiftMessages = map[string]string{
	"off":           "Pause and rewind are not turned on for this server.",
	"invalid":       "Pause and rewind are unavailable because of a server setting. Ask the server owner to check it.",
	shiftRestricted: "Pause and rewind are available only on profiles without content limits. Live TV still works.",
	"provider":      "Pause and rewind are not available for this channel’s stream type. Live TV still works.",
	"starting":      "Pause and rewind become available a few seconds after the channel starts playing.",
	"capacity":      "The live cache is too full to keep a pause buffer for this channel. Live TV still works.",
	"restart":       "Pause and rewind start the next time this channel is tuned while no one else is watching or recording it.",
	"interrupted":   "The pause buffer for this channel was interrupted. Live TV continues.",
	"stopped":       "This channel stopped. Retry the stream.",
	"update":        "Pause and rewind for this channel need an updated Lantern app. Update the app, then tune the channel again. Live TV still works.",
}

var (
	shiftVariant   = regexp.MustCompile(`^stream([0-9]+)\.m3u8$`)
	shiftSegment   = regexp.MustCompile(`^seg([0-9]+)-[0-9]+\.ts$`)
	shiftTaggedURI = regexp.MustCompile(`URI="([^"]+)"`)
)

type liveArchive struct {
	livetv.ShiftArchive
	seconds int
}

type liveShiftSelection struct {
	ID    string  `json:"id"`
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

type liveShiftView struct {
	liveShiftSelection
	snapshot livetv.ShiftSnapshot
	owner    *liveArchive
	expires  int64
}

func (s *liveSession) viewAtLocked(now int64) *liveShiftView {
	if s.view != nil && s.view.expires < now {
		s.view = nil
	}
	return s.view
}

type liveShiftDTO struct {
	Available bool                `json:"available"`
	Reason    *string             `json:"reason"`
	Message   *string             `json:"message"`
	Maximum   int                 `json:"maximumSeconds"`
	Window    *livetv.ShiftBounds `json:"window"`
	View      *liveShiftSelection `json:"view"`
}

type liveShiftViewDTO struct {
	liveShiftSelection
	StreamURL         string  `json:"streamUrl"`
	Position          float64 `json:"position"`
	Clamped           bool    `json:"clamped"`
	Oldest            float64 `json:"oldest"`
	Live              float64 `json:"live"`
	Lease             int     `json:"leaseSeconds"`
	PresentationDelay float64 `json:"presentationDelay"`
}

func liveShiftClock(r *api.Request) bool {
	clock, _ := r.SearchParam("clock")
	return clock == "1"
}

func (l *liveRoutes) shiftStatus(session *liveSession, profile api.Profile, clock bool) liveShiftDTO {
	session.shiftMu.Lock()
	defer session.shiftMu.Unlock()
	session.clock = session.clock || clock
	status, _, _ := l.currentShift(session, profile)
	return status
}

func (l *liveRoutes) currentShift(session *liveSession, profile api.Profile) (liveShiftDTO, *liveArchive, livetv.ShiftState) {
	minutes := tvTimeshiftMinutes(l.env.tv.TimeshiftMinutes)
	status := liveShiftDTO{Maximum: max(0, minutes) * 60}
	var reason, message string
	var owner *liveArchive
	var state livetv.ShiftState
	switch {
	case session.implicit || minutes == 0:
		reason = "off"
	case minutes < 0:
		reason = "invalid"
	case profile.AgeLimit != nil:
		reason = shiftRestricted
	case session.slot.ctx.Err() != nil:
		reason = "stopped"
	default:
		l.viewers.mu.Lock()
		owner = session.slot.shift
		unbufferedProvider := session.slot.unbufferedProvider
		l.viewers.mu.Unlock()
		if owner == nil {
			reason = "starting"
			if unbufferedProvider {
				reason = "provider"
			}
		} else {
			state = owner.State()
			reason, message = state.Reason, state.Message
			if reason == "" && (state.Bounds == nil || state.Generation == 0) {
				reason = "starting"
			}
			if reason == "" && state.PresentationDelay > 0 && !session.clock {
				reason = "update"
			}
		}
	}
	if reason != "" {
		if message == "" {
			message = shiftMessages[reason]
		}
		status.Reason, status.Message = &reason, &message
		session.view = nil
		return status, owner, state
	}
	status.Available, status.Window = true, state.Bounds
	if view := session.viewAtLocked(l.viewers.kernel.Now()); view != nil {
		if view.owner == owner && view.snapshot.Generation == state.Generation {
			status.View = &view.liveShiftSelection
		} else {
			session.view = nil
		}
	}
	return status, owner, state
}

func (status liveShiftDTO) refusal() error {
	if *status.Reason == shiftRestricted {
		return api.Fail(403, *status.Message)
	}
	return api.Fail(409, *status.Message)
}

func (l *liveRoutes) timeshift(r *api.Request) (api.Response, error) {
	var target livetv.ShiftTarget
	switch r.HTTP.Method {
	case http.MethodDelete:
		return l.remove(r, false)
	case http.MethodPost:
		var err error
		target, err = parseLiveSeek(r)
		if err != nil {
			return api.Response{}, err
		}
	case http.MethodGet:
	default:
		return unknownLiveEndpoint(r)
	}
	session, profile, err := l.own(r, r.Param("session"), true)
	if err != nil {
		return api.Response{}, err
	}
	if r.HTTP.Method == http.MethodGet {
		return api.JSON(l.shiftStatus(session, profile, liveShiftClock(r))), nil
	}
	return l.seek(r, session, profile, target)
}

func parseLiveSeek(r *api.Request) (livetv.ShiftTarget, error) {
	trueValue := func(value any) (any, bool) { return value, value == true }
	args, err := shaped(r, true, []api.Field{
		{Name: "at", Check: finiteBetween(0, 10_000_000), Optional: true},
		{Name: "behind", Check: finiteBetween(0, 3600), Optional: true},
		{Name: "oldest", Check: trueValue, Optional: true},
	})
	if err != nil {
		return livetv.ShiftTarget{}, err
	}
	if len(args.Keys()) != 1 {
		return livetv.ShiftTarget{}, api.Fail(400, api.MessageInvalidFields)
	}
	target := livetv.ShiftTarget{Oldest: args.flag("oldest"), Behind: args.present("behind")}
	if target.Behind {
		target.Seconds, _ = args.value("behind").(float64)
	} else {
		target.Seconds, _ = args.value("at").(float64)
	}
	return target, nil
}

func (l *liveRoutes) seek(r *api.Request, session *liveSession, profile api.Profile, target livetv.ShiftTarget) (api.Response, error) {
	session.shiftMu.Lock()
	defer session.shiftMu.Unlock()
	session.clock = session.clock || liveShiftClock(r)
	status, owner, state := l.currentShift(session, profile)
	if !status.Available {
		return api.Response{}, status.refusal()
	}
	snapshot, err := owner.Snapshot(target)
	if err != nil {
		return api.Response{}, err
	}
	if snapshot.Generation != state.Generation {
		return api.Response{}, api.Fail(410, shiftEnded)
	}
	if session.ctx.Err() != nil {
		return api.Response{}, api.Fail(410, liveExpired)
	}
	selection := liveShiftSelection{ID: newSessionID(), Start: snapshot.Start, End: snapshot.End}
	view := &liveShiftView{liveShiftSelection: selection, snapshot: snapshot, owner: owner,
		expires: r.Now() + int64(owner.seconds+120)*1000}
	session.view = view
	return api.JSON(liveShiftViewDTO{
		liveShiftSelection: selection, StreamURL: session.streamURL() + "&view=" + view.ID,
		Position: snapshot.Position, Clamped: snapshot.Clamped, Oldest: snapshot.Oldest,
		Live: snapshot.Live, Lease: 45, PresentationDelay: snapshot.PresentationDelay,
	}), nil
}

func (l *liveRoutes) verifyShift(ctx context.Context, session *liveSession, viewID string) (*liveShiftView, error) {
	profile, err := l.authorizeViewer(ctx, session, false)
	if err != nil {
		return nil, err
	}
	session.shiftMu.Lock()
	defer session.shiftMu.Unlock()
	if !l.viewers.current(session) {
		return nil, api.Fail(410, "This live session has ended. Return to live to continue watching.")
	}
	status, _, _ := l.currentShift(session, profile)
	if !status.Available {
		return nil, status.refusal()
	}
	view := session.viewAtLocked(l.viewers.kernel.Now())
	if view == nil || view.ID != viewID {
		return nil, api.Fail(410, shiftEnded)
	}
	return view, nil
}

func (l *liveRoutes) shiftResource(r *api.Request, session *liveSession, viewID, name string, cap int, capped bool) (api.Response, error) {
	if name == "" {
		name = "master.m3u8"
	}
	variant, segment := shiftVariant.FindStringSubmatch(name), shiftSegment.FindStringSubmatch(name)
	if name != "master.m3u8" && variant == nil && segment == nil {
		return api.Response{}, api.Fail(404, shiftUnknown)
	}
	view, err := l.verifyShift(r.Context(), session, viewID)
	if err != nil {
		return api.Response{}, err
	}
	playlist := view.snapshot.Master
	if variant != nil {
		index, err := strconv.Atoi(variant[1])
		if err != nil || index >= len(view.snapshot.Variants) {
			return api.Response{}, api.Fail(404, shiftUnknown)
		}
		playlist = view.snapshot.Variants[index]
	}
	if segment != nil && !view.snapshot.Names[name] {
		return api.Response{}, api.Fail(404, "This resource is not part of the paused range.")
	}
	if capped {
		master, allowed, err := media.CapPlaylist(view.snapshot.Master, cap, true, "channel")
		if err != nil {
			var refusal *media.CapError
			if errors.As(err, &refusal) {
				return api.Response{}, api.Fail(refusal.Status, refusal.Message)
			}
			return api.Response{}, err
		}
		rung := name
		if segment != nil {
			rung = "stream" + segment[1] + ".m3u8"
		}
		if name == "master.m3u8" {
			playlist = master
		} else if !allowed[rung] {
			return api.Response{}, api.Fail(403, "This live version is above the selected quality cap. Reload the channel.")
		}
	}
	if segment != nil {
		return l.shiftMedia(r, session, view, name)
	}
	rewritten, err := rewriteShiftPlaylist(playlist, session.streamURL()+"&view="+view.ID, cap, capped)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := l.verifyShift(r.Context(), session, viewID); err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: 200, Payload: []byte(rewritten), ContentType: playlistType, CacheControl: liveCacheControl}, nil
}

func rewriteShiftPlaylist(playlist, base string, cap int, capped bool) (string, error) {
	lines := strings.Split(strings.ReplaceAll(playlist, "\r\n", "\n"), "\n")
	link := func(name string) string {
		if !shiftVariant.MatchString(name) && !shiftSegment.MatchString(name) {
			return ""
		}
		return media.WithCap(base+"&native="+name, cap, capped)
	}
	for i, raw := range lines {
		name := jsstring.Trim(raw)
		if name == "" {
			continue
		}
		if strings.HasPrefix(name, "#") {
			var invalid bool
			lines[i] = shiftTaggedURI.ReplaceAllStringFunc(raw, func(attr string) string {
				address := link(attr[5 : len(attr)-1])
				invalid = invalid || address == ""
				return `URI="` + address + `"`
			})
			if !invalid {
				continue
			}
			return "", api.Fail(502, "The live encoder produced an invalid resource.")
		}
		lines[i] = link(name)
		if lines[i] == "" {
			return "", api.Fail(502, "The live encoder produced an invalid resource.")
		}
	}
	return strings.Join(lines, "\n"), nil
}

func (l *liveRoutes) shiftMedia(r *api.Request, session *liveSession, view *liveShiftView, name string) (api.Response, error) {
	ctx, done, err := l.viewers.borrow(r, session)
	if err != nil {
		return api.Response{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	settled := done
	done = func() {
		cancel()
		settled()
	}
	verify := func() error {
		_, err := l.verifyShift(ctx, session, view.ID)
		return err
	}
	head := r.HTTP.Method == http.MethodHead
	body, err := view.owner.Segment(ctx, view.snapshot.Generation, name, head, verify)
	if err == nil {
		err = verify()
	}
	if err != nil || head {
		if body != nil {
			body.Close()
		}
		done()
		return api.Response{Status: 200, Payload: []byte{}, ContentType: "video/mp2t", CacheControl: liveCacheControl}, err
	}
	if body == nil {
		done()
		return api.Response{}, api.Fail(410, livetv.ShiftPruned)
	}
	return api.Response{Status: 200, ContentType: "video/mp2t", CacheControl: liveCacheControl, Stream: func(w http.ResponseWriter, status int) {
		defer done()
		defer body.Close()
		w.WriteHeader(status)
		streamVerifiedLive(w, body, verify)
	}}, nil
}

func streamVerifiedLive(w http.ResponseWriter, body io.Reader, verify func() error) {
	controller := http.NewResponseController(w)
	buffer := make([]byte, 64<<10)
	for {
		if verify() != nil {
			panic(http.ErrAbortHandler)
		}
		n, err := body.Read(buffer)
		if n > 0 {
			if verify() != nil {
				panic(http.ErrAbortHandler)
			}
			if _, writeErr := w.Write(buffer[:n]); writeErr != nil || controller.Flush() != nil {
				panic(http.ErrAbortHandler)
			}
		}
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}
