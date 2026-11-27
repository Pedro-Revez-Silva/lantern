package routes

import (
	"errors"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/nodepath"
)

var versionStartFields = append(append([]api.Field{
	{Name: "episodeId", Check: api.Nullable(api.Text(api.Length(1, 100)))},
	{Name: "fileId", Check: api.Text(api.Length(1, 100))},
}, playbackOptionFields...),
	api.Field{Name: "segmentId", Check: api.Nullable(api.Text(api.Matches(versionIDGrammar))), Optional: true},
	api.Field{Name: "partsId", Check: api.Nullable(api.Text(api.Matches(versionIDGrammar))), Optional: true},
	api.Field{Name: "partsContract", Check: api.Nullable(api.Integer(0, 1000)), Optional: true},
)

type versionStartInput struct {
	startInput
	partsID string
}

func readVersionStart(r *api.Request) (versionStartInput, error) {
	title, err := versionTitle(r.Param("title"))
	if err != nil {
		return versionStartInput{}, err
	}
	data, err := shaped(r, true, versionStartFields)
	if err != nil {
		return versionStartInput{}, err
	}
	input := versionStartInput{startInput: checkedStart(data.Object), partsID: data.text("partsId")}
	input.expected = &playbackExpectation{title: title, episode: data.value("episodeId"), segment: data.text("segmentId")}
	input.partsContract = data.value("partsContract")
	return input, nil
}

func (v vodRoutes) inspectVersionStart(r *api.Request) (bool, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	if strings.HasSuffix(path, "/playback") {
		if err := playbackFamily.hit(r, r.Device); err != nil {
			return false, err
		}
	}
	input, err := readVersionStart(r)
	if err != nil {
		return false, err
	}
	if input.partsID == "" && input.expected.segment == "" && input.mode == "auto" && input.burnIn == nil && jsstring.Trim(v.playback.Encoder) == "vaapi" {
		return true, nil
	}
	var ready int
	err = r.Read(func(s *api.Scope) error {
		if err := s.QueryRow(`SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name IN
			('media_version_progress','episode_file_segments','combined_episode_sets','episode_part_members','episode_part_sets','episode_segment_grants','episode_part_grants')`).Scan(&ready); err != nil {
			return err
		}
		if ready != 7 {
			return nil
		}
		if input.partsID != "" {
			if input.expected.segment != "" || input.partsContract != float64(1) || input.mode != "auto" {
				return nil
			}
			row, err := lookupParts(s, input.partsID, *input.expected)
			if err != nil || row == nil {
				return err
			}
			_, _, _, err = readParts(row)
			return err
		}
		if input.expected.segment == "" {
			return nil
		}
		row, err := rangeRows(s, input.fileID, *input.expected)
		if err != nil || row == nil {
			return err
		}
		_, err = readRangePlan(row)
		return err
	})
	if errors.Is(err, api.ErrUnproven) {
		return true, nil
	}
	return ready != 7, err
}

func (v vodRoutes) startVersion(r *api.Request) (api.Response, error) {
	input, err := readVersionStart(r)
	if err != nil {
		return api.Response{}, err
	}
	if input.partsID != "" {
		dto, err := v.startParts(r, input)
		return api.JSON(dto), err
	}
	dto, err := v.startPlayback(r, input.startInput)
	return api.JSON(dto), err
}
