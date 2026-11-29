package routes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type downloadAudioTag struct {
	Index    int    `json:"index"`
	Language string `json:"language"`
}

type downloadMediaFacts struct {
	Height int                `json:"height"`
	Tags   []downloadAudioTag `json:"tags"`
	Proof  string             `json:"proof"`
}

type downloadCandidateData struct {
	Timeline     vod.ReviewedTimeline `json:"timeline"`
	Media        downloadMediaFacts   `json:"media"`
	PayloadFiles int                  `json:"payloadFiles"`
}

var advertisedHeight = regexp.MustCompile(`(?i)\b(2160|1080|720|576|480)[pi]\b`)

func downloadResolution(width, height int) int {
	wide, short := max(width, height), min(width, height)
	switch {
	case wide >= 3800 || short >= 2100:
		return 2160
	case wide >= 2500 || short >= 1400:
		return 1440
	case wide >= 1900 || short >= 1050:
		return 1080
	case wide >= 1260 || short >= 700:
		return 720
	case short >= 560:
		return 576
	case short >= 470 || wide >= 840:
		return 480
	default:
		return short
	}
}

func assessDownloadMedia(info any, state downloadJobState) (downloadMediaFacts, error) {
	var result downloadMediaFacts
	streams, _ := vod.Optional(info, "streams").([]any)
	var video any
	for _, stream := range streams {
		if vod.Optional(stream, "codec_type") == "video" && !vod.Truthy(vod.Optional(vod.Optional(stream, "disposition"), "attached_pic")) {
			video = stream
			break
		}
	}
	width, height := combinedNumber(video, "width"), combinedNumber(video, "height")
	if video == nil || !(width > 0 && height > 0) {
		return result, api.Fail(409, downloadFileGone)
	}
	result.Height = downloadResolution(int(width), int(height))
	advertised := 0
	if label := advertisedHeight.FindStringSubmatch(scanText(state.job, "release_title")); label != nil {
		advertised, _ = strconv.Atoi(label[1])
	}
	if result.Height < advertised || float64(result.Height) < api.Number(state.policy.MinHeight) ||
		state.policy.MaxHeight != nil && float64(result.Height) > api.Number(state.policy.MaxHeight) {
		return result, api.Fail(409, "This file does not meet the release label or the current resolution policy. Nothing was imported.")
	}
	for _, stream := range streams {
		if vod.Optional(stream, "codec_type") == "audio" {
			language := downloaderValue(vod.Optional(stream, "tags"), "language")
			language = jsunicode.ToLower(language)
			parts := jsstring.Units(language)
			language = jsstring.FromUnits(parts[:min(len(parts), 16)])
			result.Tags = append(result.Tags, downloadAudioTag{int(combinedNumber(stream, "index")), language})
		}
	}
	if len(result.Tags) == 0 {
		return result, api.Fail(409, downloadAudio)
	}
	result.Proof = "evidence"
	words := map[string][]string{
		"en": {"english", "eng"}, "pt": {"portuguese", "portugues", "por"}, "es": {"spanish", "spa", "espanol"},
		"fr": {"french", "fra", "fre"}, "de": {"german", "deu", "ger"}, "ja": {"japanese", "jpn"}, "ko": {"korean", "kor"},
		"zh": {"chinese", "zho", "chi"}, "it": {"italian", "ita"}, "ru": {"russian", "rus"},
	}
	matches := func(language string) bool {
		if state.policy.Audio == "pt-PT" {
			return language == "pt-pt" || language == "pt_pt"
		}
		return language == jsunicode.ToLower(state.policy.OriginalLanguage) || slices.Contains(words[state.policy.OriginalLanguage], language)
	}
	for _, tag := range result.Tags {
		if matches(tag.Language) {
			result.Proof = "tags"
			break
		}
	}
	return result, nil
}

func (d combinedDownloadAdmin) probe(r *api.Request, proof downloadProof, claim *api.Claim) combinedProbe {
	return combinedProbe{
		runner: d.combined.runner, kernel: r.Kernel(), claim: claim,
		file: func(ctx context.Context) (*os.File, error) {
			request := *r
			request.HTTP = r.HTTP.WithContext(ctx)
			var file *os.File
			err := request.Read(func(s *api.Scope) error {
				if err := claim.Check(s); err != nil {
					return err
				}
				_, _, err := d.verifyLocal(s, proof)
				if err != nil {
					return err
				}
				file, err = media.OpenForServing(d.combined.media, s, media.LibraryFile(proof.Path))
				if err != nil {
					return api.Fail(409, downloadFileGone)
				}
				var info syscall.Stat_t
				if syscall.Fstat(int(file.Fd()), &info) != nil || info.Mode&syscall.S_IFMT != syscall.S_IFREG ||
					downloadStoredIdentity(info) != proof.Identity || info.Nlink != 1 {
					return api.Fail(409, downloadChanged)
				}
				return nil
			})
			if err != nil && file != nil {
				file.Close()
				file = nil
			}
			return file, err
		},
	}
}

