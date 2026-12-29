package routes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	downloadUnavailable = "This downloaded file is not available for review. Open the download again."
	downloadIncomplete  = "The downloader must report verified completion before import. Refresh the download status and try again."
	downloadPolicy      = "The acquisition policy changed. Review this download against the new policy before importing."
	downloadRootGone    = "The local download folder or its mapping is unavailable. Nothing was imported."
	downloadFileGone    = "This file is not a complete, readable video of this download. Nothing was imported."
	downloadImported    = "This downloaded file is already imported or catalogued. Each file is reviewed and imported once."
	downloadChanged     = "This download, its files or this file changed since you opened it (identity, completion, files, mapping or the bytes on disk). Review it again."
	downloadScope       = "Each episode must be a native episode of this download’s title and season scope."
	downloadHistory     = "At least one chosen episode already has viewing history, progress or imported history on this server. Reviewed ranges are imported only for episodes no profile has watched; nothing was changed."
	downloadPlaying     = "One of these episodes or this file is being played now. Try again after playback ends."
	downloadAudio       = "This file needs at least one audio stream, and the acquisition policy must be classified. Nothing was imported."
)

type downloadJobPolicy struct {
	Mode             any      `json:"mode"`
	Audio            string   `json:"audio"`
	OriginalLanguage string   `json:"originalLanguage"`
	MinHeight        any      `json:"minHeight"`
	MaxHeight        any      `json:"maxHeight"`
	Reasons          []string `json:"reasons"`
	Note             any      `json:"note"`
	Matching         string   `json:"matchingSignature,omitempty"`
}

func ageLimitedActiveRequest(s *api.Scope, titleID any) (bool, error) {
	for _, table := range []string{"interests", "request_decisions"} {
		exists, err := tableExists(s, table)
		if err != nil || !exists {
			return false, err
		}
	}
	row, err := firstRow(s, `SELECT 1 FROM interests i JOIN profiles p ON p.id=i.profile_id
		JOIN accounts a ON a.id=p.account_id
		LEFT JOIN request_decisions d ON d.interest_id=i.id
		WHERE i.title_id=? AND i.withdrawn=0 AND COALESCE(d.state,'approved')<>'declined'
		AND (p.age_limit IS NOT NULL OR a.age_limit IS NOT NULL) LIMIT 1`, titleID)
	return row != nil, err
}

func acquisitionUnratedSeriesFamily(title media.Row) (bool, error) {
	if scanText(title, "kind") != "series" || !title["age_rating"].IsNull() {
		return false, nil
	}
	raw, err := jsjson.Parse(scanText(title, "genres"))
	if err != nil {
		return false, api.ErrUnproven
	}
	genres, ok := raw.([]any)
	if !ok {
		return false, api.ErrUnproven
	}
	for _, genre := range genres {
		name, ok := genre.(string)
		if !ok {
			return false, api.ErrUnproven
		}
		if strings.EqualFold(name, "family") || strings.EqualFold(name, "animation") {
			return true, nil
		}
	}
	return false, nil
}

