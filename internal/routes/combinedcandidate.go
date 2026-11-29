package routes

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type combinedCandidateAudio struct {
	Index    int    `json:"index"`
	Language string `json:"language"`
	Label    string `json:"label"`
	Codec    string `json:"codec"`
}

type combinedCandidateFacts struct {
	CandidateID     any                      `json:"candidateId"`
	Name            any                      `json:"name"`
	LibraryName     string                   `json:"libraryName"`
	SizeBytes       float64                  `json:"sizeBytes"`
	Duration        float64                  `json:"duration"`
	FrameRate       string                   `json:"frameRate"`
	Frames          int                      `json:"frames"`
	Width           int                      `json:"width"`
	Height          int                      `json:"height"`
	VideoCodec      string                   `json:"videoCodec"`
	Audio           []combinedCandidateAudio `json:"audio"`
	TextCaptions    int                      `json:"textCaptions"`
	SidecarCaptions int                      `json:"sidecarCaptions"`
	BitmapCaptions  int                      `json:"bitmapCaptions"`
	ExpiresAt       any                      `json:"expiresAt"`
}

func (c *combinedRoutes) sidecars(s *api.Scope, path string, library media.Library) ([]scanSidecar, error) {
	filename := filepath.Base(path)
	stem := strings.TrimSuffix(filename, nodeExtname(filename)) + "."
	directory := filepath.Dir(path)
	dir, err := os.Open(directory)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	siblings, err := dir.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	resolver := media.NewPointResolver(c.media, s)
	var sidecars []scanSidecar
	for _, sibling := range siblings {
		name := jsstring.Decode([]byte(sibling.Name()))
		if !sibling.Type().IsRegular() || !strings.HasPrefix(name, stem) {
			continue
		}
		match := scanRegionalSubtitle.FindStringSubmatch(name)
		if match == nil {
			match = scanSubtitle.FindStringSubmatch(name)
		}
		if match == nil {
			continue
		}
		real, err := resolver.MediaPath(filepath.Join(directory, name))
		if err != nil || !scanInside(library.Physical, real) {
			continue
		}
		language, label := "pt-PT", "Português (Portugal)"
		if strings.HasPrefix(strings.ToLower(match[1]), "en") {
			language, label = "en", "English"
		}
		sidecars = append(sidecars, scanSidecar{real, language, label})
	}
	return sidecars, nil
}

func (c *combinedRoutes) facts(s *api.Scope, row media.Row, timeline vod.ReviewedTimeline) (combinedCandidateFacts, error) {
	library, err := c.stagedLibrary(row)
	if err != nil {
		return combinedCandidateFacts{}, err
	}
	sidecars, err := c.sidecars(s, scanText(row, "path"), library)
	if err != nil {
		return combinedCandidateFacts{}, err
	}
	t := timeline
	video := t.Video
	n, d := strconv.FormatInt(video.FPSNum, 10), strconv.FormatInt(video.FPSDen, 10)
	rate := n + " fps"
	if video.FPSDen != 1 {
		rate = jsjson.FormatFixed(t.FPS(), 3) + " fps (" + n + "/" + d + ")"
	}
	response := combinedCandidateFacts{
		CandidateID: row["id"].JS(), Name: row["relative"].JS(), LibraryName: library.Name, SizeBytes: api.Number(row["size"].JS()),
		Duration: t.Duration, FrameRate: rate, Frames: video.Frames, Width: video.Width, Height: video.Height, VideoCodec: video.Codec,
		Audio: make([]combinedCandidateAudio, 0, len(t.Audio)), SidecarCaptions: len(sidecars), ExpiresAt: row["expires_at"].JS(),
	}
	for _, a := range t.Audio {
		response.Audio = append(response.Audio, combinedCandidateAudio{
			Index: a.Index, Language: "und", Codec: a.Codec,
			Label: a.Codec + " · " + strconv.Itoa(a.Channels) + " channels · " + strconv.Itoa(a.SampleRate) + " Hz",
		})
	}
	for _, subtitle := range t.Subtitles {
		if subtitle.Text {
			response.TextCaptions++
		} else {
			response.BitmapCaptions++
		}
	}
	return response, nil
}

func (c *combinedRoutes) inspectCandidate(r *api.Request) (api.Response, error) {
	maximum := 120
	path := combinedRequestPath(r)
	if strings.Contains(path, "/candidates/") {
		maximum = 20
	}
	if err := r.RateLimit("combined-episodes:"+r.Device, maximum); err != nil {
		return api.Response{}, err
	}
	id := combinedRequestParts(r)[1]
	var source combinedSource
	err := r.Read(func(s *api.Scope) error {
		var err error
		source, err = c.candidate(s, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	check := func(s *api.Scope) error {
		current, err := c.candidate(s, id)
		if err != nil {
			return err
		}
		if !source.same(current) {
			return api.Fail(409, combinedChanged)
		}
		return nil
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{source.scope()}, check)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	timeline, err := c.candidateProbe(r, source, claim).timeline(r.Context())
	if err != nil {
		return api.Response{}, err
	}
	data, err := jsjson.Marshal(struct {
		Timeline vod.ReviewedTimeline `json:"timeline"`
	}{timeline})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := check(&w.Scope); err != nil {
			return err
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		_, err := w.Exec("UPDATE combined_episode_staging SET data=? WHERE id=?", string(data), id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var facts combinedCandidateFacts
	err = r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		var err error
		facts, err = c.facts(s, source.row, timeline)
		return err
	})
	return api.JSON(facts), err
}
