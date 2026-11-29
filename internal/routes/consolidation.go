package routes

import (
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const consolidationBase = "manage/title-consolidations"
const consolidationAdminOnly = "Metadata sources are managed by an unrestricted native server administrator."

var consolidationTables = []store.Table{
	{Name: "title_consolidations", Columns: []string{"id", "survivor_id", "absorbed", "digest", "receipt", "snapshot", "actor_id", "applied_at"}},
	{Name: "title_redirects", Columns: []string{"old_id", "title_id", "consolidation_id", "created_at"}},
	{Name: "recommendation_feedback", Columns: []string{"profile_id", "title_id", "signal"}},
}

var consolidationDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

func consolidationRoutes(withheld string) []api.Route {
	return []api.Route{
		{Group: LibraryScanGroup, Method: "*", Path: consolidationBase, Tables: consolidationTables, Withheld: withheld, NotReady: libraryScanNotReady, Handle: handleConsolidation},
		{Group: LibraryScanGroup, Method: "*", Path: consolidationBase + "/preview", Withheld: withheld, NotReady: libraryScanNotReady, Handle: handleConsolidation},
	}
}

func consolidationAdmin(s *api.Scope) error {
	if s.Profile.AgeLimit != nil || s.Profile.AccountID == api.DemoHousehold {
		return api.Fail(403, consolidationAdminOnly)
	}
	_, err := s.RequireAdministrator()
	if failure, ok := err.(*api.Error); ok && failure.Status == 403 {
		return api.Fail(403, consolidationAdminOnly)
	}
	return err
}

type consolidationInput struct {
	survivor    string
	absorbed    []any
	digest      string
	acknowledge bool
}

func parseConsolidation(r *api.Request, confirm bool) (consolidationInput, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return consolidationInput{}, err
	}
	key := api.Text(api.Length(1, 80))
	fields := []api.Field{
		{Name: "survivorId", Check: key},
		{Name: "absorbedIds", Check: func(value any) (any, bool) {
			items, ok := value.([]any)
			if !ok || len(items) < 1 || len(items) > 20 {
				return nil, false
			}
			unique := make([]any, 0, len(items))
			seen := map[string]bool{}
			for _, piece := range items {
				v, valid := key(piece)
				if !valid {
					return nil, false
				}
				id := v.(string)
				if !seen[id] {
					unique, seen[id] = append(unique, id), true
				}
			}
			return unique, true
		}},
	}
	if confirm {
		fields = append(fields, api.Field{Name: "digest", Check: api.Text(api.Matches(consolidationDigest))},
			api.Field{Name: "acknowledge", Check: api.Boolean(), Optional: true})
	}
	input, err := api.StrictShape(raw, fields...)
	if err != nil {
		return consolidationInput{}, err
	}
	digest, _ := numberingValue(input, "digest").(string)
	acknowledged, _ := numberingValue(input, "acknowledge").(bool)
	return consolidationInput{numberingValue(input, "survivorId").(string), numberingValue(input, "absorbedIds").([]any), digest, acknowledged}, nil
}

func handleConsolidation(r *api.Request) (api.Response, error) {
	mode, maximum := "write", 30
	if r.HTTP.Method == http.MethodGet {
		mode, maximum = "read", 120
	}
	if err := r.RateLimit("title-consolidation:"+mode+":"+r.Device, maximum); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(consolidationAdmin); err != nil {
		return api.Response{}, err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	preview := strings.HasSuffix(path, "/preview")
	var result any
	var err error
	switch {
	case !preview && r.HTTP.Method == http.MethodGet:
		err = r.Read(func(s *api.Scope) error {
			if err := consolidationAdmin(s); err != nil {
				return err
			}
			result, err = consolidationRecords(s)
			return err
		})
	case r.HTTP.Method == http.MethodPost:
		input, err := parseConsolidation(r, !preview)
		if err != nil {
			return api.Response{}, err
		}
		if preview {
			err = r.Read(func(s *api.Scope) error {
				if err := consolidationAdmin(s); err != nil {
					return err
				}
				result, err = compileConsolidation(s, input)
				return err
			})
		} else {
			result, err = confirmConsolidation(r, input)
		}
		if err != nil {
			return api.Response{}, err
		}
	default:
		return api.Response{}, api.Fail(405, "Use GET or POST.")
	}
	if err != nil {
		return api.Response{}, err
	}
	response := api.JSON(result)
	response.CacheControl = "private, no-store"
	return response, nil
}

type consolidationTitle struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Year      any    `json:"year"`
	AgeRating any    `json:"ageRating"`
	Episodes  int    `json:"episodes"`
	Files     int    `json:"files"`
}

type consolidationEpisode struct {
	ID     any `json:"id"`
	From   any `json:"fromTitleId"`
	Season any `json:"season"`
	Number any `json:"number"`
	Name   any `json:"name"`
	Files  int `json:"files"`
}

type consolidationMove struct {
	Label string `json:"label"`
	Rows  int    `json:"rows"`
}

type consolidationWarning struct {
	Code    string `json:"code"`
	Title   any    `json:"titleId"`
	Message string `json:"message"`
}

type consolidationPlan struct {
	Survivor   consolidationTitle     `json:"survivor"`
	Absorbed   []consolidationTitle   `json:"absorbed"`
	Episodes   []consolidationEpisode `json:"episodes"`
	Moves      []consolidationMove    `json:"moves"`
	Merged     []consolidationMove    `json:"merged"`
	Conflicts  []consolidationWarning `json:"conflicts"`
	Warnings   []consolidationWarning `json:"warnings"`
	Digest     string                 `json:"digest"`
	CanConfirm bool                   `json:"canConfirm"`
	originals  []*jsjson.Object
}

func (p *consolidationPlan) refuse(code string, title any, message string) {
	p.Conflicts = append(p.Conflicts, consolidationWarning{code, title, message})
}

func (p *consolidationPlan) warn(code string, title any, message string) {
	p.Warnings = append(p.Warnings, consolidationWarning{code, title, message})
}

func consolidationIDs(values []consolidationTitle) []any {
	ids := make([]any, len(values))
	for i, v := range values {
		ids[i] = v.ID
	}
	return ids
}

func consolidationMarks(values []any) string {
	return strings.TrimSuffix(strings.Repeat("?,", len(values)), ",")
}