func downloadPolicyFor(s *api.Scope, title media.Row) (downloadJobPolicy, string, error) {
	id := title["id"].JS()
	row, err := firstRow(s, "SELECT * FROM acquisition_policies WHERE title_id=?", id)
	if err != nil {
		return downloadJobPolicy{}, "", err
	}
	metadata, err := firstRow(s, "SELECT details FROM title_metadata WHERE title_id=?", id)
	if err != nil {
		return downloadJobPolicy{}, "", err
	}
	language := scanText(row, "original_language")
	if metadata != nil {
		details, err := jsjson.Parse(scanText(metadata, "details"))
		if err != nil {
			return downloadJobPolicy{}, "", api.ErrUnproven
		}
		if language == "" {
			language, _ = vod.Optional(details, "originalLanguage").(string)
		}
	}
	policy := downloadJobPolicy{"auto", "original", language, 0, nil, []string{}, "", ""}
	if scanText(title, "kind") == "series" {
		sources, err := consolidationRows(s, "SELECT id,revision FROM series_sources WHERE title_id=? ORDER BY id", id)
		if err != nil {
			return downloadJobPolicy{}, "", err
		}
		matching, err := jsjson.Marshal(consolidationObjects(sources))
		if err != nil {
			return downloadJobPolicy{}, "", err
		}
		policy.Matching = digestText(string(matching))
	}
	for _, value := range []struct {
		column string
		field  *any
	}{
		{"audio_mode", &policy.Mode}, {"min_height", &policy.MinHeight}, {"note", &policy.Note},
	} {
		if !row[value.column].IsNull() {
			*value.field = row[value.column].JS()
		}
	}
	policy.MaxHeight = row["max_height"].JS()
	family, known, err := acquisitionFamily(title, metadata, s.PTPTTitleExceptions())
	if err != nil {
		return downloadJobPolicy{}, "", err
	}
	switch {
	case family:
		policy.Audio = "pt-PT"
		reason := "Films below age 12 require Portugal Portuguese audio."
		if known {
			reason = "A configured PT-PT title exception applies."
		} else if title["age_rating"].IsNull() {
			reason = "Missing certification: family/animation metadata uses the PT-PT fallback."
		}
		policy.Reasons = append(policy.Reasons, reason)
	case title["age_rating"].IsNull():
		restricted, err := ageLimitedActiveRequest(s, id)
		if err != nil {
			return downloadJobPolicy{}, "", err
		}
		seriesFamily, err := acquisitionUnratedSeriesFamily(title)
		if err != nil {
			return downloadJobPolicy{}, "", err
		}
		if restricted || seriesFamily {
			policy.Audio = "blocked"
			policy.Reasons = append(policy.Reasons, "Classify this title before acquisition; an unknown rating is not an older-audience classification.")
		} else {
			policy.Audio = "original"
			policy.Reasons = append(policy.Reasons, "Unrated non-family title defaults to original audio.")
		}
	}
	if policy.Mode == "pt-PT" {
		policy.Audio = "pt-PT"
		policy.Reasons = append(policy.Reasons, "An explicit PT-PT policy is recorded for this title.")
	}
	if policy.Audio == "original" && language == "" {
		policy.Audio = "blocked"
		policy.Reasons = append(policy.Reasons, "Record the original audio language before selecting a release.")
	}
	switch policy.Audio {
	case "pt-PT":
		policy.Reasons = append(policy.Reasons, "Only the configured PT-PT Prowlarr indexer, with explicit PT-PT release evidence.")
	case "original":
		policy.Reasons = append(policy.Reasons, "Original audio required: "+strings.ToUpper(language)+".")
	}
	signed := acquisitionPolicyObject(policy, "")
	if policy.Audio == "pt-PT" {
		signed.Set("ptPtIndexer", ptPTIndexerBinding(s.PTPTIndexer()))
	}
	raw, err := jsjson.Marshal(signed)
	return policy, digestText(string(raw)), err
}

type downloadJobState struct {
	job, title media.Row
	policy     downloadJobPolicy
	signature  string
}

