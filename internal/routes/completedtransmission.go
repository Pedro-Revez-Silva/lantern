package routes

import (
	"context"
	"encoding/base64"
	"net/http"
	"slices"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/vod"
)

const downloadTransmissionInvalid = "Transmission returned invalid metadata."
const downloadTransmissionUnsupported = "This Transmission server does not offer a supported RPC version. Lantern supports Transmission 4.1 or newer (RPC 6.x, JSON-RPC 2.0). Nothing was submitted."
const downloadTransmissionHeader = "X-Transmission-Session-Id"

func (d *completedDownloader) transmissionRPC(ctx context.Context, target downloadEndpoint, method string, params any, limit int64) (*jsjson.Object, error) {
	return d.transmissionRPCWithCheck(ctx, target, method, params, limit, nil)
}

func (d *completedDownloader) transmissionRPCWithCheck(ctx context.Context, target downloadEndpoint, method string, params any, limit int64, beforeMutation func() error) (*jsjson.Object, error) {
	id, err := downloaderRPCID()
	if err != nil {
		return nil, err
	}
	body, err := jsjson.Marshal(struct {
		Version string `json:"jsonrpc"`
		Method  string `json:"method"`
		Params  any    `json:"params"`
		ID      int64  `json:"id"`
	}{"2.0", method, params, id})
	if err != nil {
		return nil, err
	}
	for handshake := 0; ; handshake++ {
		d.mu.Lock()
		session := d.rpcSession
		d.mu.Unlock()
		headers := []string{"Content-Type", "application/json", "Accept", "application/json"}
		if session != "" {
			headers = append(headers, downloadTransmissionHeader, session)
		}
		if d.config.TransmissionUser != "" {
			credential := d.config.TransmissionUser + ":" + d.config.TransmissionPassword
			headers = append(headers, "Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(credential)))
		}
		if beforeMutation != nil {
			if err := beforeMutation(); err != nil {
				return nil, &blockedDownloadMutation{err}
			}
		}
		response, err := d.send(ctx, http.MethodPost, target.address, string(body),
			"Transmission could not be reached. Refresh before retrying a dispatch.", headers...)
		if err != nil {
			return nil, err
		}
		if response.StatusCode == 409 {
			next := response.Header.Get(downloadTransmissionHeader)
			response.Body.Close()
			if handshake >= 2 || !downloadRPCSession.MatchString(next) || next == session {
				return nil, api.Fail(502, "Transmission rejected the RPC session handshake.")
			}
			d.mu.Lock()
			d.rpcSession = next
			d.mu.Unlock()
			continue
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			return nil, transmissionHTTPError(response.StatusCode)
		}
		raw, err := downloadRead(response, limit, downloadTransmissionInvalid)
		if err != nil {
			return nil, err
		}
		parsed, err := downloadParse(raw, downloadTransmissionInvalid)
		if err != nil {
			return nil, err
		}
		if vod.Optional(parsed, "jsonrpc") != "2.0" {
			return nil, api.Fail(409, downloadTransmissionUnsupported)
		}
		if vod.Optional(parsed, "id") != float64(id) {
			return nil, api.Fail(502, downloadTransmissionInvalid)
		}
		if _, valid := downloaderInteger(vod.Optional(vod.Optional(parsed, "error"), "code")); valid {
			return nil, nil
		}
		result, ok := vod.Optional(parsed, "result").(*jsjson.Object)
		if !ok {
			return nil, api.Fail(502, downloadTransmissionInvalid)
		}
		return result, nil
	}
}

func transmissionHTTPError(status int) error {
	switch {
	case status == 401:
		return api.Fail(502, "Transmission sign-in failed. Check the RPC credentials.")
	case status == 403:
		return api.Fail(502, "Transmission refused this server. Check its RPC whitelist and brute-force protection.")
	case status == 421:
		return api.Fail(502, "Transmission does not accept this host name. Add it to its RPC host whitelist.")
	case status >= 300 && status < 400:
		return api.Fail(502, "Transmission redirected the RPC request. Configure the exact RPC URL; redirects are not followed.")
	default:
		return api.Fail(502, "Transmission could not complete this request.")
	}
}

func (d *completedDownloader) transmissionReady(ctx context.Context, target downloadEndpoint) error {
	d.mu.Lock()
	ready := time.Now().Before(d.versionExpiry)
	d.mu.Unlock()
	if ready {
		return nil
	}
	reply, err := d.transmissionRPC(ctx, target, "session_get", struct {
		Fields []string `json:"fields"`
	}{[]string{"rpc_version_semver", "version"}}, 65536)
	if err != nil {
		return err
	}
	if !downloadRPCVersion.MatchString(downloaderValue(reply, "rpc_version_semver")) {
		return api.Fail(409, downloadTransmissionUnsupported)
	}
	d.mu.Lock()
	d.versionExpiry = time.Now().Add(5 * time.Minute)
	d.mu.Unlock()
	return nil
}

func (d *completedDownloader) transmissionTorrents(ctx context.Context, target downloadEndpoint, id string, fields []string, limit int64) ([]any, error) {
	result, err := d.transmissionRPC(ctx, target, "torrent_get", struct {
		IDs    []string `json:"ids"`
		Fields []string `json:"fields"`
	}{[]string{id}, fields}, limit)
	if err != nil {
		return nil, err
	}
	if result == nil {
		return nil, api.Fail(502, "Transmission could not list this torrent.")
	}
	rows, ok := vod.Optional(result, "torrents").([]any)
	if !ok || len(rows) > 100 {
		return nil, api.Fail(502, downloadTransmissionInvalid)
	}
	return rows, nil
}

func (d *completedDownloader) transmissionLocate(ctx context.Context, target downloadEndpoint, identity downloadIdentity) (completedTorrent, error) {
	if identity.v1 == "" {
		return completedTorrent{}, downloadMatchError(torrentMatch{status: "conflict", reason: "Transmission cannot verify a payload without its full BitTorrent v1 info hash."})
	}
	if err := d.transmissionReady(ctx, target); err != nil {
		return completedTorrent{}, err
	}
	rows, err := d.transmissionTorrents(ctx, target, identity.v1,
		[]string{"hash_string", "status", "error", "percent_done", "left_until_done", "metadata_percent_complete", "download_dir"}, 65536)
	if err != nil {
		return completedTorrent{}, err
	}
	if len(rows) == 0 {
		return completedTorrent{}, downloadMatchError(torrentMatch{status: "absent"})
	}
	for _, row := range rows {
		hash := strings.ToLower(downloaderValue(row, "hash_string"))
		if !downloadHex40.MatchString(hash) {
			return completedTorrent{}, api.Fail(502, downloadTransmissionInvalid)
		}
		if hash != identity.v1 {
			return completedTorrent{}, downloadMatchError(torrentMatch{status: "conflict", reason: "Transmission returned a different torrent for this info hash."})
		}
	}
	if len(rows) != 1 {
		return completedTorrent{}, downloadMatchError(torrentMatch{status: "conflict", reason: "Several downloader entries match this payload. Review the downloader."})
	}
	row := rows[0]
	status, statusOK := downloaderCount(vod.Optional(row, "status"))
	clientError, errorOK := downloaderCount(vod.Optional(row, "error"))
	left, leftOK := downloaderCount(vod.Optional(row, "left_until_done"))
	percent, percentOK := downloaderRatio(vod.Optional(row, "percent_done"), 1)
	metadata, metadataOK := downloaderRatio(vod.Optional(row, "metadata_percent_complete"), 1)
	savePath, pathOK := downloaderText(vod.Optional(row, "download_dir"), 4096)
	if !statusOK || status > 6 || !errorOK || clientError > 3 || !leftOK || !percentOK || !metadataOK || !pathOK {
		return completedTorrent{}, api.Fail(502, downloadTransmissionInvalid)
	}
	proof := downloadHashEvidence{Field: "v1", Value: identity.v1, Source: "transmission", Verified: true}
	if identity.v2 != "" || identity.claim2 != "" {
		proof.Note = jsjson.Some("Transmission reports only the full v1 hash; the v2 hash comes from the artifact and is not re-checked by this downloader.")
	}
	complete := metadata == 1 && percent == 1 && left == 0 && clientError != 3 && slices.Contains([]int64{0, 5, 6}, status)
	state := "metadata"
	if metadata == 1 {
		state = [...]string{"stopped", "queuedVerify", "verifying", "queuedDownload", "downloading", "queuedSeed", "seeding"}[status]
	} else {
		percent = 0
	}
	return completedTorrent{id: identity.v1, savePath: savePath, complete: complete, failed: clientError == 3,
		proof: []downloadHashEvidence{proof}, state: state, progress: percent}, nil
}

func (d *completedDownloader) transmissionFiles(ctx context.Context, target downloadEndpoint, torrent completedTorrent) ([]completedPayloadFile, error) {
	rows, err := d.transmissionTorrents(ctx, target, torrent.id, []string{"hash_string", "download_dir", "files", "file_stats"}, 3000000)
	if err != nil {
		return nil, err
	}
	if len(rows) != 1 {
		return nil, api.Fail(409, "The downloader no longer reports this payload by its full info hash.")
	}
	hash := strings.ToLower(downloaderValue(rows[0], "hash_string"))
	if !downloadHex40.MatchString(hash) {
		return nil, api.Fail(502, downloadTransmissionInvalid)
	}
	if hash != torrent.id {
		return nil, api.Fail(409, "The downloader no longer reports this payload by its full info hash.")
	}
	path, ok := downloaderText(vod.Optional(rows[0], "download_dir"), 4096)
	if !ok || preferredDownloadDir(path) != preferredDownloadDir(torrent.savePath) {
		return nil, api.Fail(409, "The torrent save path changed during review. Its files were not moved.")
	}
	files, filesOK := vod.Optional(rows[0], "files").([]any)
	stats, statsOK := vod.Optional(rows[0], "file_stats").([]any)
	if !filesOK || !statsOK || len(files) != len(stats) || len(files) > 100000 {
		return nil, api.Fail(502, downloadTransmissionInvalid)
	}
	result := make([]completedPayloadFile, 0, min(5000, len(files)))
	for i, file := range files {
		name, nameOK := downloaderText(vod.Optional(file, "name"), 4096)
		length, lengthOK := downloaderCount(vod.Optional(file, "length"))
		complete, completeOK := downloaderCount(vod.Optional(file, "bytes_completed"))
		selected, selectedOK := vod.Optional(stats[i], "wanted").(bool)
		if !nameOK || !lengthOK || !completeOK || complete > length || !selectedOK {
			return nil, api.Fail(502, downloadTransmissionInvalid)
		}
		if i < 5000 {
			result = append(result, completedPayloadFile{i, name, length, complete == length, selected})
		}
	}
	return result, nil
}

func downloaderText(value any, limit int) (string, bool) {
	text, ok := value.(string)
	return text, ok && !strings.ContainsRune(text, 0) && jsstring.Length(text) <= limit
}

func downloaderRatio(value any, max float64) (float64, bool) {
	n, ok := value.(float64)
	return n, ok && n >= 0 && n <= max
}
