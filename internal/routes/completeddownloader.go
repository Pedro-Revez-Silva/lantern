package routes

import (
	"context"
	"crypto/rand"
	"errors"
	"math"
	"math/big"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/httpbody"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/nodeenv"
	"lantern/internal/vod"
)

type completedDownloader struct {
	config        nodeenv.CompletedDownloader
	client        *http.Client
	mu            sync.Mutex
	cookie        string
	expiry        time.Time
	rpcSession    string
	versionExpiry time.Time
	scans         map[string]time.Time
}

func newCompletedDownloader(config nodeenv.CompletedDownloader) *completedDownloader {
	return &completedDownloader{config: config, scans: make(map[string]time.Time), client: acquisitionHTTPClient()}
}

func acquisitionHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &http.Client{Transport: transport, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
}

type downloadEndpoint struct {
	kind, address, digest string
}

func (d *completedDownloader) endpoint() (downloadEndpoint, error) {
	return d.configuredEndpoint(true)
}

func (d *completedDownloader) configuredEndpoint(checkTransmissionCredentials bool) (downloadEndpoint, error) {
	kind := strings.ToLower(jsstring.Trim(d.config.Kind))
	if kind == "" {
		kind = "qbittorrent"
	}
	var address, problem, suffix string
	switch kind {
	case "qbittorrent":
		address, problem = d.config.QBURL, "Check the acquisition service URL configuration."
	case "transmission":
		address, suffix = d.config.TransmissionURL, "rpc"
		problem = "Check the Transmission RPC URL configuration: an http(s) URL ending in /rpc, without credentials."
	case "deluge":
		address, suffix = d.config.DelugeURL, "json"
		problem = "Check the Deluge Web UI URL configuration: an https URL ending in /json (plain http only for a loopback or private service address), without credentials."
	default:
		return downloadEndpoint{}, api.Fail(503, "Select a supported downloader (deluge, qbittorrent or transmission).")
	}
	u, err := url.Parse(jsstring.Trim(address))
	if err != nil || u == nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return downloadEndpoint{}, api.Fail(503, problem)
	}
	if u.ForceQuery || strings.Contains(address, "#") || strings.Contains(address, "\\") ||
		u.RawPath != "" || strings.Contains(u.EscapedPath(), "%") || strings.HasSuffix(u.Hostname(), ".") {
		return downloadEndpoint{}, api.ErrUnproven
	}
	port := u.Port()
	host := strings.ToLower(u.Hostname())
	if !downloadHost.MatchString(host) && !strings.Contains(host, ":") {
		return downloadEndpoint{}, api.ErrUnproven
	}
	if ip, err := netip.ParseAddr(host); err == nil {
		host = ip.String()
		if ip.Is6() {
			host = "[" + host + "]"
		}
	}
	if port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return downloadEndpoint{}, api.Fail(503, problem)
		}
		if !(u.Scheme == "http" && number == 80 || u.Scheme == "https" && number == 443) {
			host += ":" + strconv.FormatUint(number, 10)
		}
	}
	u.Host = host
	if kind == "deluge" && u.Scheme == "http" && !downloadPrivateHost(u.Hostname()) {
		return downloadEndpoint{}, api.Fail(503, problem)
	}
	for _, segment := range strings.Split(u.Path, "/") {
		if segment == "." || segment == ".." {
			return downloadEndpoint{}, api.ErrUnproven
		}
	}
	if suffix == "" {
		if !strings.HasSuffix(u.Path, "/") {
			u.Path += "/"
		}
	} else {
		u.Path = strings.TrimRight(u.Path, "/")
		if !strings.HasSuffix(u.Path, "/"+suffix) {
			return downloadEndpoint{}, api.Fail(503, problem)
		}
	}
	href := u.String()
	identity := href
	switch kind {
	case "transmission":
		user, password := d.config.TransmissionUser, d.config.TransmissionPassword
		if checkTransmissionCredentials && ((user == "") != (password == "") || strings.Contains(user, ":") || strings.IndexFunc(user+password, downloadControl) >= 0) {
			return downloadEndpoint{}, api.Fail(503, "Check the Transmission RPC credentials configuration.")
		}
	case "deluge":
		hostID := strings.ToLower(jsstring.Trim(d.config.DelugeHost))
		if !bindingPreviewID.MatchString(hostID) {
			return downloadEndpoint{}, api.Fail(503, "Check the Deluge daemon host ID configuration: the 32-character Connection Manager host ID.")
		}
		password := d.config.DelugePassword
		if password == "" || jsstring.Length(password) > 1024 || strings.ContainsRune(password, 0) {
			return downloadEndpoint{}, api.Fail(503, "Check the Deluge Web UI password configuration.")
		}
		identity += "\n" + hostID
	}
	return downloadEndpoint{kind, href, digestText("lantern-downloader\n" + kind + "\n" + identity)[:32]}, nil
}

