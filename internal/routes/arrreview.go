package routes

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

var (
	arrInputInt    = api.Integer(0, 2147483647)
	arrDigestInput = api.Text(api.Matches(regexp.MustCompile(`^[a-f0-9]{32}$`)))
	arrAcknowledge = func(value any) (any, bool) { return value, value == true }
)

func arrStrict(fields ...api.Field) api.Check {
	return func(value any) (any, bool) {
		parsed, err := api.StrictShape(value, fields...)
		return parsed, err == nil
	}
}

func arrAudioInput(series bool) api.Check {
	format := arrStrict(arrField("customFormatId", arrInputInt))
	return arrStrict(arrOptional("original", func(value any) (any, bool) {
		if parsed, ok := format(value); ok || series {
			return parsed, ok
		}
		return arrStrict(arrField("profileLanguage", api.OneOf("original")))(value)
	}))
}

func arrTranslationInput(series bool) api.Check {
	kind := "movie"
	if series {
		kind = "series"
	}
	fields := []api.Field{
		arrField("targetId", api.Text(api.Matches(arrTargetID))), arrField("kind", api.OneOf(kind)),
		arrField("tier", api.OneOf("standard")), arrField("qualityProfileId", arrInputInt),
		arrField("rootFolderPath", arrRequiredPath), arrField("tags", arrArray(arrInputInt, 20)),
	}
	if series {
		fields = append(fields, arrField("seasonFolder", arrBool), arrField("searchMissing", arrBool))
	} else {
		fields = append(fields, arrField("minimumAvailability", api.OneOf("announced", "inCinemas", "released")), arrField("searchOnAdd", arrBool))
	}
	return arrStrict(append(fields, arrField("audio", arrAudioInput(series)))...)
}

func arrReviewInput(raw any, confirm bool) (*jsjson.Object, bool, error) {
	series := arrText(arrValue(raw, "translation"), "kind") == "series"
	fields := []api.Field{arrField("translation", arrTranslationInput(series))}
	if confirm {
		fields = append(fields, arrField("digest", arrDigestInput), arrField("acknowledge", arrAcknowledge))
		if !series {
			fields = append(fields, arrOptional("acknowledgeUpgradeReplacement", arrBool))
		}
	}
	body, err := api.StrictShape(raw, fields...)
	if err != nil {
		return nil, series, api.Fail(400, "This request is not valid.")
	}
	return body, series, nil
}

func arrNormalizeTranslation(raw *jsjson.Object) *jsjson.Object {
	translation := jsjson.NewObject()
	for _, key := range []string{"targetId", "kind", "tier", "qualityProfileId", "rootFolderPath"} {
		translation.Set(key, arrValue(raw, key))
	}
	numbers := arrSortedNumbers(arrList(raw, "tags"))
	normalized := make([]any, len(numbers))
	for i, tag := range numbers {
		normalized[i] = tag
	}
	translation.Set("tags", normalized)
	if arrText(raw, "kind") == "series" {
		translation.Set("seasonFolder", arrValue(raw, "seasonFolder"))
		translation.Set("searchMissing", arrValue(raw, "searchMissing"))
	} else {
		translation.Set("minimumAvailability", arrValue(raw, "minimumAvailability"))
		translation.Set("searchOnAdd", arrValue(raw, "searchOnAdd"))
	}
	translation.Set("audio", arrValue(raw, "audio"))
	return translation
}

type arrTranslationReview struct {
	Digest                         string                `json:"digest"`
	Translation                    *jsjson.Object        `json:"translation"`
	QualityProfileName             string                `json:"qualityProfileName"`
	UpgradeAllowed                 jsjson.Optional[bool] `json:"upgradeAllowed"`
	RequiresUpgradeAcknowledgement jsjson.Optional[bool] `json:"requiresUpgradeAcknowledgement"`
	Semantics                      []string              `json:"semantics"`
	root                           arrObservedRoot
	profile                        arrQualityProfile
}

