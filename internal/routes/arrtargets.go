package routes

import (
	"cmp"
	"context"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
)

type arrRoutes struct {
	kernel      *api.Kernel
	acquisition *acquisitionRoutes
	http        arrHTTP
	env         nodeenv.Options
	targets     []arrTarget
	problems    []arrProblem
}

func newArrRoutes(env nodeenv.Options) *arrRoutes {
	targets, problems := arrTargetConfiguration(env.ArrTargets)
	client := metadataHTTPClient(os.LookupEnv)
	client.Timeout = 15 * time.Second
	return &arrRoutes{http: arrHTTP{client}, env: env, targets: targets, problems: problems}
}

func (a *arrRoutes) scopeFacts() ([]media.Library, arrLibraryMapping) {
	libraries := a.env.Media.Resolve().Libraries
	pathMaps := a.env.ArrPathMaps
	if strings.TrimSpace(a.env.ArrTargets) == "" {
		pathMaps = ""
	}
	return libraries, arrPathMappings(pathMaps, a.targets, libraries)
}

type arrFormatScore struct {
	ID    float64 `json:"id"`
	Score float64 `json:"score"`
}

type arrQualityProfile struct {
	ID             float64          `json:"id"`
	Name           string           `json:"name"`
	UpgradeAllowed bool             `json:"upgradeAllowed"`
	AllowedHeights []float64        `json:"allowedHeights"`
	MinFormatScore float64          `json:"minFormatScore"`
	Formats        []arrFormatScore `json:"formats"`
}

type arrCustomFormat struct {
	ID                       float64 `json:"id"`
	Name                     string  `json:"name"`
	RequiresOriginalLanguage bool    `json:"requiresOriginalLanguage"`
}

type arrTargetFacts struct {
	AppName         string              `json:"appName"`
	Version         string              `json:"version"`
	QualityProfiles []arrQualityProfile `json:"qualityProfiles"`
	RootFolders     []arrObservedRoot   `json:"rootFolders"`
	Tags            []any               `json:"tags"`
	CustomFormats   []arrCustomFormat   `json:"customFormats"`
}

type arrObservation struct {
	target           arrTarget
	facts            arrTargetFacts
	fingerprint      string
	profileLanguages map[float64]any
}

func arrProfileSummary(profile any) arrQualityProfile {
	out := arrQualityProfile{
		ID: arrNumber(profile, "id"), Name: arrText(profile, "name"), UpgradeAllowed: arrFlag(profile, "upgradeAllowed"),
		AllowedHeights: []float64{}, MinFormatScore: arrNumber(profile, "minFormatScore"), Formats: []arrFormatScore{},
	}
	var visit func(any, bool)
	visit = func(item any, inherited bool) {
		allowed := inherited || arrFlag(item, "allowed")
		children := arrList(item, "items")
		if len(children) != 0 {
			for _, child := range children {
				visit(child, allowed)
			}
		} else if allowed {
			out.AllowedHeights = append(out.AllowedHeights, arrNumber(arrValue(item, "quality"), "resolution"))
		}
	}
	for _, item := range arrList(profile, "items") {
		visit(item, false)
	}
	slices.Sort(out.AllowedHeights)
	out.AllowedHeights = slices.Compact(out.AllowedHeights)
	for _, format := range arrList(profile, "formatItems") {
		out.Formats = append(out.Formats, arrFormatScore{arrNumber(format, "format"), arrNumber(format, "score")})
	}
	slices.SortStableFunc(out.Formats, func(a, b arrFormatScore) int { return cmp.Compare(a.ID, b.ID) })
	return out
}

func arrRequiresOriginalLanguage(format any) bool {
	var languages []any
	for _, spec := range arrList(format, "specifications") {
		if arrText(spec, "implementation") == "LanguageSpecification" {
			languages = append(languages, spec)
		}
	}
	for _, spec := range languages {
		field := func(name string) any {
			for _, entry := range arrList(spec, "fields") {
				if strings.EqualFold(arrText(entry, "name"), name) {
					return arrValue(entry, "value")
				}
			}
			return nil
		}
		if api.Number(field("value")) == -2 && !arrFlag(spec, "negate") && field("exceptLanguage") != true &&
			(arrFlag(spec, "required") || len(languages) == 1) {
			return true
		}
	}
	return false
}

