package routes

import (
	"context"
	"encoding/base32"
	"encoding/hex"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/vod"
)

const downloadDelugeInvalid = "Deluge returned invalid metadata."
const downloadDelugeUnreachable = "Deluge could not be reached. Refresh before retrying a dispatch."
const downloadDelugeSignIn = "Deluge Web UI sign-in failed. Check the Web UI password."
const downloadDelugeDisconnected = "The Deluge Web UI is not connected to a daemon. Connect it to the configured daemon in its Connection Manager; Lantern never connects or switches it."
const downloadDelugeWrongDaemon = "The Deluge Web UI is not connected to the configured daemon host. Lantern never connects or switches it, and nothing was submitted, refreshed or imported."
const downloadDelugeUnsupported = "This Deluge daemon is not a supported version. Lantern supports Deluge 2.1 or 2.2 with libtorrent 2.0.5 or newer 2.0.x, through its Web UI. Nothing was submitted."

var downloadDelugeCookie = regexp.MustCompile(`^_session_id=([a-f0-9]{64}[0-9]{1,5})(?:;|$)`)
var downloadDelugeVersion = regexp.MustCompile(`^2\.[12]\.[0-9]{1,4}(?:[.+-][0-9A-Za-z.+-]{0,64})?$`)
var downloadLibtorrentVersion = regexp.MustCompile(`^2\.0\.([0-9]{1,4})(?:\.[0-9]{1,4})?$`)
var downloadExactTopic = regexp.MustCompile(`^xt(?:\.[0-9]+)?$`)

type delugeReply struct {
	result any
	code   *int64
}

func (d *completedDownloader) delugeExchange(ctx context.Context, target downloadEndpoint, method string, params []any, cookie string, limit int64) (delugeReply, http.Header, error) {
	var result delugeReply
	id, err := downloaderRPCID()
	if err != nil {
		return result, nil, err
	}
	body, err := jsjson.Marshal(struct {
		Method string `json:"method"`
		Params []any  `json:"params"`
		ID     int64  `json:"id"`
	}{method, params, id})
	if err != nil {
		return result, nil, err
	}
	headers := []string{"Content-Type", "application/json", "Accept", "application/json"}
	if cookie != "" {
		headers = append(headers, "Cookie", cookie)
	}
	response, err := d.send(ctx, http.MethodPost, target.address, string(body), downloadDelugeUnreachable, headers...)
	if err != nil {
		return result, nil, err
	}
	if response.StatusCode != 200 {
		response.Body.Close()
		if response.StatusCode >= 300 && response.StatusCode < 400 {
			return result, nil, api.Fail(502, "Deluge redirected the Web UI request. Configure the exact /json URL; redirects are not followed.")
		}
		return result, nil, api.Fail(502, "Deluge could not complete this request.")
	}
	raw, err := downloadRead(response, limit, downloadDelugeInvalid)
	if err != nil {
		return result, nil, err
	}
	data, err := downloadParse(raw, downloadDelugeInvalid)
	if err != nil {
		return result, nil, err
	}
	object, ok := data.(*jsjson.Object)
	if !ok || vod.Optional(object, "id") != float64(id) {
		return result, nil, api.Fail(502, downloadDelugeInvalid)
	}
	value, present := object.Get("result")
	if !present {
		return result, nil, api.Fail(502, downloadDelugeInvalid)
	}
	result.result = value
	if failure, _ := object.Get("error"); failure != nil {
		code, ok := downloaderInteger(vod.Optional(failure, "code"))
		if !ok {
			return result, nil, api.Fail(502, downloadDelugeInvalid)
		}
		result.code = &code
	}
	return result, response.Header, nil
}

