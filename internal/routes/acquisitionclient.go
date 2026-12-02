package routes

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/vod"
)

type locatedDownloadError struct {
	status string
	err    error
}

func (e *locatedDownloadError) Error() string { return e.err.Error() }
func (e *locatedDownloadError) Unwrap() error { return e.err }

type blockedDownloadMutation struct{ error }

func (e *blockedDownloadMutation) Unwrap() error { return e.error }

type notSubmittedDownload struct{ error }

func (e *notSubmittedDownload) Unwrap() error { return e.error }

type acquisitionLocation struct {
	torrent        completedTorrent
	status, reason string
}

func (d *completedDownloader) acquisitionLocate(ctx context.Context, target downloadEndpoint, identity downloadIdentity, jobID string) (acquisitionLocation, error) {
	torrent, err := d.locate(ctx, target, identity, jobID)
	if err == nil {
		return acquisitionLocation{torrent: torrent, status: "verified"}, nil
	}
	var location *locatedDownloadError
	if errors.As(err, &location) {
		return acquisitionLocation{status: location.status, reason: location.Error()}, nil
	}
	return acquisitionLocation{}, err
}

const (
	delugeBTMHOnly       = "Deluge adds magnet links by their BitTorrent v1 (btih) hash only; this release declares only a v2 identity. Nothing was submitted."
	delugeHybridMagnet   = "Deluge with libtorrent 2.0 loses track of a hybrid torrent added from a magnet link. Use the release .torrent file instead. Nothing was submitted."
	transmissionBTMHOnly = "Transmission needs a full BitTorrent v1 info hash (btih); this release declares only a v2 identity. Nothing was submitted."
)

var (
	qbLibtorrentMajor  = regexp.MustCompile(`^(\d+)\.`)
	downloadStateChars = regexp.MustCompile(`[^a-zA-Z0-9]`)
)

func (d *completedDownloader) preflightAcquisition(ctx context.Context, target downloadEndpoint, id downloadIdentity) error {
	switch target.kind {
	case "qbittorrent":
		if id.v1 != "" {
			return nil
		}
		response, err := d.qbRequest(ctx, target, http.MethodGet, "app/buildInfo", "", "", nil)
		if err != nil {
			return err
		}
		raw, err := downloadRead(response, 65536, "qBittorrent returned invalid build information.")
		if err != nil {
			return err
		}
		body, err := downloadParse(raw, "qBittorrent returned invalid build information.")
		if err != nil {
			return err
		}
		match := qbLibtorrentMajor.FindStringSubmatch(api.JSString(vod.Optional(body, "libtorrent")))
		if match != nil && api.Number(match[1]) >= 2 {
			return nil
		}
		return api.Fail(409, "This qBittorrent build uses libtorrent 1.x and cannot download BitTorrent v2-only torrents.")
	case "transmission":
		if id.v1 == "" {
			if id.complete {
				return api.Fail(409, "Transmission cannot download BitTorrent v2-only torrents. Nothing was submitted.")
			}
			return api.Fail(409, transmissionBTMHOnly)
		}
		return d.transmissionReady(ctx, target)
	case "deluge":
		if !id.complete {
			if id.v1 == "" {
				return api.Fail(409, delugeBTMHOnly)
			}
			if id.v2 != "" || id.claim2 != "" {
				return api.Fail(409, delugeHybridMagnet)
			}
		}
		return d.delugeDaemon(ctx, target, true)
	}
	return api.Fail(503, "Select a supported downloader (deluge, qbittorrent or transmission).")
}

func (d *completedDownloader) addAcquisition(ctx context.Context, target downloadEndpoint, artifact torrentArtifact, tag, savePath string, beforeMutation func() error) (state, conflict string, err error) {
	switch target.kind {
	case "qbittorrent":
		state, err = d.addQBAcquisition(ctx, target, artifact, tag, savePath, beforeMutation)
	case "transmission":
		return d.addTransmissionAcquisition(ctx, target, artifact, tag, savePath, beforeMutation)
	case "deluge":
		return d.addDelugeAcquisition(ctx, target, artifact, savePath, beforeMutation)
	}
	return state, "", err
}

func (d *completedDownloader) addQBAcquisition(ctx context.Context, target downloadEndpoint, artifact torrentArtifact, tag, path string, beforeMutation func() error) (string, error) {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	if artifact.magnet != "" {
		if err := form.WriteField("urls", artifact.magnet); err != nil {
			return "", err
		}
	} else {
		header := make(textproto.MIMEHeader)
		header.Set("Content-Disposition", `form-data; name="torrents"; filename="release.torrent"`)
		header.Set("Content-Type", "application/x-bittorrent")
		part, err := form.CreatePart(header)
		if err != nil {
			return "", err
		}
		if _, err := part.Write(artifact.body); err != nil {
			return "", err
		}
	}
	for _, field := range []struct{ name, value string }{{"savepath", path}, {"autoTMM", "false"}, {"skip_checking", "false"}, {"tags", tag}} {
		if err := form.WriteField(field.name, field.value); err != nil {
			return "", err
		}
	}
	if err := form.Close(); err != nil {
		return "", err
	}
	response, err := d.qbRequest(ctx, target, http.MethodPost, "torrents/add", body.String(), form.FormDataContentType(), beforeMutation)
	if err != nil {
		return "", err
	}
	data, err := downloadBounded(response, 65536)
	if err != nil {
		return "", err
	}
	raw := jsstring.Trim(jsstring.Decode(data))
	switch raw {
	case "Ok.":
		return "accepted", nil
	case "Fails.":
		return "rejected", nil
	}
	if value, err := jsjson.Parse(raw); err == nil {
		ids, _ := vod.Optional(value, "added_torrent_ids").([]any)
		expected := expectedAcquisitionDownloaderID(artifact.identity)
		for _, raw := range ids {
			id := strings.ToLower(api.JSString(raw))
			if expected != "" && id == expected || artifact.identity.v1 != "" && id == artifact.identity.v1 {
				return "accepted", nil
			}
		}
		if len(ids) == 0 && !vod.Truthy(api.Number(vod.Optional(value, "pending_count"))) && api.Number(vod.Optional(value, "failure_count")) > 0 {
			return "rejected", nil
		}
	}
	return "uncertain", nil
}