var downloadHost = regexp.MustCompile(`^[a-z0-9-]+(?:\.[a-z0-9-]+)*$`)
var downloadHex40 = regexp.MustCompile(`^[a-f0-9]{40}$`)
var downloadHex64 = regexp.MustCompile(`^[a-f0-9]{64}$`)
var downloadCookie = regexp.MustCompile(`^SID=([^;\s,]+)(?:;|$)`)
var downloadRPCSession = regexp.MustCompile(`^[A-Za-z0-9+/=_.-]{1,128}$`)
var downloadRPCVersion = regexp.MustCompile(`^6\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{0,64})?$`)

func downloadControl(r rune) bool { return r <= 31 || r == 127 }

func downloadPrivateHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Is4() {
			a := ip.As4()
			return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || (a[0] == 100 && a[1] >= 64 && a[1] <= 127)
		}
		return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
	}
	if !strings.Contains(host, ".") {
		return true
	}
	for _, suffix := range []string{".localhost", ".internal", ".lan", ".local", ".home.arpa"} {
		if strings.HasSuffix(host, suffix) {
			return true
		}
	}
	return false
}

type downloadIdentity struct {
	v1, v2, claim1, claim2 string
	complete               bool
}

func (i downloadIdentity) ids() []string {
	out := []string{}
	for _, id := range []string{downloadAddress(i.v2), i.v1, downloadAddress(i.claim2), i.claim1} {
		if id != "" && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

func downloadAddress(hash string) string {
	return hash[:min(len(hash), 40)]
}

type downloadHashEvidence struct {
	Field    string                  `json:"field"`
	Value    string                  `json:"value"`
	Source   string                  `json:"source"`
	Verified bool                    `json:"verified"`
	Note     jsjson.Optional[string] `json:"note"`
}

type completedTorrent struct {
	id, savePath     string
	complete, failed bool
	learned          downloadIdentity
	proof            []downloadHashEvidence
	reported         downloadIdentity
	state            string
	progress         float64
}

type completedPayloadFile struct {
	Index              int
	Name               string
	Size               int64
	Complete, Selected bool
}

type torrentMatch struct {
	status, reason, id string
	row                *jsjson.Object
	learned            downloadIdentity
}

func downloaderValue(value any, key string) string {
	text, _ := vod.Optional(value, key).(string)
	return text
}

func compareTorrent(identity downloadIdentity, torrent *jsjson.Object) torrentMatch {
	id := strings.ToLower(downloaderValue(torrent, "hash"))
	v1 := strings.ToLower(downloaderValue(torrent, "infohash_v1"))
	v2 := strings.ToLower(downloaderValue(torrent, "infohash_v2"))
	if !downloadHex40.MatchString(id) || v1 != "" && !downloadHex40.MatchString(v1) || v2 != "" && !downloadHex64.MatchString(v2) {
		return torrentMatch{status: "absent"}
	}
	if !slices.Contains(identity.ids(), id) && !(v1 != "" && (v1 == identity.v1 || v1 == identity.claim1)) &&
		!(v2 != "" && (v2 == identity.v2 || v2 == identity.claim2)) {
		return torrentMatch{status: "absent"}
	}
	match := torrentMatch{status: "truncated", id: id, row: torrent}
	if v1 == "" && v2 == "" {
		if identity.v1 != "" && identity.v1 == id {
			match.status = "verified"
		}
		return match
	}
	switch {
	case identity.v1 != "" && v1 != "" && identity.v1 != v1:
		match.reason = "The downloader reports a different full v1 info hash."
	case identity.v2 != "" && v2 != "" && identity.v2 != v2:
		match.reason = "The downloader reports a different full v2 info hash for this identifier."
	case identity.claim1 != "" && v1 != "" && identity.claim1 != v1:
		match.reason = "The downloader v1 hash contradicts the release metadata."
	case identity.claim2 != "" && v2 != "" && identity.claim2 != v2:
		match.reason = "The downloader v2 hash contradicts the release metadata."
	case identity.complete && identity.v2 == "" && v2 != "":
		match.reason = "The downloader reports a v2 hash for a torrent proven to be v1-only."
	case identity.complete && identity.v1 == "" && v1 != "":
		match.reason = "The downloader reports a v1 hash for a torrent proven to be v2-only."
	case identity.v1 != "" && identity.v1 == v1 || identity.v2 != "" && identity.v2 == v2:
		match.status = "verified"
		if identity.v1 == "" {
			match.learned.v1 = v1
		}
		if identity.v2 == "" {
			match.learned.v2 = v2
		}
	}
	if match.reason != "" {
		match.status = "conflict"
	}
	return match
}

func classifyTorrents(identity downloadIdentity, torrents []any) torrentMatch {
	best := torrentMatch{status: "absent"}
	multiple := false
	for _, data := range torrents {
		row, ok := data.(*jsjson.Object)
		if !ok {
			continue
		}
		match := compareTorrent(identity, row)
		switch {
		case match.status == "conflict":
			return match
		case match.status == "verified":
			if best.status == "verified" && best.id != match.id {
				multiple = true
			}
			if best.status != "verified" {
				best = match
			}
		case match.status == "truncated" && best.status == "absent":
			best = match
		}
	}
	if multiple {
		return torrentMatch{status: "conflict", reason: "Several downloader entries match this payload. Review the downloader."}
	}
	return best
}

func downloadMatchError(match torrentMatch) error {
	switch match.status {
	case "verified":
		return nil
	case "conflict":
		return &locatedDownloadError{status: match.status, err: api.Fail(409, match.reason)}
	case "truncated":
		return &locatedDownloadError{status: match.status, err: api.Fail(409, "The downloader has not confirmed the full v2 identity of this payload.")}
	default:
		return &locatedDownloadError{status: match.status, err: api.Fail(409, "The downloader has not confirmed this payload.")}
	}
}

func (d *completedDownloader) send(ctx context.Context, method, address, body, unreachable string, headers ...string) (*http.Response, error) {
	response, err := sendAcquisitionHTTP(ctx, d.client, method, address, body, headers...)
	if err != nil {
		var network *url.Error
		if errors.As(err, &network) {
			return nil, api.Fail(502, unreachable)
		}
	}
	return response, err
}

func sendAcquisitionHTTP(ctx context.Context, client *http.Client, method, address, body string, headers ...string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, address, strings.NewReader(body))
	if err != nil {
		return nil, api.ErrUnproven
	}
	req.Header.Set("Accept-Encoding", httpbody.AcceptEncoding)
	for i := 0; i < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	return client.Do(req)
}

func downloadBounded(response *http.Response, limit int64) ([]byte, error) {
	defer response.Body.Close()
	if response.ContentLength > limit {
		return nil, api.Fail(502, "The acquisition service response is too large.")
	}
	data, err := httpbody.Read(response, limit)
	if errors.Is(err, httpbody.ErrOversize) {
		return nil, api.Fail(502, "The acquisition service response is too large.")
	}
	return data, err
}

func downloadRead(response *http.Response, limit int64, invalid string) ([]byte, error) {
	data, err := downloadBounded(response, limit)
	var failure *api.Error
	if err != nil && !errors.As(err, &failure) {
		return nil, api.Fail(502, invalid)
	}
	return data, err
}

func downloadParse(raw []byte, invalid string) (any, error) {
	value, err := jsjson.Parse(jsstring.Decode(raw))
	if err != nil {
		return nil, api.Fail(502, invalid)
	}
	return value, nil
}

func (d *completedDownloader) readCookie(ctx context.Context, retried string, login func() (string, error)) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if d.cookie != "" && d.cookie != retried && time.Now().Before(d.expiry) {
		return d.cookie, nil
	}
	cookie, err := login()
	if err != nil {
		d.cookie = ""
		return "", err
	}
	d.cookie, d.expiry = cookie, time.Now().Add(10*time.Minute)
	return cookie, nil
}