func inspectDownloadJob(s *api.Scope, id string) (downloadJobState, error) {
	var state downloadJobState
	if err := combinedAdmin(s); err != nil {
		return state, err
	}
	job, err := firstRow(s, "SELECT * FROM download_jobs WHERE id=?", id)
	if err != nil {
		return state, err
	}
	if job == nil {
		return state, api.Fail(404, downloadUnavailable)
	}
	title, err := visibleCombinedTitle(s, job["title_id"].JS())
	if err != nil {
		return state, err
	}
	if title == nil {
		return state, api.Fail(404, "This title is not available for this profile.")
	}
	if !jsEqual(title["kind"], "series") {
		return state, api.Fail(409, "Reviewed episode ranges can only be imported from a series download.")
	}
	for _, test := range []struct{ table, condition string }{
		{"acquisition_upgrade_destinations", ""}, {"acquisition_upgrade_attempts", " AND state='refused' AND message IS NOT NULL"},
	} {
		have, err := tableExists(s, test.table)
		if err != nil {
			return state, err
		}
		if have {
			upgrade, err := firstRow(s, "SELECT 1 FROM "+test.table+" WHERE job_id=?"+test.condition+" LIMIT 1", id)
			if err != nil {
				return state, err
			}
			if upgrade != nil {
				return state, api.Fail(409, "A reviewed upgrade download is promoted by its own review, not by episode ranges.")
			}
		}
	}
	if !jsEqual(job["state"], "validating") {
		return state, api.Fail(409, downloadIncomplete)
	}
	policy, signature, err := downloadPolicyFor(s, title)
	if err != nil {
		return state, err
	}
	stored, err := jsjson.Parse(scanText(job, "policy"))
	if err != nil {
		return state, api.ErrUnproven
	}
	if vod.Optional(stored, "signature") != signature {
		return state, api.Fail(409, downloadPolicy)
	}
	if policy.Audio == "blocked" {
		return state, api.Fail(409, downloadAudio)
	}
	return downloadJobState{job, title, policy, signature}, nil
}

func readDownloadIdentity(s *api.Scope, job media.Row) (downloadIdentity, media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM acquisition_torrent_identities WHERE job_id=?", job["id"].JS())
	if err != nil {
		return downloadIdentity{}, nil, err
	}
	if row == nil {
		key := strings.ToLower(scanText(job, "info_hash"))
		var id downloadIdentity
		if downloadHex40.MatchString(key) {
			id.v1 = key
		} else if downloadHex64.MatchString(key) {
			id.v2 = key
		}
		return id, nil, nil
	}
	claims, err := jsjson.Parse(scanText(row, "claims"))
	if err != nil {
		return downloadIdentity{}, nil, api.ErrUnproven
	}
	object, ok := claims.(*jsjson.Object)
	if !ok {
		return downloadIdentity{}, nil, api.ErrUnproven
	}
	for _, key := range object.Keys() {
		if key != "v1" && key != "v2" {
			return downloadIdentity{}, nil, api.ErrUnproven
		}
	}
	return downloadIdentity{
		v1: scanText(row, "v1"), v2: scanText(row, "v2"), complete: row["complete"].Truthy(),
		claim1: downloaderValue(claims, "v1"), claim2: downloaderValue(claims, "v2"),
	}, row, nil
}

func downloadBinding(s *api.Scope, id string, target downloadEndpoint) (media.Row, error) {
	row, err := firstRow(s, "SELECT backend,endpoint FROM acquisition_downloader_bindings WHERE job_id=?", id)
	if err != nil {
		return nil, err
	}
	backend := "qbittorrent"
	if row != nil {
		backend = scanText(row, "backend")
	}
	if target.kind != backend || !row["endpoint"].IsNull() && !jsEqual(row["endpoint"], target.digest) {
		label := map[string]string{"qbittorrent": "qBittorrent", "transmission": "Transmission", "deluge": "Deluge"}[backend]
		return nil, api.Fail(409, "This download is bound to a different downloader configuration ("+label+"). It is not reconciled, imported or resubmitted on the current downloader; restore that configuration to continue.")
	}
	return row, nil
}