func (r arrTranslationReview) stored() (string, error) {
	obj := jsjson.NewObject()
	jsjson.Spread(obj, r.Translation)
	obj.Set("root", r.root)
	obj.Set("profile", r.profile)
	data, err := jsjson.Marshal(obj)
	return string(data), err
}

func (a *arrRoutes) reviewTranslation(observation arrObservation, raw *jsjson.Object) (arrTranslationReview, error) {
	out := arrTranslationReview{Translation: arrNormalizeTranslation(raw)}
	target, facts := observation.target, observation.facts
	series := target.app == "sonarr"
	app, item, unit, items := target.name(), "film", "film", "films"
	namespace := "lantern-arr-route-v1"
	if series {
		item, unit, items = "series", "episode", "series"
		namespace = "lantern-arr-series-route-v1"
	}
	profileIndex := slices.IndexFunc(facts.QualityProfiles, func(profile arrQualityProfile) bool {
		return profile.ID == arrNumber(out.Translation, "qualityProfileId")
	})
	if profileIndex < 0 {
		return out, api.Fail(409, fmt.Sprintf("This quality profile does not exist in %s.", app))
	}
	profile := facts.QualityProfiles[profileIndex]
	rootIndex := slices.IndexFunc(facts.RootFolders, func(root arrObservedRoot) bool {
		return root.Path == arrText(out.Translation, "rootFolderPath")
	})
	if rootIndex < 0 {
		return out, api.Fail(409, fmt.Sprintf("This root folder does not exist in %s.", app))
	}
	root := facts.RootFolders[rootIndex]
	libraries, mappings := a.scopeFacts()
	if err := mappings.problem(target.id); err != "" {
		return out, api.Fail(409, "Path mappings for this target are invalid: "+err)
	}
	if profile.UpgradeAllowed {
		return out, api.Fail(409, fmt.Sprintf("Quality profile “%s” allows upgrades. %s would replace a routed %s’s file and delete the earlier one, and Lantern keeps versions and watching positions per file path, so routed %s need a quality profile without upgrades. Choose or create one in %s; Lantern does not change %s.", profile.Name, app, unit, items, app, app))
	}
	if root.LibraryID == nil {
		return out, api.Fail(409, fmt.Sprintf("This %s root folder is not the same folder as a Lantern %s library, so Lantern could not verify imported files.", app, item))
	}
	library := arrLibrary(libraries, *root.LibraryID)
	for i, other := range facts.RootFolders {
		if i != rootIndex && other.LibraryID != nil && *other.LibraryID == *root.LibraryID {
			return out, api.Fail(409, fmt.Sprintf("Two %s root folders resolve to the same Lantern library “%s”. Map each library from exactly one %s root folder before routing %s to %s.", app, library.Name, app, items, app))
		}
	}
	tagNames := []string{}
	for _, id := range arrList(out.Translation, "tags") {
		index := slices.IndexFunc(facts.Tags, func(tag any) bool { return arrValue(tag, "id") == id })
		if index < 0 {
			return out, api.Fail(409, fmt.Sprintf("A chosen tag does not exist in %s.", app))
		}
		tagNames = append(tagNames, "“"+arrText(facts.Tags[index], "label")+"”")
	}
	tags := ", with no tags"
	if len(tagNames) > 0 {
		tags = ", tagged " + strings.Join(tagNames, ", ")
	}
	out.root, out.profile, out.QualityProfileName = root, profile, profile.Name
	rootIdentity := []any{root.LibraryID, root.Device, root.Inode}
	var mappingSentence string
	if mapping, ok := root.Mapping.Get(); ok {
		rootIdentity = append(rootIdentity, mapping.Revision)
		mappingSentence = fmt.Sprintf("Lantern reads %s’s root folder “%s” through an explicit path mapping as its own “%s” library folder. %s is always sent its own path; Lantern only maps file locations it then checks itself.", app, root.Path, library.Name, app)
	}
	out.Digest = arrRevision(namespace, target.revision, observation.fingerprint, out.Translation, rootIdentity, profile)
	audio, err := arrAudioSemantics(observation, profile, arrValue(arrValue(out.Translation, "audio"), "original"))
	if err != nil {
		return out, err
	}
	if series {
		out.Semantics = arrSeriesSemantics(out.Translation, profile.Name, library.Name, tags, mappingSentence, audio)
	} else {
		out.UpgradeAllowed, out.RequiresUpgradeAcknowledgement = jsjson.Some(false), jsjson.Some(false)
		out.Semantics = arrMovieSemantics(out.Translation, profile.Name, library.Name, tags, mappingSentence, audio)
	}
	return out, nil
}