func (a *arrRoutes) observe(ctx context.Context, target arrTarget) (arrObservation, error) {
	out := arrObservation{target: target, profileLanguages: map[float64]any{}}
	status, err := a.http.read(ctx, target, "system/status", arrSystemStatus)
	if err != nil {
		return out, err
	}
	if arrText(status, "appName") != target.name() {
		return out, api.Fail(409, fmt.Sprintf("This address does not answer as %s.", target.name()))
	}
	parts := strings.Split(arrText(status, "version"), ".")
	if target.app == "sonarr" && parts[0] != "4" {
		return out, api.Fail(409, "This Sonarr version is not supported. Lantern supports Sonarr 4.x.")
	}
	if target.app == "radarr" && api.Number(parts[0]) != 7 &&
		!(api.Number(parts[0]) == 6 && len(parts) > 1 && api.Number(parts[1]) >= 4) {
		return out, api.Fail(409, "This Radarr version is not supported. Lantern supports Radarr 6.4 to 7.x.")
	}
	requests := []struct {
		path  string
		check api.Check
	}{
		{"qualityprofile", arrQualityProfiles}, {"rootfolder", arrRootFolders},
		{"tag", arrTags}, {"customformat", arrCustomFormats},
	}
	results := make([][]any, len(requests))
	failures := make(chan error, len(requests))
	var pending sync.WaitGroup
	for i, request := range requests {
		pending.Go(func() {
			value, err := a.http.read(ctx, target, request.path, request.check)
			if err != nil {
				failures <- err
				return
			}
			results[i] = value.([]any)
		})
	}
	pending.Wait()
	select {
	case err := <-failures:
		return out, err
	default:
	}
	facts := arrTargetFacts{
		AppName: target.name(), Version: strings.Join(parts[:min(2, len(parts))], "."),
		QualityProfiles: []arrQualityProfile{}, RootFolders: []arrObservedRoot{},
		Tags: results[2], CustomFormats: []arrCustomFormat{},
	}
	sortID := func(records []any) {
		slices.SortStableFunc(records, func(a, b any) int { return cmp.Compare(arrNumber(a, "id"), arrNumber(b, "id")) })
	}
	for _, records := range results {
		sortID(records)
	}
	profileRows, rootRows, tagRows, formatRows := [][]any{}, [][]any{}, [][]any{}, [][]any{}
	for _, raw := range results[0] {
		profile := arrProfileSummary(raw)
		facts.QualityProfiles = append(facts.QualityProfiles, profile)
		language := arrValue(arrValue(raw, "language"), "id")
		if _, seen := out.profileLanguages[profile.ID]; !seen {
			out.profileLanguages[profile.ID] = language
		}
		row := []any{profile.ID, profile.Name, profile.UpgradeAllowed, arrValue(raw, "cutoff"), profile.MinFormatScore, arrNumber(raw, "cutoffFormatScore")}
		if target.app == "radarr" {
			row = append(row, language)
		}
		scoreRows := [][]any{}
		for _, score := range arrList(raw, "formatItems") {
			scoreRows = append(scoreRows, []any{arrNumber(score, "format"), arrNumber(score, "score")})
		}
		profileRows = append(profileRows, append(row, arrHash(arrList(raw, "items")), scoreRows))
	}
	libraries, mappings := a.scopeFacts()
	for _, raw := range results[1] {
		root := arrObserveRoot(libraries, mappings, target, raw)
		facts.RootFolders = append(facts.RootFolders, root)
		rootRows = append(rootRows, []any{root.ID, root.Path})
	}
	for _, raw := range results[2] {
		tagRows = append(tagRows, []any{arrNumber(raw, "id"), arrText(raw, "label")})
	}
	for _, raw := range results[3] {
		format := arrCustomFormat{arrNumber(raw, "id"), arrText(raw, "name"), arrRequiresOriginalLanguage(raw)}
		facts.CustomFormats = append(facts.CustomFormats, format)
		formatRows = append(formatRows, []any{format.ID, format.Name, arrHash(arrList(raw, "specifications"))})
	}
	namespace := "lantern-arr-observation-v1"
	if target.app == "sonarr" {
		namespace = "lantern-arr-series-observation-v1"
	}
	out.facts = facts
	out.fingerprint = arrRevision(namespace, target.name(), arrText(status, "instanceName"), arrText(status, "urlBase"), parts[0], profileRows, rootRows, tagRows, formatRows)
	return out, nil
}

func saveArrObservation(w *api.Writing, observation arrObservation) error {
	facts, err := jsjson.Marshal(observation.facts)
	if err != nil {
		return err
	}
	target := observation.target
	args := []any{target.id, target.revision, observation.fingerprint, observation.facts.Version, string(facts), w.Profile.ID, w.Now()}
	if target.app == "sonarr" {
		_, err = w.Exec(`INSERT INTO arr_series_targets (id,config_revision,fingerprint,version,facts,verified_by,verified_at)
			VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET config_revision=excluded.config_revision,
			fingerprint=excluded.fingerprint,version=excluded.version,facts=excluded.facts,verified_by=excluded.verified_by,verified_at=excluded.verified_at`, args...)
		return err
	}
	_, err = w.Exec(`INSERT INTO arr_targets (id,app,config_revision,fingerprint,version,facts,verified_by,verified_at)
		VALUES (?,'radarr',?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET app=excluded.app,config_revision=excluded.config_revision,
		fingerprint=excluded.fingerprint,version=excluded.version,facts=excluded.facts,verified_by=excluded.verified_by,verified_at=excluded.verified_at`, args...)
	return err
}
