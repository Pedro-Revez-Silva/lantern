package routes

import (
	"path/filepath"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
	"lantern/internal/vod"
)

var combinedTitleTables = []store.Table{
	{Name: "combined_episode_sets", Columns: []string{"id", "title_id", "file_id", "library_id", "library_digest", "path", "timeline", "at", "actor_id", "evidence"}},
	{Name: "episode_file_segments", Columns: []string{"id", "set_id", "ordinal", "episode_id", "first_frame", "end_frame"}},
	{Name: "titles", Columns: []string{"id", "name", "age_rating", "kind"}},
	{Name: "episodes", Columns: []string{"id", "season", "number", "name"}},
}

type combinedSegmentRegistration struct {
	SegmentID any     `json:"segmentId"`
	Ordinal   any     `json:"ordinal"`
	EpisodeID any     `json:"episodeId"`
	Season    any     `json:"season"`
	Number    any     `json:"number"`
	Name      any     `json:"name"`
	Start     float64 `json:"start"`
	End       float64 `json:"end"`
	Duration  float64 `json:"duration"`
}

type combinedConversionFrom struct {
	TitleName any `json:"titleName"`
	Season    any `json:"season"`
	Number    any `json:"number"`
	Name      any `json:"name"`
}

type combinedConversionSummary struct {
	ConversionID any                    `json:"conversionId"`
	At           any                    `json:"at"`
	From         combinedConversionFrom `json:"from"`
}

type combinedRegistration struct {
	SetID          any                           `json:"setId"`
	FileID         any                           `json:"fileId"`
	Available      bool                          `json:"available"`
	Unavailable    *string                       `json:"unavailable"`
	At             any                           `json:"at"`
	ActorName      any                           `json:"actorName"`
	Name           string                        `json:"name"`
	SourceDuration float64                       `json:"sourceDuration"`
	Evidence       any                           `json:"evidence"`
	Conversion     *combinedConversionSummary    `json:"conversion"`
	Segments       []combinedSegmentRegistration `json:"segments"`
}

type combinedTitleRegistrations struct {
	TitleID       any                    `json:"titleId"`
	TitleName     any                    `json:"titleName"`
	Kind          any                    `json:"kind"`
	Registrations []combinedRegistration `json:"registrations"`
}

func combinedTitleMatch(path string) bool {
	parts := combinedPathParts(path)
	return len(parts) == 2 && parts[0] == "titles"
}

func visibleCombinedTitle(s *api.Scope, id any) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM titles WHERE id=?", id)
	if err != nil || row == nil {
		return nil, err
	}
	visible, err := s.Visible(id, row["age_rating"])
	if err != nil || !visible {
		return nil, err
	}
	return row, nil
}

func (c *combinedRoutes) titleRegistrations(r *api.Request) (api.Response, error) {
	if err := combinedRate(r); err != nil {
		return api.Response{}, err
	}
	id := combinedRequestParts(r)[1]
	var response combinedTitleRegistrations
	err := r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		title, err := visibleCombinedTitle(s, id)
		if err != nil {
			return err
		}
		if title == nil {
			return api.Fail(404, "This title is not available.")
		}
		response = combinedTitleRegistrations{id, title["name"].JS(), title["kind"].JS(), []combinedRegistration{}}
		sets, err := scanRows(s, `SELECT c.*,p.name actor_name FROM combined_episode_sets c
			LEFT JOIN profiles p ON p.id=c.actor_id WHERE c.title_id=? ORDER BY c.at,c.rowid`, id)
		if err != nil {
			return err
		}
		resolver := media.NewPointResolver(c.media, s)
		for _, set := range sets {
			registration, err := combinedRegistrationFacts(s, resolver, set)
			if err != nil {
				return err
			}
			response.Registrations = append(response.Registrations, registration)
		}
		return nil
	})
	return api.JSON(response), err
}