func expectedAcquisitionDownloaderID(identity downloadIdentity) string {
	if identity.v2 != "" {
		return downloadAddress(identity.v2)
	}
	return identity.v1
}

func (d *completedDownloader) addTransmissionAcquisition(ctx context.Context, target downloadEndpoint, artifact torrentArtifact, tag, path string, beforeMutation func() error) (string, string, error) {
	if artifact.magnet != "" {
		declared, err := parseAcquisitionMagnet(artifact.magnet)
		if err != nil || declared.v1 != artifact.identity.v1 || artifact.identity.v1 == "" {
			return "", "", api.Fail(409, transmissionBTMHOnly)
		}
	}
	if err := d.preflightAcquisition(ctx, target, artifact.identity); err != nil {
		return "", "", err
	}
	params := jsjson.NewObject()
	if artifact.magnet != "" {
		params.Set("filename", artifact.magnet)
	} else {
		params.Set("metainfo", base64.StdEncoding.EncodeToString(artifact.body))
	}
	params.Set("download_dir", path)
	params.Set("labels", []string{tag})
	reply, err := d.transmissionRPCWithCheck(ctx, target, "torrent_add", params, 65536, beforeMutation)
	if err != nil {
		return "", "", err
	}
	if reply == nil {
		return "rejected", "", nil
	}
	added, duplicate := vod.Optional(reply, "torrent_added"), vod.Optional(reply, "torrent_duplicate")
	reported, state := added, "accepted"
	if reported == nil {
		reported, state = duplicate, "duplicate"
	}
	hash := strings.ToLower(downloaderValue(reported, "hash_string"))
	if !downloadHex40.MatchString(hash) || vod.Truthy(added) && vod.Truthy(duplicate) {
		return "uncertain", "", nil
	}
	if hash != artifact.identity.v1 {
		return "", "Transmission reported a different info hash for this submission. Nothing was imported; review the downloader.", nil
	}
	return state, "", nil
}

func (d *completedDownloader) addDelugeAcquisition(ctx context.Context, target downloadEndpoint, artifact torrentArtifact, path string, beforeMutation func() error) (string, string, error) {
	if artifact.magnet != "" {
		declared, err := parseAcquisitionMagnet(artifact.magnet)
		switch {
		case err != nil || declared.v1 != artifact.identity.v1 || artifact.identity.v1 == "":
			return "", "", &notSubmittedDownload{api.Fail(409, delugeBTMHOnly)}
		case artifact.identity.v2 != "" || artifact.identity.claim2 != "":
			return "", "", &notSubmittedDownload{api.Fail(409, delugeHybridMagnet)}
		}
	}
	options := jsjson.NewObject()
	options.Set("download_location", path)
	method := "core.add_torrent_magnet"
	params := []any{artifact.magnet, options}
	if artifact.magnet == "" {
		method = "core.add_torrent_file"
		params = []any{"lantern.torrent", base64.StdEncoding.EncodeToString(artifact.body), options}
	}
	for range 2 {
		session, err := d.readCookie(ctx, downloadSession{}, func() (string, error) { return d.delugeLogin(ctx, target) })
		if err == nil {
			err = d.delugeDaemon(ctx, target, true)
		}
		if err != nil {
			return "", "", &notSubmittedDownload{err}
		}
		if err := beforeMutation(); err != nil {
			return "", "", &blockedDownloadMutation{err}
		}
		reply, _, err := d.delugeExchange(ctx, target, method, params, session.cookie, 65536)
		if err != nil {
			return "uncertain", "", nil
		}
		if reply.code != nil && *reply.code == 1 {
			d.dropSession(session)
			continue
		}
		if reply.code != nil && *reply.code == 2 {
			return "", "", &notSubmittedDownload{api.Fail(409, downloadDelugeDisconnected)}
		}
		if err := d.delugeDaemon(ctx, target, false); err != nil {
			return "uncertain", "", nil
		}
		if reply.code != nil {
			if *reply.code == 4 {
				return "rejected", "", nil
			}
			return "uncertain", "", nil
		}
		hash, _ := reply.result.(string)
		hash = strings.ToLower(hash)
		if !downloadHex40.MatchString(hash) {
			return "uncertain", "", nil
		}
		if hash != expectedAcquisitionDownloaderID(artifact.identity) {
			return "", "Deluge reported a different torrent ID for this submission. Nothing was imported; review the downloader.", nil
		}
		return "accepted", "", nil
	}
	return "", "", &notSubmittedDownload{api.Fail(502, downloadDelugeSignIn)}
}