func (d *completedDownloader) delugeLogin(ctx context.Context, target downloadEndpoint) (string, error) {
	reply, headers, err := d.delugeExchange(ctx, target, "auth.login", []any{d.config.DelugePassword}, "", 4096)
	if err != nil {
		return "", err
	}
	cookie := ""
	for _, header := range headers.Values("Set-Cookie") {
		if match := downloadDelugeCookie.FindStringSubmatch(header); match != nil {
			cookie = "_session_id=" + match[1]
		}
	}
	if reply.code != nil || reply.result != true || cookie == "" {
		return "", api.Fail(502, downloadDelugeSignIn)
	}
	return cookie, nil
}

func (d *completedDownloader) delugeCall(ctx context.Context, target downloadEndpoint, method string, params []any, limit int64) (delugeReply, error) {
	for attempt := 0; attempt < 2; attempt++ {
		session, err := d.readCookie(ctx, downloadSession{}, func() (string, error) { return d.delugeLogin(ctx, target) })
		if err != nil {
			return delugeReply{}, err
		}
		reply, _, err := d.delugeExchange(ctx, target, method, params, session.cookie, limit)
		if err != nil {
			return delugeReply{}, err
		}
		if reply.code != nil {
			switch *reply.code {
			case 1:
				d.dropSession(session)
				continue
			case 2:
				return reply, api.Fail(409, downloadDelugeDisconnected)
			}
		}
		return reply, nil
	}
	return delugeReply{}, api.Fail(502, downloadDelugeSignIn)
}

func (d *completedDownloader) delugeDaemon(ctx context.Context, target downloadEndpoint, checkVersion bool) error {
	const bad = "Deluge could not report its daemon connection."
	connected, err := d.delugeCall(ctx, target, "web.connected", []any{}, 4096)
	if err != nil {
		return err
	}
	if connected.code != nil {
		return api.Fail(502, bad)
	}
	if connected.result != true {
		return api.Fail(409, downloadDelugeDisconnected)
	}
	hostID := strings.ToLower(jsstring.Trim(d.config.DelugeHost))
	host, err := d.delugeCall(ctx, target, "web.get_host_status", []any{hostID}, 4096)
	if err != nil {
		return err
	}
	if host.code != nil {
		return api.Fail(502, bad)
	}
	status, ok := host.result.([]any)
	if !ok || len(status) < 3 || status[0] != hostID {
		return api.Fail(502, downloadDelugeInvalid)
	}
	if status[1] != "Connected" {
		return api.Fail(409, downloadDelugeWrongDaemon)
	}
	if !checkVersion {
		return nil
	}
	version, _ := status[2].(string)
	if !downloadDelugeVersion.MatchString(version) {
		return api.Fail(409, downloadDelugeUnsupported)
	}
	reply, err := d.delugeCall(ctx, target, "core.get_libtorrent_version", []any{}, 4096)
	if err != nil {
		return err
	}
	version, _ = reply.result.(string)
	match := downloadLibtorrentVersion.FindStringSubmatch(version)
	if reply.code != nil || match == nil {
		return api.Fail(409, downloadDelugeUnsupported)
	}
	patch, _ := strconv.Atoi(match[1])
	if patch < 5 {
		return api.Fail(409, downloadDelugeUnsupported)
	}
	return nil
}

func downloadMagnetIdentity(uri string) (downloadIdentity, error) {
	var identity downloadIdentity
	invalid := api.Fail(502, downloadDelugeInvalid)
	if !strings.HasPrefix(uri, "magnet:?") {
		return identity, invalid
	}
	address, err := url.Parse(uri)
	if err != nil {
		return identity, invalid
	}
	for key, values := range address.Query() {
		if !downloadExactTopic.MatchString(key) {
			continue
		}
		for _, value := range values {
			value = strings.ToLower(value)
			switch {
			case strings.HasPrefix(value, "urn:btih:"):
				hash := strings.TrimPrefix(value, "urn:btih:")
				if len(hash) == 32 {
					raw, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(strings.ToUpper(hash))
					if err != nil {
						return identity, invalid
					}
					hash = hex.EncodeToString(raw)
				}
				if !downloadHex40.MatchString(hash) || identity.v1 != "" && identity.v1 != hash {
					return identity, invalid
				}
				identity.v1 = hash
			case strings.HasPrefix(value, "urn:btmh:"):
				hash := strings.TrimPrefix(value, "urn:btmh:")
				if !strings.HasPrefix(hash, "1220") || !downloadHex64.MatchString(hash[4:]) {
					return identity, invalid
				}
				hash = hash[4:]
				if identity.v2 != "" && identity.v2 != hash {
					return identity, invalid
				}
				identity.v2 = hash
			}
		}
	}
	if identity.v1 == "" && identity.v2 == "" {
		return identity, invalid
	}
	return identity, nil
}