func downloadInspectProbe(ctx context.Context, probe combinedProbe) (any, error) {
	probe.maxOutput = 1_000_000
	raw, err := probe.run(ctx, 15*time.Second, 0, nil, "-show_streams", "-show_format", "-of", "json")
	if err != nil {
		var failure *api.Error
		if errors.As(err, &failure) {
			switch failure.Message {
			case combinedProbeFailed:
				return nil, api.Fail(409, "FFprobe could not validate this media file.")
			case "FFprobe is required to inspect this file.":
				return nil, api.Fail(503, "FFprobe is required for media import.")
			case "Inspecting this file took too long. Lantern refuses rather than guessing its timeline.":
				return nil, api.Fail(409, "Media inspection timed out.")
			case "This file’s metadata is too large to inspect.":
				return nil, api.Fail(409, "Media inspection exceeded its response limit.")
			case "Inspection was cancelled.":
				return nil, api.Fail(499, "Media inspection was cancelled.")
			}
		}
		return nil, err
	}
	value, err := jsjson.Parse(jsstring.Decode([]byte(raw)))
	if err != nil {
		return nil, api.Fail(409, "The media file could not be inspected.")
	}
	return value, nil
}

type downloadedEpisodeRef struct {
	ID     any `json:"episodeId"`
	Season any `json:"season"`
	Number any `json:"number"`
	Name   any `json:"name"`
}

type downloadedTorrentDTO struct {
	Version    string `json:"version"`
	Downloader string `json:"downloader"`
}

type combinedDownloadFactsDTO struct {
	CandidateID    string                   `json:"candidateId"`
	JobID          string                   `json:"jobId"`
	FileIndex      int                      `json:"fileIndex"`
	Title          combinedTitleRef         `json:"title"`
	Name           string                   `json:"name"`
	SizeBytes      int64                    `json:"sizeBytes"`
	OtherFiles     int                      `json:"otherFiles"`
	Duration       float64                  `json:"duration"`
	FrameRate      string                   `json:"frameRate"`
	Frames         int                      `json:"frames"`
	Width          int                      `json:"width"`
	Height         int                      `json:"height"`
	VideoCodec     string                   `json:"videoCodec"`
	Audio          []combinedCandidateAudio `json:"audio"`
	AudioProof     string                   `json:"audioProof"`
	TextCaptions   int                      `json:"textCaptions"`
	BitmapCaptions int                      `json:"bitmapCaptions"`
	Seasons        []int                    `json:"seasons"`
	Episodes       []downloadedEpisodeRef   `json:"episodes"`
	Torrent        downloadedTorrentDTO     `json:"torrent"`
	ExpiresAt      int64                    `json:"expiresAt"`
}

func downloadedVersion(torrent downloadProofTorrent) string {
	switch {
	case torrent.V1 != nil && torrent.V2 != nil:
		return "hybrid"
	case torrent.Complete && torrent.V2 != nil:
		return "v2"
	case torrent.Complete:
		return "v1"
	case torrent.V2 != nil:
		return "v2-or-hybrid"
	default:
		return "v1-or-hybrid"
	}
}