func combinedRegistrationFacts(s *api.Scope, resolver *media.Resolver, set media.Row) (combinedRegistration, error) {
	timeline, err := vod.ReadReviewedTimeline([]byte(scanText(set, "timeline")))
	if err != nil {
		return combinedRegistration{}, api.ErrUnproven
	}
	unavailable, err := resolver.RangeUnavailability(set)
	if err != nil {
		return combinedRegistration{}, err
	}
	path := scanText(set, "path")
	result := combinedRegistration{
		SetID: set["id"].JS(), FileID: set["file_id"].JS(), Available: unavailable == "",
		At: set["at"].JS(), ActorName: set["actor_name"].JS(), Name: filepath.Base(path),
		SourceDuration: timeline.Duration, Evidence: set["evidence"].JS(), Segments: []combinedSegmentRegistration{},
	}
	if unavailable != "" {
		result.Unavailable = &unavailable
	}
	for _, library := range resolver.Libraries().Libraries {
		if library.ID == scanText(set, "library_id") && library.Physical != "" {
			result.Name, err = filepath.Rel(library.Physical, path)
			if err != nil {
				return combinedRegistration{}, api.ErrUnproven
			}
			if result.Name == "." {
				result.Name = ""
			}
			break
		}
	}
	result.Conversion, err = combinedFormerBindingSummary(s, set["id"].JS())
	if err != nil {
		return combinedRegistration{}, err
	}
	segments, err := scanRows(s, `SELECT s.id,s.ordinal,s.episode_id,s.first_frame,s.end_frame,e.season,e.number,e.name
		FROM episode_file_segments s LEFT JOIN episodes e ON e.id=s.episode_id WHERE s.set_id=? ORDER BY s.ordinal`, set["id"].JS())
	if err != nil {
		return combinedRegistration{}, err
	}
	for _, part := range segments {
		start, end := scanInt(part, "first_frame"), scanInt(part, "end_frame")
		if part["season"].IsNull() || start < 0 || end <= start || end > timeline.Video.Frames {
			return combinedRegistration{}, api.ErrUnproven
		}
		result.Segments = append(result.Segments, combinedSegmentRegistration{
			SegmentID: part["id"].JS(), Ordinal: part["ordinal"].JS(), EpisodeID: part["episode_id"].JS(),
			Season: part["season"].JS(), Number: part["number"].JS(), Name: part["name"].JS(),
			Start: timeline.ClockTime(float64(start)), End: timeline.ClockTime(float64(end)),
			Duration: combinedRangeDuration(timeline, start, end),
		})
	}
	return result, nil
}

func combinedRangeDuration(t vod.ReviewedTimeline, first, last int) float64 {
	return float64(last-first) * float64(t.Video.FPSDen) / float64(t.Video.FPSNum)
}

func combinedFormerBindingSummary(s *api.Scope, setID any) (*combinedConversionSummary, error) {
	ready, err := tableExists(s, "combined_episode_conversions")
	if err != nil || !ready {
		return nil, err
	}
	row, err := firstRow(s, "SELECT * FROM combined_episode_conversions WHERE set_id=?", setID)
	if err != nil || row == nil {
		return nil, err
	}
	binding, err := visibleConversionBinding(s, row)
	if err != nil {
		return nil, err
	}
	data := combinedConversionSummary{ConversionID: row["id"].JS(), At: row["at"].JS(), From: combinedConversionFrom{TitleName: "Restricted series"}}
	if binding != nil {
		data.From.TitleName, _ = binding.Get("titleName")
		if data.From.TitleName == nil {
			data.From.TitleName = "Restricted series"
		}
		data.From.Season, _ = binding.Get("season")
		data.From.Number, _ = binding.Get("number")
		data.From.Name, _ = binding.Get("episodeName")
	}
	return &data, nil
}

func visibleConversionBinding(s *api.Scope, row media.Row) (*jsjson.Object, error) {
	before, err := jsjson.Parse(scanText(row, "before"))
	if err != nil {
		return nil, api.ErrUnproven
	}
	binding, ok := vod.Optional(before, "binding").(*jsjson.Object)
	if !ok {
		return nil, api.ErrUnproven
	}
	titleID, _ := binding.Get("titleId")
	episodeID, _ := binding.Get("episodeId")
	if _, ok := titleID.(string); !ok {
		return nil, api.ErrUnproven
	}
	if _, ok := episodeID.(string); !ok {
		return nil, api.ErrUnproven
	}
	title, err := visibleCombinedTitle(s, titleID)
	if err != nil || title == nil {
		return nil, err
	}
	episode, err := firstRow(s, "SELECT id FROM episodes WHERE id=? AND title_id=?", episodeID, titleID)
	if err != nil || episode == nil {
		return nil, err
	}
	return binding, nil
}