func (d *completedDownloader) delugeHashes(ctx context.Context, target downloadEndpoint, id string) (downloadIdentity, error) {
	reply, err := d.delugeCall(ctx, target, "core.get_magnet_uri", []any{id}, 262144)
	if err != nil {
		return downloadIdentity{}, err
	}
	if reply.code != nil {
		return downloadIdentity{}, api.Fail(502, "Deluge could not report the full info hash of this torrent.")
	}
	text, _ := reply.result.(string)
	return downloadMagnetIdentity(text)
}

func (d *completedDownloader) delugeStatus(ctx context.Context, target downloadEndpoint, id string, fields []string, limit int64) (*jsjson.Object, error) {
	reply, err := d.delugeCall(ctx, target, "core.get_torrent_status", []any{id, fields}, limit)
	if err != nil {
		return nil, err
	}
	if reply.code != nil {
		return nil, api.Fail(502, "Deluge could not list this torrent.")
	}
	row, ok := reply.result.(*jsjson.Object)
	if !ok {
		return nil, api.Fail(502, downloadDelugeInvalid)
	}
	if row.Len() == 0 {
		return nil, nil
	}
	if downloaderValue(row, "hash") != id {
		return nil, api.Fail(502, downloadDelugeInvalid)
	}
	return row, nil
}

func (d *completedDownloader) delugeLocate(ctx context.Context, target downloadEndpoint, identity downloadIdentity) (completedTorrent, error) {
	var result completedTorrent
	if err := d.delugeDaemon(ctx, target, true); err != nil {
		return result, err
	}
	type locatedEntry struct {
		status *jsjson.Object
		hashes downloadIdentity
	}
	entries := map[string]locatedEntry{}
	rows := []any{}
	for _, id := range identity.ids() {
		status, err := d.delugeStatus(ctx, target, id,
			[]string{"hash", "state", "progress", "is_finished", "total_wanted", "total_remaining", "download_location", "num_pieces"}, 65536)
		if err != nil {
			return result, err
		}
		if status == nil {
			continue
		}
		hashes, err := d.delugeHashes(ctx, target, id)
		if err != nil {
			return result, err
		}
		entries[id] = locatedEntry{status, hashes}
		row := jsjson.NewObject()
		row.Set("hash", id)
		row.Set("infohash_v1", hashes.v1)
		row.Set("infohash_v2", hashes.v2)
		rows = append(rows, row)
	}
	if err := d.delugeDaemon(ctx, target, false); err != nil {
		return result, err
	}
	match := classifyTorrents(identity, rows)
	if err := downloadMatchError(match); err != nil {
		return result, err
	}
	entry := entries[match.id]
	state, stateOK := downloaderText(vod.Optional(entry.status, "state"), 40)
	progress, progressOK := downloaderRatio(vod.Optional(entry.status, "progress"), 100)
	finished, finishedOK := vod.Optional(entry.status, "is_finished").(bool)
	wanted, wantedOK := downloaderCount(vod.Optional(entry.status, "total_wanted"))
	left, leftOK := downloaderCount(vod.Optional(entry.status, "total_remaining"))
	pieces, piecesOK := downloaderCount(vod.Optional(entry.status, "num_pieces"))
	savePath, pathOK := downloaderText(vod.Optional(entry.status, "download_location"), 4096)
	if !stateOK || !progressOK || !finishedOK || !wantedOK || !leftOK || left > wanted || !piecesOK || !pathOK {
		return result, api.Fail(502, downloadDelugeInvalid)
	}
	result = completedTorrent{id: match.id, savePath: savePath, failed: state == "Error", learned: match.learned, reported: entry.hashes}
	result.state = "metadata"
	if wanted > 0 && pieces > 0 {
		result.progress = float64(wanted-left) / float64(wanted)
		if !slices.Contains([]string{"Checking", "Downloading", "Seeding", "Allocating", "Error", "Moving", "Queued", "Paused"}, state) {
			state = "Unknown"
		}
		result.state = strings.ToLower(state)
		result.complete = finished && left == 0 && progress == 100 && slices.Contains([]string{"Seeding", "Paused", "Queued"}, state)
	}
	for _, shape := range []struct{ field, hash string }{{"v1", entry.hashes.v1}, {"v2", entry.hashes.v2}} {
		if shape.hash != "" {
			result.proof = append(result.proof, downloadHashEvidence{shape.field, shape.hash, "deluge", true,
				jsjson.Some("Full hash from the Deluge core magnet URI (libtorrent make_magnet_uri).")})
		}
	}
	if identity.v2 != "" && entry.hashes.v2 == "" {
		result.proof = append(result.proof, downloadHashEvidence{"v2", identity.v2, "deluge", false,
			jsjson.Some("Deluge has not reported a v2 hash for this payload; the v2 hash comes from the artifact.")})
	}
	return result, nil
}