func arrAudioSemantics(observation arrObservation, profile arrQualityProfile, original any) (string, error) {
	app, item, items := observation.target.name(), "film", "Films"
	if observation.target.app == "sonarr" {
		item, items = "series", "Series"
	}
	if original == nil {
		return fmt.Sprintf("%s that need their original-language audio are not sent to %s.", items, app), nil
	}
	if arrText(original, "profileLanguage") == "original" {
		switch language := observation.profileLanguages[profile.ID]; language {
		case nil:
			return "", api.Fail(409, fmt.Sprintf("Radarr did not report a language for quality profile “%s”, so it cannot guarantee original-language audio.", profile.Name))
		case float64(-1):
			return "", api.Fail(409, fmt.Sprintf("Quality profile “%s” accepts releases in any language, so it cannot guarantee original-language audio.", profile.Name))
		case float64(-2):
			return fmt.Sprintf("Original-language audio is required through quality profile “%s”, whose language is Radarr’s “Original”: Radarr permanently rejects every release it does not parse as the film’s original language according to its own metadata, and no custom format score can override that rejection. Lantern also checks the imported file’s audio.", profile.Name), nil
		default:
			return "", api.Fail(409, fmt.Sprintf("Quality profile “%s” asks Radarr for one fixed language (Radarr language %s), not each film’s own original language, so it cannot guarantee original-language audio.", profile.Name, api.JSString(language)))
		}
	}
	id := arrNumber(original, "customFormatId")
	index := slices.IndexFunc(observation.facts.CustomFormats, func(format arrCustomFormat) bool { return format.ID == id })
	if index < 0 {
		return "", api.Fail(409, fmt.Sprintf("The custom format chosen for original-language audio does not exist in %s.", app))
	}
	format := observation.facts.CustomFormats[index]
	if !format.RequiresOriginalLanguage {
		return "", api.Fail(409, fmt.Sprintf("Custom format “%s” does not require %s’s “Original” language (a required, not negated Language condition without “except”), so it cannot guarantee original-language audio.", format.Name, app))
	}
	var score, others float64
	i := slices.IndexFunc(profile.Formats, func(f arrFormatScore) bool { return f.ID == id })
	if i >= 0 {
		score = profile.Formats[i].Score
	}
	for _, format := range profile.Formats {
		if format.ID != id && format.Score > 0 {
			others += format.Score
		}
	}
	if score <= 0 || others >= profile.MinFormatScore || score+others < profile.MinFormatScore {
		return "", api.Fail(409, fmt.Sprintf("Quality profile “%s” can accept releases without custom format “%s” (its score %s, other positive scores %s, profile minimum %s), so it cannot guarantee original-language audio.", profile.Name, format.Name, api.JSString(score), api.JSString(others), api.JSString(profile.MinFormatScore)))
	}
	return fmt.Sprintf("Original-language audio is required through custom format “%s”: %s accepts only releases it parses as the %s’s original language according to its own metadata, and quality profile “%s” cannot reach its minimum score %s without that format. Lantern also checks the imported file’s audio.", format.Name, app, item, profile.Name, api.JSString(profile.MinFormatScore)), nil
}