func downloadNullable(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func recordDownloadProof(r *api.Request, jobID string, target downloadEndpoint, expected downloadIdentity, located completedTorrent) (downloadIdentity, error) {
	next := expected
	err := r.Write(func(w *api.Writing) error {
		current, err := inspectDownloadJob(&w.Scope, jobID)
		if err != nil {
			return err
		}
		binding, err := downloadBinding(&w.Scope, jobID, target)
		if err != nil {
			return err
		}
		identity, row, err := readDownloadIdentity(&w.Scope, current.job)
		if err != nil {
			return err
		}
		if identity != expected {
			return api.Fail(409, downloadChanged)
		}
		if binding == nil && target.kind == "qbittorrent" {
			if _, err := w.Exec(`INSERT OR IGNORE INTO acquisition_downloader_bindings
				(job_id,backend,endpoint,origin) VALUES (?,?,?,'legacy')`, jobID, target.kind, target.digest); err != nil {
				return err
			}
		}
		evidence, err := learnDownloadHashes(w, current, &next, located)
		if err != nil {
			return err
		}
		if !row["confirmed"].Truthy() {
			evidence = append(evidence, located.proof...)
		}
		if row == nil {
			for _, hash := range []struct{ field, value string }{{"v1", identity.v1}, {"v2", identity.v2}} {
				if hash.value != "" {
					legacy := downloadHashEvidence{hash.field, hash.value, "legacy", false, jsjson.Some("Recorded before exact v2 identity tracking.")}
					evidence = append([]downloadHashEvidence{legacy}, evidence...)
				}
			}
		}
		if len(evidence) == 0 && row["confirmed"].Truthy() && jsEqual(row["downloader_id"], located.id) {
			return nil
		}
		if err := writeDownloadIdentity(w, current.job, row, next, located.id, evidence); err != nil {
			if strings.Contains(err.Error(), "UNIQUE constraint") {
				next = identity
				return nil
			}
			return err
		}
		return nil
	})
	return next, err
}

func learnDownloadHashes(w *api.Writing, current downloadJobState, next *downloadIdentity, located completedTorrent) ([]downloadHashEvidence, error) {
	var evidence []downloadHashEvidence
	titleID, jobID := current.job["title_id"].JS(), current.job["id"].JS()
	for _, hash := range []struct{ field, value string }{{"v1", located.learned.v1}, {"v2", located.learned.v2}} {
		if hash.value == "" {
			continue
		}
		v1, v2 := next.v1, next.v2
		if hash.field == "v1" {
			v1 = hash.value
		} else {
			v2 = hash.value
		}
		collision, err := firstRow(w, `SELECT 1 FROM download_jobs j LEFT JOIN acquisition_torrent_identities i ON i.job_id=j.id
			WHERE j.title_id=? AND j.id<>? AND (j.info_hash IN (?,?) OR i.v1=? OR i.v2=?) LIMIT 1`,
			titleID, jobID, v1, v2, v1, v2)
		if err != nil {
			return nil, err
		}
		if collision != nil {
			continue
		}
		if hash.field == "v1" {
			next.v1, next.claim1 = hash.value, ""
		} else {
			next.v2, next.claim2 = hash.value, ""
		}
		evidence = append(evidence, downloadHashEvidence{Field: hash.field, Value: hash.value, Source: currentDownloaderEvidence(located), Verified: true})
	}
	return evidence, nil
}

func currentDownloaderEvidence(located completedTorrent) string {
	if len(located.proof) > 0 {
		return located.proof[0].Source
	}
	return "qbittorrent"
}

func writeDownloadIdentity(w *api.Writing, job, row media.Row, identity downloadIdentity, located string, evidence []downloadHashEvidence) error {
	provenance := []any{}
	if row != nil {
		prior, err := jsjson.Parse(scanText(row, "provenance"))
		if err != nil {
			return api.ErrUnproven
		}
		var ok bool
		provenance, ok = prior.([]any)
		if !ok {
			return api.ErrUnproven
		}
	}
	at := time.UnixMilli(w.Now()).UTC().Format("2006-01-02T15:04:05.000Z")
	for _, item := range evidence {
		provenance = append(provenance, struct {
			downloadHashEvidence
			At string `json:"at"`
		}{item, at})
	}
	provenance = provenance[max(0, len(provenance)-50):]
	encoded, err := jsjson.Marshal(provenance)
	if err != nil {
		return err
	}
	claims := jsjson.NewObject()
	if identity.claim1 != "" {
		claims.Set("v1", identity.claim1)
	}
	if identity.claim2 != "" {
		claims.Set("v2", identity.claim2)
	}
	claimsJSON, _ := jsjson.Marshal(claims)
	complete := 0
	if identity.complete {
		complete = 1
	}
	_, err = w.Exec(`INSERT INTO acquisition_torrent_identities
		(job_id,title_id,v1,v2,complete,claims,downloader_id,confirmed,provenance)
		VALUES (?,?,?,?,?,?,?,?,?)
		ON CONFLICT(job_id) DO UPDATE SET v1=excluded.v1,v2=excluded.v2,complete=excluded.complete,claims=excluded.claims,
		downloader_id=COALESCE(excluded.downloader_id,acquisition_torrent_identities.downloader_id),confirmed=MAX(excluded.confirmed,acquisition_torrent_identities.confirmed),
		provenance=excluded.provenance,updated_at=CURRENT_TIMESTAMP`,
		job["id"].JS(), job["title_id"].JS(), downloadNullable(identity.v1), downloadNullable(identity.v2), complete,
		string(claimsJSON), downloadNullable(located), flag(located != ""), string(encoded))
	return err
}

type downloadProofRoot struct {
	Digest string `json:"digest"`
	Path   string `json:"path"`
	Device string `json:"device"`
	Inode  string `json:"inode"`
}

type downloadProofEndpoint struct {
	Kind     string `json:"kind"`
	Endpoint string `json:"endpoint"`
}

type downloadProofTorrent struct {
	V1       *string `json:"v1"`
	V2       *string `json:"v2"`
	Complete bool    `json:"complete"`
	ID       string  `json:"id"`
	SavePath string  `json:"savePath"`
}

type downloadProofFile struct {
	Index int    `json:"index"`
	Name  string `json:"name"`
	Size  int64  `json:"size"`
}

type downloadProof struct {
	Version    int                   `json:"v"`
	JobID      string                `json:"jobId"`
	TitleID    string                `json:"titleId"`
	Release    string                `json:"release"`
	JobPolicy  string                `json:"jobPolicy"`
	Signature  string                `json:"signature"`
	Scope      string                `json:"scope"`
	Downloader downloadProofEndpoint `json:"downloader"`
	Torrent    downloadProofTorrent  `json:"torrent"`
	Root       downloadProofRoot     `json:"root"`
	Payload    string                `json:"payload"`
	File       downloadProofFile     `json:"file"`
	Path       string                `json:"path"`
	Identity   partsStoredIdentity   `json:"identity"`
}

func (p downloadProof) digest() string {
	raw, _ := jsjson.Marshal([]any{"combined-download-proof-v1", p})
	return digestText(string(raw))
}

func (p downloadProof) id() string {
	return "download-" + digestText(p.Path)[:24]
}

func (p downloadProof) scope() api.ClaimResource {
	return api.ClaimResource{Scope: "file", ID: p.id(), Device: media.CanonicalPhysical(p.Identity.Device), Inode: media.CanonicalPhysical(p.Identity.Inode)}
}

func downloadOptionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func readDownloadProof(row media.Row) (downloadProof, error) {
	encoded := []byte(scanText(row, "proof"))
	var proof downloadProof
	if err := json.Unmarshal(encoded, &proof); err != nil {
		return proof, api.ErrUnproven
	}
	canonical, err := jsjson.Marshal(proof)
	if err != nil || !bytes.Equal(canonical, encoded) || proof.Version != 1 {
		return proof, api.ErrUnproven
	}
	if !jsEqual(row["proof_digest"], proof.digest()) {
		return proof, api.Fail(409, downloadChanged)
	}
	return proof, nil
}

func (d combinedDownloadAdmin) root() (downloadProofRoot, error) {
	options := d.combined.media
	path, err := media.Realpath(options.DownloadRoot)
	if err != nil {
		return downloadProofRoot{}, api.Fail(409, downloadRootGone)
	}
	stat, err := statPath(path)
	if err != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		return downloadProofRoot{}, api.Fail(409, downloadRootGone)
	}
	identity := scanIdentityOf(stat)
	client := options.DownloadClientPath
	if client == "" {
		client = options.DownloadRoot
	}
	raw, _ := jsjson.Marshal([]any{"combined-download-root-v1", options.DownloadRoot, preferredDownloadDir(client), path, identity.device, identity.inode})
	return downloadProofRoot{digestText(string(raw)), path, identity.device, identity.inode}, nil
}

