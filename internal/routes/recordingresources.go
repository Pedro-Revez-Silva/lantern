package routes

import (
	"encoding/base64"
	"errors"
	"io"
	"math"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	recordingChunk         = 65536
	playlistType           = "application/vnd.apple.mpegurl"
	messageTrackGone       = "Recording track unavailable."
	messageTrackNotReady   = "This recording track is not ready yet."
	messageAboveCap        = "This recording version is above the selected quality cap. Reopen the recording."
	messageUnknownResource = "Unknown recording resource."
	messageCapInvalid      = "Choose a quality cap between 1p and 2160p, or Auto."
)

var (
	trackURI             = regexp.MustCompile(`URI="(track/[^"]+)"`)
	errMasterNotText     = errors.New("the recording master playlist is not text, so Node's string methods throw")
	errDurationNotNumber = errors.New("a recording fragment duration is not a number, so Node's toFixed throws")
)

func base64URL(raw []byte) string {
	return base64.RawURLEncoding.EncodeToString(raw)
}

func errorsIsUnproven(err error) bool {
	return errors.Is(err, api.ErrUnproven)
}

func toFixed6(x float64) string { return toFixed(x, 6) }

func toFixed(x float64, places int) string {
	if math.IsNaN(x) {
		return "NaN"
	}
	if math.Abs(x) >= 1e21 {
		return jsjson.FormatNumber(x)
	}
	sign := ""
	if x < 0 {
		sign, x = "-", -x
	}
	exact := new(big.Rat).SetFloat64(x)
	exact.Mul(exact, big.NewRat(int64(math.Pow10(places)), 1))
	exact.Add(exact, big.NewRat(1, 2))
	n := new(big.Int).Quo(exact.Num(), exact.Denom())
	digits := n.String()
	for len(digits) <= places {
		digits = "0" + digits
	}
	return sign + digits[:len(digits)-places] + "." + digits[len(digits)-places:]
}

func jsReplaceTemplate(template string, match []string) string {
	var out strings.Builder
	for i := 0; i < len(template); i++ {
		c := template[i]
		if c != '$' || i+1 >= len(template) {
			out.WriteByte(c)
			continue
		}
		next := template[i+1]
		switch {
		case next == '$':
			out.WriteByte('$')
			i++
		case next == '&':
			out.WriteString(match[0])
			i++
		case next >= '0' && next <= '9':
			n, width := int(next-'0'), 1
			if i+2 < len(template) && template[i+2] >= '0' && template[i+2] <= '9' {
				if two := n*10 + int(template[i+2]-'0'); two >= 1 && two < len(match) {
					n, width = two, 2
				}
			}
			if n >= 1 && n < len(match) {
				out.WriteString(match[n])
				i += width
			} else {
				out.WriteByte(c)
			}
		default:
			out.WriteByte(c)
		}
	}
	return out.String()
}

func rewriteMaster(master, base, trackQuery string) string {
	lines := strings.Split(master, "\n")
	template := `URI="` + base + `/$1` + trackQuery + `"`
	for i, line := range lines {
		if strings.HasPrefix(line, "track/") {
			lines[i] = base + "/" + line + trackQuery
			continue
		}
		lines[i] = trackURI.ReplaceAllStringFunc(line, func(found string) string {
			return jsReplaceTemplate(template, trackURI.FindStringSubmatch(found))
		})
	}
	return strings.Join(lines, "\n")
}

func sniffAsset(body []byte) string {
	switch {
	case len(body) == 16:
		return "application/octet-stream"
	case len(body) >= 6 && string(body[:6]) == "WEBVTT":
		return "text/vtt"
	case len(body) > 0 && body[0] == 0x47:
		return "video/mp2t"
	}
	if len(body) >= 8 {
		switch string(body[4:8]) {
		case "ftyp", "styp", "moof", "moov":
			return "video/mp4"
		}
	}
	return "video/mp2t"
}