const downloadQBUnreachable = "The acquisition service could not be reached. Refresh before retrying a dispatch."

func (d *completedDownloader) qbRequest(ctx context.Context, target downloadEndpoint, method, path, body, contentType string, beforeMutation func() error) (*http.Response, error) {
	login := func() (string, error) {
		body := "username=" + url.QueryEscape(d.config.QBUser) + "&password=" + url.QueryEscape(d.config.QBPassword)
		response, err := d.send(ctx, http.MethodPost, target.address+"api/v2/auth/login", body, downloadQBUnreachable,
			"Content-Type", "application/x-www-form-urlencoded", "Referer", target.address)
		if err != nil {
			return "", err
		}
		var token string
		for _, header := range response.Header.Values("Set-Cookie") {
			if match := downloadCookie.FindStringSubmatch(header); match != nil {
				token = match[1]
			}
		}
		reply, err := downloadRead(response, 4096, "qBittorrent sign-in failed. Check the server credentials.")
		if err != nil {
			return "", err
		}
		if response.StatusCode < 200 || response.StatusCode >= 300 || jsstring.Trim(string(reply)) != "Ok." || token == "" {
			return "", api.Fail(502, "qBittorrent sign-in failed. Check the server credentials.")
		}
		return "SID=" + token, nil
	}
	cookie := ""
	for attempt := 0; attempt < 2; attempt++ {
		var err error
		cookie, err = d.readCookie(ctx, cookie, login)
		if err != nil {
			return nil, err
		}
		if beforeMutation != nil {
			if err := beforeMutation(); err != nil {
				return nil, &blockedDownloadMutation{err}
			}
		}
		headers := []string{"Cookie", cookie, "Referer", target.address}
		if contentType != "" {
			headers = append(headers, "Content-Type", contentType)
		}
		response, err := d.send(ctx, method, target.address+"api/v2/"+path, body, downloadQBUnreachable, headers...)
		if err != nil {
			return nil, err
		}
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			response.Body.Close()
			if response.StatusCode == 403 && attempt == 0 {
				continue
			}
			return nil, api.Fail(502, "qBittorrent could not complete this request.")
		}
		return response, nil
	}
	return nil, api.Fail(502, "qBittorrent could not complete this request.")
}