func (d combinedDownloadAdmin) local(s *api.Scope, root downloadProofRoot, name string) (string, syscall.Stat_t, error) {
	name = strings.ReplaceAll(name, "\\", "/")
	var stat syscall.Stat_t
	if scanMIME[scanExtension(name)] == "" || filepath.IsAbs(name) || strings.ContainsRune(name, 0) {
		return "", stat, api.Fail(409, downloadFileGone)
	}
	for _, segment := range strings.Split(name, "/") {
		if segment == "" || segment == ".." {
			return "", stat, api.Fail(409, downloadFileGone)
		}
	}
	path := filepath.Join(root.Path, name)
	if path == root.Path || !scanInside(root.Path, path) {
		return "", stat, api.Fail(409, downloadFileGone)
	}
	if syscall.Lstat(path, &stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return "", stat, api.Fail(409, downloadFileGone)
	}
	resolved, err := media.NewPointResolver(d.combined.media, s).MediaPath(path)
	if err != nil || resolved != path {
		return "", stat, api.Fail(409, downloadFileGone)
	}
	if stat.Nlink != 1 {
		return "", stat, api.Fail(409, combinedLinked)
	}
	return path, stat, nil
}

func (d combinedDownloadAdmin) sourceFree(s *api.Scope, proof downloadProof) error {
	identity := proof.Identity
	record, err := firstRow(s, `SELECT 1 FROM combined_episode_sets WHERE file_id=?1 OR path=?2 OR (device=?3 AND inode=?4)
		UNION ALL SELECT 1 FROM combined_download_imports WHERE path=?2 OR (device=?3 AND inode=?4) OR (job_id=?5 AND file_index=?6) LIMIT 1`,
		proof.id(), proof.Path, identity.Device, identity.Inode, proof.JobID, proof.File.Index)
	if err != nil {
		return err
	}
	if record != nil {
		return api.Fail(409, combinedRegistered)
	}
	allowed, err := media.NewPointResolver(d.combined.media, s).WholeFileAllowed(proof.id(), proof.Path)
	if err != nil {
		return err
	}
	if !allowed {
		return api.Fail(409, bindingPartsRegistered)
	}
	record, err = firstRow(s, "SELECT 1 FROM download_files WHERE job_id=? AND file_index=? UNION ALL SELECT 1 FROM files WHERE id=? LIMIT 1",
		proof.JobID, proof.File.Index, proof.id())
	if err != nil {
		return err
	}
	status, _, err := combinedProvenance(s, proof.Path, scanIdentity{identity.Device, identity.Inode, identity.Size, identity.Mtime})
	if err != nil {
		return err
	}
	if record != nil || status != "" {
		return api.Fail(409, downloadImported)
	}
	return nil
}

