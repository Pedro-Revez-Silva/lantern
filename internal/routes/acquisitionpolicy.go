package routes

import (
	"net/http"
	"regexp"
	"slices"
	"strings"
	"unicode"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/vod"
)

func acquisitionName(value string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, jsunicode.ToLower(strings.Map(func(r rune) rune {
		if unicode.IsMark(r) {
			return -1
		}
		return r
	}, jsunicode.NFKD(value))))
}

func acquisitionFamily(title, metadata media.Row) (bool, bool, error) {
	if scanText(title, "kind") != "movie" {
		return false, false, nil
	}
	var original string
	if metadata != nil {
		details, err := jsjson.Parse(scanText(metadata, "details"))
		if err != nil {
			return false, false, api.ErrUnproven
		}
		original, _ = vod.Optional(details, "originalName").(string)
	}
	names := []string{"samplefamilyfilm", "samplefamilyfilm2", "samplefamilyfilm3", "samplefamilyfilm4", "samplefamilyfilm5", "samplefamilyfilm6", "samplefamilyfilm7"}
	if slices.Contains(names, acquisitionName(scanText(title, "name"))) || slices.Contains(names, acquisitionName(original)) {
		return true, true, nil
	}
	if !title["age_rating"].IsNull() {
		return api.Number(title["age_rating"].JS()) < 12, false, nil
	}
	raw, err := jsjson.Parse(scanText(title, "genres"))
	if err != nil {
		return false, false, api.ErrUnproven
	}
	genres, ok := raw.([]any)
	if !ok {
		return false, false, api.ErrUnproven
	}
	for _, genre := range genres {
		name, ok := genre.(string)
		if !ok {
			return false, false, api.ErrUnproven
		}
		if strings.EqualFold(name, "family") || strings.EqualFold(name, "animation") {
			return true, false, nil
		}
	}
	return false, false, nil
}

func acquisitionTitle(s *api.Scope, id string) (media.Row, string, error) {
	title, err := s.TitleRow(id)
	if err != nil {
		return nil, "", err
	}
	row, err := firstRow(s, "SELECT t.*,m.details metadata_details FROM titles t LEFT JOIN title_metadata m ON m.title_id=t.id WHERE t.id=?", title.ID)
	if err != nil || row == nil {
		return row, "", err
	}
	if row["metadata_details"].IsNull() {
		return row, "", nil
	}
	details, err := jsjson.Parse(scanText(row, "metadata_details"))
	if err != nil {
		return nil, "", api.ErrUnproven
	}
	name, _ := vod.Optional(details, "originalName").(string)
	return row, name, nil
}

func acquisitionPolicyObject(policy downloadJobPolicy, signature string) *jsjson.Object {
	result := jsjson.NewObject()
	result.Set("mode", policy.Mode)
	result.Set("audio", policy.Audio)
	result.Set("originalLanguage", policy.OriginalLanguage)
	result.Set("minHeight", policy.MinHeight)
	result.Set("maxHeight", policy.MaxHeight)
	result.Set("reasons", policy.Reasons)
	result.Set("note", policy.Note)
	if policy.Matching != "" {
		result.Set("matchingSignature", policy.Matching)
	}
	if signature != "" {
		result.Set("signature", signature)
	}
	return result
}

var acquisitionLanguage = regexp.MustCompile(`^(?:[a-z]{2}|)$`)

func updateAcquisitionPolicy(r *api.Request) (api.Response, error) {
	if err := r.Read((*api.Scope).RequireAcquisitionAdministrator); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, false, []api.Field{
		{Name: "audioMode", Check: api.OneOf("auto", "pt-PT")},
		{Name: "originalLanguage", Check: api.Text()},
		{Name: "minHeight", Check: api.Integer(0, 4320)},
		{Name: "maxHeight", Check: api.Nullable(api.Integer(1, 4320))},
		{Name: "note", Check: api.Text(api.Trim, api.Length(0, 1000))},
	})
	if err != nil {
		return api.Response{}, err
	}
	language := jsunicode.ToLower(jsstring.Trim(input.text("originalLanguage")))
	if !acquisitionLanguage.MatchString(language) {
		return api.Response{}, api.Fail(http.StatusBadRequest, "Check the fields and try again.")
	}
	lo, _ := input.Get("minHeight")
	hi, _ := input.Get("maxHeight")
	id := r.Param("title")
	err = r.Write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		title, err := w.TitleRow(id)
		if err != nil {
			return err
		}
		if hi != nil && api.Number(hi) < api.Number(lo) {
			return api.Fail(400, "Maximum resolution must not be below the minimum.")
		}
		_, err = w.Exec(`INSERT INTO acquisition_policies (title_id,audio_mode,original_language,min_height,max_height,note) VALUES (?,?,?,?,?,?)
			ON CONFLICT(title_id) DO UPDATE SET audio_mode=excluded.audio_mode,original_language=excluded.original_language,min_height=excluded.min_height,max_height=excluded.max_height,note=excluded.note`,
			title.ID, input.text("audioMode"), language, lo, hi, input.text("note"))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var result *jsjson.Object
	err = r.Read(func(s *api.Scope) error {
		title, _, err := acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		policy, signature, err := downloadPolicyFor(s, title)
		result = acquisitionPolicyObject(policy, signature)
		return err
	})
	return api.JSON(result), err
}