type resourceRequest struct {
	kind, key string
	hasKey    bool
}

func resourcePath(r *api.Request) resourceRequest {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(path, "/")
	out := resourceRequest{kind: parts[2]}
	if len(parts) > 3 {
		out.key, out.hasKey = parts[3], true
	}
	return out
}

func (c recordingRoutes) resourceCheck(r *api.Request, recording string) func(*api.Scope) error {
	return func(s *api.Scope) error {
		_, err := c.resourceRow(s, r, recording)
		return err
	}
}

func (c recordingRoutes) resourceRow(s *api.Scope, r *api.Request, recording string) (media.Row, error) {
	if s.Profile.ID != r.Profile.ID {
		return nil, api.Fail(409, api.MessageProfileSwitched)
	}
	row, err := recordingRow(s, recording)
	if err != nil {
		return nil, err
	}
	age, err := c.env.classification(s, row)
	if err != nil {
		return nil, err
	}
	if !recordingAllowed(s.Profile, age) {
		return nil, api.Fail(404, messageRecordingGone)
	}
	state, err := recordingMediaState(s, recording)
	if err != nil {
		return nil, err
	}
	if state != "available" {
		return nil, api.Fail(404, messageRecordingGone)
	}
	return row, nil
}

func (c recordingRoutes) resource(r *api.Request) (api.Response, error) {
	if r.Profile.AccountID == "demo-household" {
		return api.Response{}, api.Fail(404, messageRecordingGone)
	}
	recording := r.Param("recording")
	viewers := r.SearchValues("viewer")
	if len(viewers) > 1 {
		return api.Response{}, api.Fail(400, messageViewerInvalid)
	}
	var token *string
	if len(viewers) == 1 {
		token = &viewers[0]
	}
	capValue, capped, ok := media.RequestedCap(r.SearchValues("cap"))
	if !ok {
		return api.Response{}, api.Fail(400, messageCapInvalid)
	}
	head := r.HTTP.Method == http.MethodHead
	target := resourcePath(r)
	verify := c.resourceCheck(r, recording)
	base := "/api/recordings/" + recording
	query := [][2]string{{"profile", r.Profile.ID}}
	if token != nil {
		query = append(query, [2]string{"viewer", *token})
	}
	profile := "?" + formEncode(query)
	trackQuery := media.WithCap(profile, capValue, capped)
	c.viewers.start(r.Kernel())
	var row media.Row
	err := r.Read(func(s *api.Scope) error {
		var err error
		row, err = c.resourceRow(s, r, recording)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	read, err := c.viewers.borrow(r, recording, token, verify, head)
	if err != nil {
		return api.Response{}, err
	}
	body, contentType, err := c.resourceBody(r, row, target, base, profile, trackQuery, capValue, capped)
	if err == nil {
		err = r.Read(func(s *api.Scope) error {
			if err := verify(s); err != nil {
				return err
			}
			return read.check(s)
		})
	}
	if err != nil {
		read.done()
		return api.Response{}, err
	}
	if head {
		read.done()
	}
	return api.Response{Status: http.StatusOK, ContentType: contentType, CacheControl: "private, no-store", Stream: func(w http.ResponseWriter, status int) {
		if head {
			w.WriteHeader(status)
			return
		}
		c.stream(w, r, read, body, status)
	}}, nil
}

func (c recordingRoutes) resourceBody(r *api.Request, row media.Row, target resourceRequest, base, profile, trackQuery string, capValue int, capped bool) ([]byte, string, error) {
	master, hasMaster := row["master"].Text()
	hasMaster = hasMaster && master != ""
	switch {
	case target.kind == "master.m3u8":
		if !row["master"].Truthy() {
			return nil, "", api.Fail(409, messageRecordingNoMedia)
		}
		if !hasMaster {
			return nil, "", errMasterNotText
		}
		text := master
		if capped {
			capped, _, err := media.CapPlaylist(master, capValue, true, "recording")
			if err != nil {
				return nil, "", capFailure(err)
			}
			text = capped
		}
		return []byte(rewriteMaster(text, base, trackQuery)), playlistType, nil
	case target.kind == "track" && target.key != "":
		if capped {
			if !row["master"].Truthy() {
				return nil, "", api.Fail(403, messageAboveCap)
			}
			if !hasMaster {
				return nil, "", errMasterNotText
			}
			_, allowed, err := media.CapPlaylist(master, capValue, true, "recording")
			if err != nil {
				return nil, "", capFailure(err)
			}
			if !allowed["track/"+target.key] {
				return nil, "", api.Fail(403, messageAboveCap)
			}
		}
		body, err := c.trackPlaylist(r, row, target.key, base, profile)
		return body, playlistType, err
	case target.kind == "asset" && target.key != "":
		body, err := c.asset(r, row, target.key)
		if err != nil {
			return nil, "", err
		}
		return body, sniffAsset(body), nil
	}
	return nil, "", api.Fail(404, messageUnknownResource)
}

func capFailure(err error) error {
	var refusal *media.CapError
	if errors.As(err, &refusal) {
		return api.Fail(refusal.Status, refusal.Message)
	}
	return err
}

func (c recordingRoutes) trackPlaylist(r *api.Request, row media.Row, key, base, profile string) ([]byte, error) {
	var out strings.Builder
	err := r.Read(func(s *api.Scope) error {
		track, err := firstRow(s, "SELECT * FROM dvr_tracks WHERE id=? AND recording_id=?", key, r.Param("recording"))
		if err != nil {
			return err
		}
		if track == nil {
			return api.Fail(404, messageTrackGone)
		}
		parts, err := scanRows(s, "SELECT * FROM dvr_fragments WHERE track_id=? ORDER BY created_at,rowid", track["id"].JS())
		if err != nil {
			return err
		}
		if len(parts) == 0 {
			return api.Fail(409, messageTrackNotReady)
		}
		longest := math.Inf(-1)
		for _, part := range parts {
			duration, ok := number(part["duration"])
			if !ok {
				return errDurationNotNumber
			}
			longest = math.Max(longest, duration)
		}
		if unprovableStart(parts) {
			return api.ErrUnproven
		}
		out.WriteString("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:" + jsjson.FormatNumber(math.Ceil(longest)) + "\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n")
		var previous store.Value
		for _, part := range parts {
			run := part["run_id"]
			if part["discontinuity"].Truthy() || (previous.Truthy() && !strictlyEqual(previous, run)) {
				out.WriteString("#EXT-X-DISCONTINUITY\n")
			}
			if part["init_asset"].Truthy() {
				out.WriteString("#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI=\"" + base + "/asset/" + api.JSString(part["init_asset"].JS()) + profile + "\"\n")
			}
			if part["key_asset"].Truthy() {
				out.WriteString("#EXT-X-KEY:METHOD=AES-128,URI=\"" + base + "/asset/" + api.JSString(part["key_asset"].JS()) + profile + "\",IV=" + api.JSString(part["iv"].JS()) + "\n")
			} else {
				out.WriteString("#EXT-X-KEY:METHOD=NONE\n")
			}
			if !part["starts_at"].IsNull() {
				at, _ := number(part["starts_at"])
				text, err := jsdate.ISOString(at)
				if err != nil {
					return err
				}
				out.WriteString("#EXT-X-PROGRAM-DATE-TIME:" + text + "\n")
			}
			duration, _ := number(part["duration"])
			out.WriteString("#EXTINF:" + toFixed6(duration) + ",\n" + base + "/asset/" + api.JSString(part["asset"].JS()) + profile + "\n")
			previous = run
		}
		if recordingTerminal(row["state"]) {
			out.WriteString("#EXT-X-ENDLIST\n")
		}
		return nil
	})
	return []byte(out.String()), err
}

func unprovableStart(parts []media.Row) bool {
	for _, part := range parts {
		if _, ok := number(part["starts_at"]); !ok && !part["starts_at"].IsNull() {
			return true
		}
	}
	return false
}

func strictlyEqual(a, b store.Value) bool {
	switch left := a.JS().(type) {
	case nil:
		return b.IsNull()
	case float64:
		right, ok := b.JS().(float64)
		return ok && left == right
	case string:
		right, ok := b.JS().(string)
		return ok && left == right
	}
	return false
}

func (c recordingRoutes) asset(r *api.Request, row media.Row, key string) ([]byte, error) {
	if !media.ValidAsset(key) {
		return nil, api.Fail(404, media.MessageAssetUnavailable)
	}
	referenced := false
	if err := r.Read(func(s *api.Scope) error {
		found, err := firstRow(s, "SELECT f.id FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? AND (f.asset=? OR f.init_asset=? OR f.key_asset=?) LIMIT 1", r.Param("recording"), key, key, key)
		referenced = found != nil
		return err
	}); err != nil {
		return nil, err
	}
	if !referenced {
		return nil, api.Fail(404, media.MessageAssetUnavailable)
	}
	if !c.env.recordsConfig {
		return nil, api.Fail(409, media.MessageArchiveUnconfigured)
	}
	claim, err := r.Kernel().AcquireIOClaim(r.Context(), "playback", []api.ClaimResource{api.AssetScope(key)})
	if err != nil {
		return nil, err
	}
	var body []byte
	err = r.Read(func(s *api.Scope) error {
		file, err := media.OpenForServing(c.env.media, s, media.ArchiveAsset(key))
		if errors.Is(err, media.ErrArchiveUninitialised) {
			return api.ErrUnproven
		}
		var refusal *media.Refusal
		if errors.As(err, &refusal) {
			return api.Fail(refusal.Status, refusal.Message)
		}
		if err != nil {
			return err
		}
		defer file.Close()
		if body, err = io.ReadAll(file); err != nil {
			return api.Fail(404, media.MessageAssetMissing)
		}
		return claim.Check(s)
	})
	claim.Release()
	if err != nil {
		return nil, err
	}
	if err := r.Read(c.resourceCheck(r, r.Param("recording"))); err != nil {
		return nil, err
	}
	return body, nil
}

func (c recordingRoutes) stream(w http.ResponseWriter, r *api.Request, read *recordingRead, body []byte, status int) {
	defer read.done()
	offset := 0
	pull := func() ([]byte, bool, error) {
		select {
		case <-read.aborted():
			return nil, false, errors.New("This recording viewer stopped. Open the recording again.")
		case <-r.Context().Done():
			return nil, false, r.Context().Err()
		default:
		}
		if err := r.Read(read.check); err != nil {
			return nil, false, err
		}
		end := min(len(body), offset+recordingChunk)
		chunk := body[offset:end]
		if len(chunk) > 0 {
			read.delivered()
		}
		offset = end
		return chunk, offset == len(body), nil
	}
	first, done, err := pull()
	if err != nil {
		w.Header().Set("Content-Length", "0")
		w.WriteHeader(status)
		return
	}
	if done {
		w.Header().Set("Content-Length", strconv.Itoa(len(first)))
		w.WriteHeader(status)
		_, _ = w.Write(first)
		return
	}
	second, done, err := pull()
	if err != nil {
		w.Header().Set("Content-Length", strconv.Itoa(len(first)))
		w.WriteHeader(status)
		_, _ = w.Write(first)
		return
	}
	w.WriteHeader(status)
	for _, chunk := range [][]byte{first, second} {
		if _, err := w.Write(chunk); err != nil {
			panic(http.ErrAbortHandler)
		}
	}
	for !done {
		var chunk []byte
		if chunk, done, err = pull(); err != nil {
			panic(http.ErrAbortHandler)
		}
		if _, err := w.Write(chunk); err != nil {
			panic(http.ErrAbortHandler)
		}
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
	}
}
