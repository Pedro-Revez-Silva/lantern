package routes

import (
	"io"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const HistoryImportGroup = "history-import"

var historyImportTables = []store.Table{
	{Name: "history_import_previews", Columns: []string{"id", "profile_id", "snapshot", "digest", "state", "expires_at"}},
	{Name: "history_imports", Columns: []string{"preview_id", "profile_id", "imported_at", "summary"}},
	{Name: "history_import_entries", Columns: []string{"profile_id", "source_item", "source_key", "item_id", "source_last_played_at"}},
	{Name: "history_import_bindings", Columns: []string{"profile_id", "server_key", "source_key", "linked_at"}},
	{Name: "history_import_mappings", Columns: []string{"profile_id", "source_key", "source_item", "episode_id"}},
	{Name: "progress", Columns: []string{"profile_id", "item_id", "duration", "activity_order", "updated_at"}},
	{Name: "favorites", Columns: []string{"profile_id", "title_id"}},
	{Name: "titles", Columns: []string{"id", "kind", "external_ids", "age_rating", "duration"}},
	{Name: "title_metadata", Columns: []string{"title_id", "kind", "provider_id"}},
	{Name: "title_seasons", Columns: []string{"title_id", "number", "loaded"}},
	{Name: "episodes", Columns: []string{"id", "title_id", "season", "number"}},
	{Name: "files", Columns: []string{"id", "title_id", "episode_id", "duration", "present"}},
	{Name: "combined_episode_sets", Columns: []string{"id", "file_id", "timeline"}},
	{Name: "episode_file_segments", Columns: []string{"set_id", "episode_id", "first_frame", "end_frame"}},
	{Name: "episode_part_sets", Columns: []string{"episode_id", "timeline"}},
}

var historyImportRef = regexp.MustCompile(`^[a-f0-9]{24}[pf]$`)

var historyNewUpload = historyStrictCheck(
	arrField("sourceUser", api.Text(api.Trim, historyTextLength(1, 100))),
	arrOptional("snapshot", historyAnyValue),
)

var historyDecisionsInput = historyStrictCheck(
	arrField("digest", api.Text(api.Matches(bindingDigest))),
	arrField("mappings", arrArray(historyStrictCheck(
		arrField("ref", api.Text(api.Matches(historyImportRef))),
		arrField("episodeId", api.Nullable(api.Text(historyTextLength(1, 64)))),
	), historyMaxItems)),
	arrField("overrides", arrArray(api.Text(api.Matches(historyImportRef)), historyMaxItems*2)),
)

var historyCommitInput = historyStrictCheck(
	arrField("digest", api.Text(api.Matches(bindingDigest))),
	arrField("confirmBinding", api.Boolean()),
)

func historyAnyValue(value any) (any, bool) { return value, true }

func historyTextLength(minimum, maximum int) api.TextRule {
	return func(text string) (string, bool) {
		length := jsstring.Length(text)
		return text, length >= minimum && length <= maximum
	}
}

func historyImportRoutes() []api.Route {
	root := api.Route{Group: HistoryImportGroup, Method: "*", Path: HistoryImportGroup, Tables: historyImportTables,
		Handle: historyImportDispatch, NotReady: "history import awaits independent review"}
	children := root
	children.Path += "/...rest"
	return []api.Route{root, children}
}

func readHistoryBody(r *api.Request, maximum int64, check api.Check) (any, error) {
	if r.HTTP.ContentLength > maximum {
		return nil, api.Fail(413, "This upload is too large.")
	}
	value := any(jsjson.NewObject())
	if r.HTTP.Body != nil {
		body, err := io.ReadAll(io.LimitReader(r.HTTP.Body, maximum+1))
		if err != nil {
			return nil, err
		}
		if int64(len(body)) > maximum {
			return nil, api.Fail(413, "This upload is too large.")
		}
		if !utf8.Valid(body) {
			return nil, api.Fail(400, "The upload is not valid UTF-8 JSON.")
		}
		if text := jsstring.DecodeStrippingBOM(body); text != "" {
			value, err = jsjson.Parse(text)
			if err != nil {
				return nil, api.Fail(400, "The upload is not valid JSON.")
			}
		}
	}
	if check != nil {
		var valid bool
		value, valid = check(value)
		if !valid {
			return nil, api.Fail(400, "Check the fields and try again.")
		}
	}
	return value, nil
}

func historyImportDispatch(r *api.Request) (api.Response, error) {
	method := r.HTTP.Method
	if method != http.MethodGet {
		if err := historyImportFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(path, "/")
	switch {
	case len(parts) == 1 && method == http.MethodGet:
		return historyImportOverview(r)
	case len(parts) == 2 && parts[1] == "previews" && method == http.MethodPost:
		input, err := readHistoryBody(r, 4*1024*1024, historyNewUpload)
		if err != nil {
			return api.Response{}, err
		}
		return createHistoryPreview(r, arrText(input, "sourceUser"), arrValue(input, "snapshot"))
	case len(parts) == 3 && parts[1] == "previews" && jobID.MatchString(parts[2]) && method == http.MethodGet:
		return getHistoryPreview(r, parts[2])
	case len(parts) == 4 && parts[1] == "previews" && jobID.MatchString(parts[2]) && method == http.MethodPost:
		return historyPreviewAction(r, parts[2], parts[3])
	case len(parts) == 4 && parts[1] == "sources" && bindingDigest.MatchString(parts[2]) && parts[3] == "unlink" && method == http.MethodPost:
		if _, err := readHistoryBody(r, api.MaxBodyBytes, nil); err != nil {
			return api.Response{}, err
		}
		return unlinkHistorySource(r, parts[2])
	}
	return api.Response{}, api.Fail(404, "Unknown history import endpoint.")
}

func historyPreviewAction(r *api.Request, id, action string) (api.Response, error) {
	switch action {
	case "decisions":
		input, err := readHistoryBody(r, 512*1024, historyDecisionsInput)
		if err != nil {
			return api.Response{}, err
		}
		return decideHistoryPreview(r, id, input)
	case "commit":
		input, err := readHistoryBody(r, api.MaxBodyBytes, historyCommitInput)
		if err != nil {
			return api.Response{}, err
		}
		return commitHistoryPreview(r, id, input)
	case "discard":
		if _, err := readHistoryBody(r, api.MaxBodyBytes, nil); err != nil {
			return api.Response{}, err
		}
		return discardHistoryPreview(r, id)
	}
	return api.Response{}, api.Fail(404, "Unknown history import endpoint.")
}