func downloadStoredIdentity(stat syscall.Stat_t) partsStoredIdentity {
	identity := scanIdentityOf(stat)
	return partsStoredIdentity{identity.device, identity.inode, identity.size, identity.mtime}
}

func (d combinedDownloadAdmin) verifyLocal(s *api.Scope, proof downloadProof) (downloadJobState, syscall.Stat_t, error) {
	var empty syscall.Stat_t
	state, err := inspectDownloadJob(s, proof.JobID)
	if err != nil {
		return state, empty, err
	}
	endpoint, err := d.client.endpoint()
	if err != nil {
		if !errors.Is(err, api.ErrUnproven) {
			err = api.Fail(503, "Complete the downloader configuration first.")
		}
		return state, empty, err
	}
	if _, err := downloadBinding(s, proof.JobID, endpoint); err != nil {
		return state, empty, err
	}
	identity, _, err := readDownloadIdentity(s, state.job)
	if err != nil {
		return state, empty, err
	}
	v1, v2 := "", ""
	if proof.Torrent.V1 != nil {
		v1 = *proof.Torrent.V1
	}
	if proof.Torrent.V2 != nil {
		v2 = *proof.Torrent.V2
	}
	if !jsEqual(state.job["title_id"], proof.TitleID) || !jsEqual(state.job["release_title"], proof.Release) ||
		digestText(scanText(state.job, "policy")) != proof.JobPolicy || state.signature != proof.Signature ||
		!jsEqual(state.job["scope"], proof.Scope) || endpoint.kind != proof.Downloader.Kind || endpoint.digest != proof.Downloader.Endpoint ||
		identity.v1 != v1 || identity.v2 != v2 || identity.complete != proof.Torrent.Complete {
		return state, empty, api.Fail(409, downloadChanged)
	}
	root, err := d.root()
	if err != nil || root.Digest != proof.Root.Digest {
		return state, empty, api.Fail(409, downloadChanged)
	}
	path, stat, err := d.local(s, root, proof.File.Name)
	if err != nil {
		return state, empty, err
	}
	if path != proof.Path || downloadStoredIdentity(stat) != proof.Identity {
		return state, empty, api.Fail(409, downloadChanged)
	}
	return state, stat, d.sourceFree(s, proof)
}