func downloadFacts(s *api.Scope, id string, proof downloadProof, data downloadCandidateData, expires int64) (combinedDownloadFactsDTO, error) {
	var result combinedDownloadFactsDTO
	title, err := visibleCombinedTitle(s, proof.TitleID)
	if err != nil {
		return result, err
	}
	if title == nil {
		return result, api.Fail(404, "This title is not available for this profile.")
	}
	seasons, err := downloadSeasons(proof.Scope)
	if err != nil {
		return result, err
	}
	episodes, err := scanRows(s, "SELECT id,season,number,name FROM episodes WHERE title_id=? ORDER BY season,number,id", proof.TitleID)
	if err != nil {
		return result, err
	}
	t := data.Timeline
	name := jsstring.Units(proof.File.Name)
	result = combinedDownloadFactsDTO{
		CandidateID: id, JobID: proof.JobID, FileIndex: proof.File.Index, Title: combinedTitleRef{title["id"].JS(), title["name"].JS()},
		Name: jsstring.FromUnits(name[:min(len(name), 500)]), SizeBytes: proof.File.Size, OtherFiles: max(0, data.PayloadFiles),
		Duration: t.Duration, FrameRate: combinedFrameRate(t), Frames: t.Video.Frames, Width: t.Video.Width, Height: t.Video.Height,
		VideoCodec: t.Video.Codec, Audio: []combinedCandidateAudio{}, AudioProof: data.Media.Proof,
		Seasons: seasons, Episodes: []downloadedEpisodeRef{}, Torrent: downloadedTorrentDTO{downloadedVersion(proof.Torrent), proof.Downloader.Kind},
		ExpiresAt: expires,
	}
	for _, episode := range episodes {
		if seasons != nil && !slices.Contains(seasons, scanInt(episode, "season")) {
			continue
		}
		result.Episodes = append(result.Episodes, downloadedEpisodeRef{episode["id"].JS(), episode["season"].JS(), episode["number"].JS(), episode["name"].JS()})
	}
	for _, audio := range t.Audio {
		language := "und"
		for _, tag := range data.Media.Tags {
			if tag.Index == audio.Index && tag.Language != "" {
				language = tag.Language
				break
			}
		}
		result.Audio = append(result.Audio, combinedCandidateAudio{audio.Index, language, combinedAudioLabel(audio), audio.Codec})
	}
	for _, subtitle := range t.Subtitles {
		if subtitle.Text {
			result.TextCaptions++
		} else {
			result.BitmapCaptions++
		}
	}
	return result, nil
}