func (d *completedDownloader) qbJSON(ctx context.Context, target downloadEndpoint, path string) ([]any, error) {
	response, err := d.qbRequest(ctx, target, http.MethodGet, path, "", "", nil)
	if err != nil {
		return nil, err
	}
	const invalid = "qBittorrent returned invalid metadata."
	raw, err := downloadRead(response, 3000000, invalid)
	if err != nil {
		return nil, err
	}
	data, err := downloadParse(raw, invalid)
	if err != nil {
		return nil, err
	}
	rows, ok := data.([]any)
	if !ok {
		return nil, api.Fail(502, invalid)
	}
	return rows, nil
}

func (d *completedDownloader) scanQB(jobID string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	now := time.Now()
	if d.scans[jobID].After(now) {
		return false
	}
	if len(d.scans) > 1000 {
		for key, at := range d.scans {
			if at.Before(now) {
				delete(d.scans, key)
			}
		}
	}
	d.scans[jobID] = now.Add(5 * time.Minute)
	return true
}

func (d *completedDownloader) qbLocate(ctx context.Context, target downloadEndpoint, identity downloadIdentity, jobID string) (completedTorrent, error) {
	path := "torrents/info?hashes=" + url.QueryEscape(strings.Join(identity.ids(), "|"))
	rows, err := d.qbJSON(ctx, target, path)
	if err != nil {
		return completedTorrent{}, err
	}
	match := classifyTorrents(identity, rows)
	if (match.status == "absent" || match.status == "truncated") && identity.v2 == "" && !identity.complete && (jobID == "" || d.scanQB(jobID)) {
		var full []any
		for i := 0; i < 25; i++ {
			rows, err = d.qbJSON(ctx, target, "torrents/info?sort=added_on&limit=200&offset="+strconv.Itoa(i*200))
			if err != nil {
				return completedTorrent{}, err
			}
			for _, row := range rows {
				if o, ok := row.(*jsjson.Object); ok {
					_, v1 := o.Get("infohash_v1")
					_, v2 := o.Get("infohash_v2")
					if v1 || v2 {
						full = append(full, o)
					}
				}
			}
			if len(rows) < 200 {
				break
			}
		}
		if scanned := classifyTorrents(identity, full); scanned.status != "absent" {
			match = scanned
		}
	}
	if err := downloadMatchError(match); err != nil {
		return completedTorrent{}, err
	}
	state := downloaderValue(match.row, "state")
	seeding := slices.Contains([]string{"uploading", "stalledUP", "queuedUP", "stoppedUP", "pausedUP", "forcedUP"}, state)
	left, exists := match.row.Get("amount_left")
	complete := api.Number(vod.Optional(match.row, "progress")) >= 1 && exists && api.Number(left) == 0 && seeding
	progress := api.Number(vod.Optional(match.row, "progress"))
	if math.IsNaN(progress) {
		progress = 0
	}
	rawState, exists := match.row.Get("state")
	if !exists {
		rawState = "undefined"
	}
	return completedTorrent{id: match.id, savePath: releaseString(vod.Optional(match.row, "save_path"), ""), complete: complete,
		failed: state == "error" || state == "missingFiles", learned: match.learned,
		progress: max(0, min(1, progress)), state: acquisitionSubstring(downloadStateChars.ReplaceAllString(api.JSString(rawState), ""), 40)}, nil
}