func (d combinedDownloadAdmin) proveSource(r *api.Request, jobID string, index int) (downloadProof, []completedPayloadFile, error) {
	var proof downloadProof
	var state downloadJobState
	var identity downloadIdentity
	var endpoint downloadEndpoint
	err := r.Read(func(s *api.Scope) error {
		var err error
		state, err = inspectDownloadJob(s, jobID)
		if err != nil {
			return err
		}
		endpoint, err = d.client.endpoint()
		if err != nil {
			return err
		}
		if _, err := downloadBinding(s, jobID, endpoint); err != nil {
			return err
		}
		identity, _, err = readDownloadIdentity(s, state.job)
		return err
	})
	if err != nil {
		return proof, nil, err
	}
	torrent, err := d.client.locate(r.Context(), endpoint, identity, jobID)
	if err != nil {
		return proof, nil, err
	}
	identity, err = recordDownloadProof(r, jobID, endpoint, identity, torrent)
	if err != nil {
		return proof, nil, err
	}
	localRoot, err := media.Realpath(d.combined.media.DownloadRoot)
	if err != nil {
		return proof, nil, api.Fail(409, "The local download root is unavailable.")
	}
	remote := d.combined.media.DownloadClientPath
	if remote == "" {
		remote = d.combined.media.DownloadRoot
	}
	if preferredDownloadDir(torrent.savePath) != preferredDownloadDir(remote) {
		return proof, nil, api.Fail(409, "This torrent save path does not match the configured local/download-client mapping. Its files were not moved.")
	}
	files, err := d.client.files(r.Context(), endpoint, torrent)
	if err != nil {
		return proof, nil, err
	}
	if !torrent.complete || torrent.failed {
		return proof, nil, api.Fail(409, downloadIncomplete)
	}
	if !identity.complete && (identity.v1 == "" || identity.v2 == "") {
		return proof, nil, api.Fail(409, "Lantern has not proven the full torrent identity of this download, so it cannot be imported as reviewed ranges.")
	}
	at := slices.IndexFunc(files, func(file completedPayloadFile) bool { return file.Index == index })
	if at < 0 {
		return proof, nil, api.Fail(404, downloadUnavailable)
	}
	file := files[at]
	if !file.Complete || !file.Selected {
		return proof, nil, api.Fail(409, downloadFileGone)
	}
	err = r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		root, err := d.root()
		if err != nil || root.Path != localRoot {
			return api.Fail(409, downloadRootGone)
		}
		path, stat, err := d.local(s, root, file.Name)
		if err != nil {
			return err
		}
		if stat.Size != file.Size {
			return api.Fail(409, "This file’s size on this server differs from what the downloader reports. Nothing was imported.")
		}
		payload := slices.Clone(files)
		slices.SortStableFunc(payload, func(a, b completedPayloadFile) int { return a.Index - b.Index })
		list := make([]any, len(payload))
		for i, member := range payload {
			list[i] = []any{member.Index, member.Name, member.Size, member.Complete, member.Selected}
		}
		payloadJSON, _ := jsjson.Marshal(list)
		proof = downloadProof{
			Version: 1, JobID: jobID, TitleID: scanText(state.job, "title_id"), Release: scanText(state.job, "release_title"),
			JobPolicy: digestText(scanText(state.job, "policy")), Signature: state.signature, Scope: scanText(state.job, "scope"),
			Downloader: downloadProofEndpoint{endpoint.kind, endpoint.digest},
			Torrent:    downloadProofTorrent{downloadOptionalString(identity.v1), downloadOptionalString(identity.v2), identity.complete, torrent.id, preferredDownloadDir(torrent.savePath)},
			Root:       root, Payload: digestText(string(payloadJSON)), File: downloadProofFile{index, file.Name, file.Size}, Path: path,
			Identity: downloadStoredIdentity(stat),
		}
		_, _, err = d.verifyLocal(s, proof)
		return err
	})
	return proof, files, err
}