func arrMovieSemantics(translation *jsjson.Object, profile, library, tags, mapping, audio string) []string {
	out := []string{fmt.Sprintf("Radarr adds approved films with quality profile “%s”, minimum availability “%s”, into the Radarr root folder that is Lantern’s “%s” library%s.", profile, arrText(translation, "minimumAvailability"), library, tags)}
	if mapping != "" {
		out = append(out, mapping)
	}
	search := "Lantern adds films monitored without asking Radarr to search; Radarr’s own schedule decides when to look."
	if arrFlag(translation, "searchOnAdd") {
		search = "Radarr searches once when Lantern adds a film. Lantern never asks Radarr to search again."
	}
	return append(out, search,
		fmt.Sprintf("Quality profile “%s” does not allow upgrades, so Radarr keeps the first file it imports. If a file is still replaced under exactly the same name (for example by a manual action in Radarr), Lantern checks the new bytes again before counting the request as fulfilled, but its library keeps versions per file path, so it treats that replacement as the same version and any saved position stays with it.", profile),
		"Films Radarr already has are adopted as they are: Lantern does not change their monitoring, quality profile, folder or tags, and does not ask Radarr to search for them.",
		"Withdrawn or declined requests leave Radarr and its files unchanged.",
		"A film becomes available only after Lantern finds the file in its own library folder, reads it and checks the title’s resolution and audio policy.",
		"Films that need Portugal Portuguese audio are not sent to Radarr: its language conditions cannot prove the explicit Portugal Portuguese evidence that policy requires.",
		audio,
		fmt.Sprintf("Films whose resolution policy quality profile “%s” cannot guarantee are not sent to Radarr.", profile),
	)
}

func arrSeriesSemantics(translation *jsjson.Object, profile, library, tags, mapping, audio string) []string {
	folders := ", without season folders"
	if arrFlag(translation, "seasonFolder") {
		folders = ", with season folders"
	}
	out := []string{fmt.Sprintf("Sonarr adds approved series as standard series with quality profile “%s”, into the Sonarr root folder that is Lantern’s “%s” library%s%s.", profile, library, folders, tags)}
	if mapping != "" {
		out = append(out, mapping)
	}
	search := "Lantern does not ask Sonarr to search; Sonarr’s own schedule finds new releases of monitored episodes."
	if arrFlag(translation, "searchMissing") {
		search = "Lantern asks Sonarr once to search for the exact requested episodes that have aired and have no file or download. Lantern never asks Sonarr to search the whole series or again."
	}
	return append(out,
		"Lantern sends only requests for specific seasons. A whole-series request, specials (season 0) and anime, daily or differently numbered series are not sent to Sonarr.",
		"A new series is added with every season unmonitored, new seasons unmonitored and no search. Lantern then monitors only the exact episodes of the requested seasons whose TVDB identities match Lantern’s own episodes, and never other seasons, specials or episodes Lantern does not list.",
		search,
		fmt.Sprintf("Quality profile “%s” does not allow upgrades, so Sonarr keeps the first file it imports for each episode. If a file is still replaced under exactly the same name, Lantern checks the new bytes again before counting the request as fulfilled, but its library keeps versions per file path, so any saved position stays with it.", profile),
		"Series Sonarr already has are adopted as they are: Lantern does not change their quality profile, folder, tags, series monitoring or other seasons, and adopts their existing files and downloads without searching.",
		"Withdrawn or declined requests leave Sonarr and its files unchanged.",
		"A requested season becomes available only after Lantern finds every one of its episodes in its own library folder, reads each file and checks the series’ resolution and audio policy.",
		"Series that need Portugal Portuguese audio are not sent to Sonarr: its language conditions cannot prove the explicit Portugal Portuguese evidence that policy requires.",
		audio,
		fmt.Sprintf("Series whose resolution policy quality profile “%s” cannot guarantee are not sent to Sonarr.", profile),
	)
}