func downloaderInteger(value any) (int64, bool) {
	n, ok := value.(float64)
	return int64(n), ok && math.Abs(n) <= 1<<53-1 && n == math.Trunc(n)
}

func downloaderCount(value any) (int64, bool) {
	n, ok := downloaderInteger(value)
	return n, ok && n >= 0
}

func (d *completedDownloader) qbFiles(ctx context.Context, target downloadEndpoint, torrent completedTorrent) ([]completedPayloadFile, error) {
	rows, err := d.qbJSON(ctx, target, "torrents/files?hash="+url.QueryEscape(torrent.id))
	if err != nil {
		return nil, err
	}
	out := make([]completedPayloadFile, 0, min(len(rows), 5000))
	for _, row := range rows {
		name, named := vod.Optional(row, "name").(string)
		index, ok := downloaderInteger(vod.Optional(row, "index"))
		if !ok || !named {
			continue
		}
		size := api.Number(vod.Optional(row, "size"))
		if !vod.Truthy(size) {
			size = 0
		}
		if math.Abs(size) > 1<<53-1 || size != math.Trunc(size) {
			return nil, api.ErrUnproven
		}
		out = append(out, completedPayloadFile{int(index), name, int64(size),
			api.Number(vod.Optional(row, "progress")) >= 1, api.Number(vod.Optional(row, "priority")) > 0})
		if len(out) == 5000 {
			break
		}
	}
	return out, nil
}

func downloaderRPCID() (int64, error) {
	value, err := rand.Int(rand.Reader, big.NewInt(1<<31-2))
	if err != nil {
		return 0, err
	}
	return value.Int64() + 1, nil
}

func preferredDownloadDir(path string) string {
	return strings.TrimSuffix(strings.ReplaceAll(path, "\\", "/"), "/")
}