func (d *completedDownloader) locate(ctx context.Context, endpoint downloadEndpoint, id downloadIdentity, job string) (completedTorrent, error) {
	switch endpoint.kind {
	case "transmission":
		return d.transmissionLocate(ctx, endpoint, id)
	case "deluge":
		return d.delugeLocate(ctx, endpoint, id)
	default:
		return d.qbLocate(ctx, endpoint, id, job)
	}
}

func (d *completedDownloader) files(ctx context.Context, endpoint downloadEndpoint, torrent completedTorrent) ([]completedPayloadFile, error) {
	switch endpoint.kind {
	case "transmission":
		return d.transmissionFiles(ctx, endpoint, torrent)
	case "deluge":
		return d.delugeFiles(ctx, endpoint, torrent)
	default:
		return d.qbFiles(ctx, endpoint, torrent)
	}
}

func (d combinedDownloadAdmin) unwatched(s *api.Scope, proof downloadProof, ids []string) error {
	history, err := combinedHasHistory(s, ids, proof.id())
	if err != nil {
		return err
	}
	if history {
		return api.Fail(409, downloadHistory)
	}
	if d.combined.vod.involves(s.Now(), involvementQuery{FileIDs: []string{proof.id()}, Paths: []string{proof.Path}, EpisodeIDs: ids}) {
		return api.Fail(409, downloadPlaying)
	}
	return nil
}

func downloadSeasons(raw string) ([]int, error) {
	var scope []int
	if err := json.Unmarshal([]byte(raw), &scope); err != nil {
		return nil, api.ErrUnproven
	}
	return scope, nil
}

func downloadTargets(s *api.Scope, proof downloadProof, ids []string) (media.Row, []combinedEpisodeSnapshot, error) {
	title, err := visibleCombinedTitle(s, proof.TitleID)
	if err != nil {
		return nil, nil, err
	}
	if title == nil {
		return nil, nil, api.Fail(404, "This title is not available for this profile.")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		seen[id] = true
	}
	if len(ids) < 2 || len(ids) > 8 || len(ids) != len(seen) {
		return nil, nil, api.Fail(400, "Choose a different episode for each range.")
	}
	scope, err := downloadSeasons(proof.Scope)
	if err != nil {
		return nil, nil, err
	}
	episodes := make([]combinedEpisodeSnapshot, 0, len(ids))
	for _, id := range ids {
		item, err := combinedEpisode(s, proof.TitleID, id)
		if err != nil {
			return nil, nil, err
		}
		if item == nil {
			return nil, nil, api.Fail(404, downloadScope)
		}
		if scope != nil && !slices.Contains(scope, item.Season) {
			return nil, nil, api.Fail(400, downloadScope)
		}
		episodes = append(episodes, *item)
	}
	return title, episodes, nil
}

func downloadIndex(text string) (int, bool) {
	n, err := strconv.Atoi(text)
	return n, err == nil && len(text) >= 1 && len(text) <= 6 && combinedPacketDuration.MatchString(text)
}