func (d *completedDownloader) delugeFiles(ctx context.Context, target downloadEndpoint, torrent completedTorrent) ([]completedPayloadFile, error) {
	if err := d.delugeDaemon(ctx, target, false); err != nil {
		return nil, err
	}
	row, err := d.delugeStatus(ctx, target, torrent.id, []string{"hash", "download_location", "files", "file_progress", "file_priorities"}, 3000000)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, api.Fail(409, "The downloader no longer reports this payload.")
	}
	hashes, err := d.delugeHashes(ctx, target, torrent.id)
	if err != nil {
		return nil, err
	}
	if hashes != torrent.reported {
		return nil, api.Fail(409, "The downloader no longer reports this payload by its full info hash.")
	}
	path, ok := downloaderText(vod.Optional(row, "download_location"), 4096)
	if !ok || preferredDownloadDir(path) != preferredDownloadDir(torrent.savePath) {
		return nil, api.Fail(409, "The torrent save path changed during review. Its files were not moved.")
	}
	files, filesOK := vod.Optional(row, "files").([]any)
	progress, progressOK := vod.Optional(row, "file_progress").([]any)
	priorities, prioritiesOK := vod.Optional(row, "file_priorities").([]any)
	if !filesOK || !progressOK || !prioritiesOK || len(files) != len(progress) || len(files) != len(priorities) || len(files) > 100000 {
		return nil, api.Fail(502, downloadDelugeInvalid)
	}
	result := make([]completedPayloadFile, 0, min(len(files), 5000))
	for i, file := range files {
		index, indexOK := downloaderCount(vod.Optional(file, "index"))
		name, nameOK := downloaderText(vod.Optional(file, "path"), 4096)
		size, sizeOK := downloaderCount(vod.Optional(file, "size"))
		p, pOK := downloaderRatio(progress[i], 1)
		priority, priorityOK := downloaderCount(priorities[i])
		if !indexOK || index != int64(i) || !nameOK || !sizeOK || !pOK || !priorityOK || priority > 7 {
			return nil, api.Fail(502, downloadDelugeInvalid)
		}
		if i < 5000 {
			result = append(result, completedPayloadFile{i, name, size, size > 0 && p == 1, priority > 0})
		}
	}
	if err := d.delugeDaemon(ctx, target, false); err != nil {
		return nil, err
	}
	return result, nil
}