func (d combinedDownloadAdmin) inspect(r *api.Request) (api.Response, error) {
	if err := combinedDownloadPrelude(r); err != nil {
		return api.Response{}, err
	}
	parts := combinedDownloadParts(combinedDownloadRequestPath(r))
	index, ok := downloadIndex(parts[3])
	if !ok {
		return api.Response{}, api.Fail(404, downloadUnavailable)
	}
	proof, files, err := d.proveSource(r, parts[1], index)
	if err != nil {
		return api.Response{}, err
	}
	check := func(s *api.Scope) error {
		if _, _, err := d.verifyLocal(s, proof); err != nil {
			return err
		}
		return d.unwatched(s, proof, nil)
	}
	claim, err := r.AcquireClaim(r.Context(), "import", []api.ClaimResource{proof.scope()}, check)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	probe := d.probe(r, proof, claim)
	metadata, err := downloadInspectProbe(r.Context(), probe)
	if err != nil {
		return api.Response{}, err
	}
	var assessed downloadMediaFacts
	err = r.Read(func(s *api.Scope) error {
		state, _, err := d.verifyLocal(s, proof)
		if err != nil {
			return err
		}
		assessed, err = assessDownloadMedia(metadata, state)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	timeline, err := probe.timeline(r.Context())
	if err != nil {
		return api.Response{}, err
	}
	others := 0
	for _, file := range files {
		if file.Index != index {
			others++
		}
	}
	data := downloadCandidateData{timeline, assessed, others}
	payload, err := jsjson.Marshal(data)
	if err != nil {
		return api.Response{}, err
	}
	proofJSON, err := jsjson.Marshal(proof)
	if err != nil {
		return api.Response{}, err
	}
	id := randomID()
	var expires int64
	err = r.Write(func(w *api.Writing) error {
		if err := check(&w.Scope); err != nil {
			return err
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		now := w.Now()
		expires = now + combinedReviewMS
		if err := pruneDownload(w, now); err != nil {
			return err
		}
		return saveDownloadStage(w, id, "candidate", proof, string(proofJSON), string(payload), nil, now)
	})
	if err != nil {
		return api.Response{}, err
	}
	var response combinedDownloadFactsDTO
	err = r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		var err error
		response, err = downloadFacts(s, id, proof, data, expires)
		return err
	})
	return combinedDownloadJSON(response), err
}

func pruneDownload(w *api.Writing, now int64) error {
	if _, err := w.Exec("DELETE FROM combined_download_staging WHERE kind='candidate' AND expires_at<?", now); err != nil {
		return err
	}
	if _, err := w.Exec(`DELETE FROM combined_download_staging WHERE kind='preview' AND expires_at<?
		AND (confirmed_at IS NULL OR confirmed_at<?)`, now-downloadExpiredGraceMS, now-combinedReplayMS); err != nil {
		return err
	}
	_, err := w.Exec(`DELETE FROM combined_download_staging WHERE profile_id=? AND kind='candidate' AND id NOT IN
		(SELECT id FROM combined_download_staging WHERE profile_id=? AND kind='candidate' ORDER BY created_at DESC LIMIT 199)`,
		w.Profile.ID, w.Profile.ID)
	return err
}

func saveDownloadStage(w *api.Writing, id, kind string, p downloadProof, proof, data string, digest any, now int64) error {
	identity := p.Identity
	_, err := w.Exec(`INSERT INTO combined_download_staging
		(id,kind,profile_id,account_id,job_id,file_index,path,device,inode,size,mtime,proof,proof_digest,data,digest,created_at,expires_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, kind, w.Profile.ID, w.Profile.AccountID, p.JobID, p.File.Index, p.Path,
		identity.Device, identity.Inode, identity.Size, identity.Mtime, proof, p.digest(), data, digest, now, now+combinedReviewMS)
	return err
}

type downloadReviewData struct {
	CandidateID    string                `json:"candidateId"`
	Title          combinedTitleRef      `json:"title"`
	Timeline       vod.ReviewedTimeline  `json:"timeline"`
	TimelineDigest string                `json:"timelineDigest"`
	Media          downloadMediaFacts    `json:"media"`
	PayloadFiles   int                   `json:"payloadFiles"`
	Evidence       string                `json:"evidence"`
	Ranges         []combinedReviewRange `json:"ranges"`
}

func (d downloadReviewData) combined() combinedReviewData {
	title, _ := d.Title.ID.(string)
	return combinedReviewData{title, d.Timeline, d.TimelineDigest, &d.Evidence, d.Ranges}
}

type downloadPreviewState struct {
	row      media.Row
	proof    downloadProof
	data     downloadCandidateData
	title    combinedTitleRef
	episodes []combinedEpisodeSnapshot
}

func readDownloadData[T any](row media.Row) (T, error) {
	var data T
	raw := []byte(scanText(row, "data"))
	if err := json.Unmarshal(raw, &data); err != nil {
		return data, api.ErrUnproven
	}
	encoded, err := jsjson.Marshal(data)
	if err != nil || !bytes.Equal(encoded, raw) {
		return data, api.ErrUnproven
	}
	return data, nil
}

func (d combinedDownloadAdmin) previewState(s *api.Scope, id string, ids []string) (downloadPreviewState, error) {
	var state downloadPreviewState
	if err := combinedAdmin(s); err != nil {
		return state, err
	}
	row, err := firstRow(s, `SELECT * FROM combined_download_staging WHERE kind='candidate'
		AND id=? AND profile_id=? AND account_id=? AND expires_at>?`, id, s.Profile.ID, s.Profile.AccountID, s.Now())
	if err != nil {
		return state, err
	}
	if row == nil {
		return state, api.Fail(404, downloadUnavailable)
	}
	proof, err := readDownloadProof(row)
	if err != nil {
		return state, err
	}
	if _, _, err := d.verifyLocal(s, proof); err != nil {
		return state, err
	}
	title, episodes, err := downloadTargets(s, proof, ids)
	if err != nil {
		return state, err
	}
	if err := d.unwatched(s, proof, ids); err != nil {
		return state, err
	}
	data, err := readDownloadData[downloadCandidateData](row)
	if err != nil {
		return state, err
	}
	timeline, err := jsjson.Marshal(data.Timeline)
	if err != nil {
		return state, err
	}
	if _, err := vod.ReadReviewedTimeline(timeline); err != nil {
		return state, api.ErrUnproven
	}
	return downloadPreviewState{row, proof, data, combinedTitleRef{title["id"].JS(), title["name"].JS()}, episodes}, nil
}

type downloadCaptionCounts struct {
	Text   int `json:"text"`
	Bitmap int `json:"bitmap"`
}

type downloadPreviewDTO struct {
	ID        string                   `json:"id"`
	Digest    string                   `json:"digest"`
	CreatedAt int64                    `json:"createdAt"`
	ExpiresAt int64                    `json:"expiresAt"`
	JobID     string                   `json:"jobId"`
	FileIndex int                      `json:"fileIndex"`
	Title     combinedTitleRef         `json:"title"`
	Candidate combinedDownloadFactsDTO `json:"candidate"`
	Ranges    []combinedReviewed       `json:"ranges"`
	Excluded  []combinedExcluded       `json:"excluded"`
	Captions  downloadCaptionCounts    `json:"captions"`
	Evidence  string                   `json:"evidence"`
}

func (d combinedDownloadAdmin) preview(r *api.Request) (api.Response, error) {
	if err := combinedDownloadPrelude(r); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, []api.Field{
		{Name: "candidateId", Check: api.Text(api.Matches(bindingPreviewID))},
		{Name: "ranges", Check: combinedProposedRanges},
		{Name: "evidence", Check: api.Text(api.Length(0, 500), combinedPlainText)},
	})
	if err != nil {
		return api.Response{}, err
	}
	proposal := combinedProposal{candidateID: input.text("candidateId"), ranges: input.value("ranges").([]combinedProposed)}
	evidence := jsstring.Trim(input.text("evidence"))
	if jsstring.Length(evidence) < 8 {
		return api.Response{}, api.Fail(400, "Record how you identified these episodes, their audio and their boundaries before review.")
	}
	ids := proposal.episodes()
	var initial downloadPreviewState
	err = r.Read(func(s *api.Scope) error {
		var err error
		initial, err = d.previewState(s, proposal.candidateID, ids)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	state := initial
	check := func(s *api.Scope) error {
		update, err := d.previewState(s, proposal.candidateID, ids)
		if err != nil {
			return err
		}
		if update.proof.digest() != initial.proof.digest() {
			return api.Fail(409, downloadChanged)
		}
		state = update
		return nil
	}
	claim, err := r.AcquireClaim(r.Context(), "import", []api.ClaimResource{state.proof.scope()}, check)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	timeline := state.data.Timeline
	ranges, err := combinedRanges(timeline, proposal.ranges, state.episodes)
	if err != nil {
		return api.Response{}, err
	}
	if err := d.probe(r, state.proof, claim).boundaries(r.Context(), timeline, ranges); err != nil {
		return api.Response{}, err
	}
	id := randomID()
	var data downloadReviewData
	var now int64
	var digest string
	err = r.Write(func(w *api.Writing) error {
		if err := check(&w.Scope); err != nil {
			return err
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		for i, episode := range state.episodes {
			if ranges[i].Episode != episode {
				return api.Fail(409, "An episode changed during inspection. Review the ranges again.")
			}
		}
		data = downloadReviewData{proposal.candidateID, state.title, timeline, combinedTimelineDigest(timeline),
			state.data.Media, state.data.PayloadFiles, evidence, ranges}
		now = w.Now()
		proofDigest := state.proof.digest()
		preimage, err := jsjson.Marshal([]any{"combined-download-v2", 1, id, w.Profile.ID, w.Profile.AccountID,
			proofDigest, data.TimelineDigest, data.Media, data.Title, data.Ranges, data.Evidence, now + combinedReviewMS})
		if err != nil {
			return err
		}
		digest = digestText(string(preimage))
		if err := pruneDownload(w, now); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM combined_download_staging WHERE kind='preview' AND profile_id=? AND confirmed_at IS NULL", w.Profile.ID); err != nil {
			return err
		}
		if _, err := w.Exec(`DELETE FROM combined_download_staging WHERE kind='preview' AND confirmed_at IS NULL AND id NOT IN
			(SELECT id FROM combined_download_staging WHERE kind='preview' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)`); err != nil {
			return err
		}
		encoded, err := jsjson.Marshal(data)
		if err != nil {
			return err
		}
		return saveDownloadStage(w, id, "preview", state.proof, scanText(state.row, "proof"), string(encoded), digest, now)
	})
	if err != nil {
		return api.Response{}, err
	}
	var candidate combinedDownloadFactsDTO
	err = r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		var err error
		candidate, err = downloadFacts(s, proposal.candidateID, state.proof,
			downloadCandidateData{data.Timeline, data.Media, data.PayloadFiles}, now+combinedReviewMS)
		return err
	})
	candidate.Title = data.Title
	reviewed, excluded := data.combined().reviewedRanges()
	response := combinedDownloadJSON(downloadPreviewDTO{id, digest, now, now + combinedReviewMS, state.proof.JobID, state.proof.File.Index,
		data.Title, candidate, reviewed, excluded, downloadCaptionCounts{candidate.TextCaptions, candidate.BitmapCaptions}, evidence})
	response.Status = http.StatusCreated
	return response, err
}

func combinedFrameRate(t vod.ReviewedTimeline) string {
	n, d := strconv.FormatInt(t.Video.FPSNum, 10), strconv.FormatInt(t.Video.FPSDen, 10)
	if t.Video.FPSDen == 1 {
		return n + " fps"
	}
	return jsjson.FormatFixed(t.FPS(), 3) + " fps (" + n + "/" + d + ")"
}

func combinedAudioLabel(a vod.ReviewedAudio) string {
	return a.Codec + " · " + strconv.Itoa(a.Channels) + " channels · " + strconv.Itoa(a.SampleRate) + " Hz"
}
