package routes

import (
	"fmt"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

var migrationMatches = []string{"exact", "grouped", "review", "conflict", "unmatched", "changed", "unavailable", "outside"}
var migrationOutcomes = []string{"pending", "applied", "source-changed", "skipped", "failed"}

type migrationConfigView struct {
	State     string                                        `json:"state"`
	Libraries jsjson.Optional[[]migrationConfiguredLibrary] `json:"libraries"`
	Problem   jsjson.Optional[string]                       `json:"problem"`
}
type migrationConfiguredLibrary struct {
	Library string                `json:"library"`
	Name    string                `json:"name"`
	Kind    string                `json:"kind"`
	Online  jsjson.Optional[bool] `json:"online"`
}

func (h *jellyfinMigration) configView(q media.DB) (migrationConfigView, jellyfinMetadataConfig) {
	if !h.source.configured() {
		return migrationConfigView{State: "off"}, jellyfinMetadataConfig{}
	}
	c, err := h.source.configuration(q, h.media)
	if err != nil {
		return migrationConfigView{State: "invalid", Problem: jsjson.Some(sourceMessage(err, jellyfinMetadataUnreachable))}, jellyfinMetadataConfig{}
	}
	libraries := make([]migrationConfiguredLibrary, 0, len(c.mappings))
	for _, mapping := range c.mappings {
		libraries = append(libraries, migrationConfiguredLibrary{mapping.library.ID, mapping.library.Name, mapping.library.Kind, jsjson.Some(mapping.online)})
	}
	return migrationConfigView{State: "ready", Libraries: jsjson.Some(libraries)}, c
}

func migrationReviewedUsers(q recordingQueries, id string) ([]migrationReviewedUser, error) {
	rows, err := scanRows(q, "SELECT * FROM jellyfin_migration_users WHERE migration_id=? ORDER BY name,ref", id)
	if err != nil {
		return nil, err
	}
	out := make([]migrationReviewedUser, 0, len(rows))
	for _, row := range rows {
		raw, err := jsjson.Parse(scanText(row, "decision"))
		if err != nil {
			return nil, err
		}
		out = append(out, migrationReviewedUser{row, migrationDecision(raw)})
	}
	return out, nil
}

type migrationUserView struct {
	Ref                 string                     `json:"ref"`
	Name                string                     `json:"name"`
	Administrator       bool                       `json:"administrator"`
	Disabled            bool                       `json:"disabled"`
	HasPassword         bool                       `json:"hasPassword"`
	AgeLimit            *int64                     `json:"ageLimit"`
	RatingLevel         any                        `json:"ratingLevel"`
	AgeTranslation      migrationRatingTranslation `json:"ageTranslation"`
	RestrictedLibraries bool                       `json:"restrictedLibraries"`
	LibraryScope        *migrationLibraryScope     `json:"libraryScope"`
	LastActivity        any                        `json:"lastActivityAt"`
	StateEntries        int                        `json:"stateEntries"`
	Decision            *jsjson.Object             `json:"decision"`
	Target              *migrationUserTarget       `json:"target"`
	Warnings            []string                   `json:"warnings"`
	Problem             any                        `json:"problem"`
	Outcome             string                     `json:"outcome"`
	Activation          string                     `json:"activation"`
	ActivationWaiting   bool                       `json:"activationWaiting"`
	Policy              any                        `json:"policy"`
	Consent             *migrationConsent          `json:"consent"`
}

const migrationWaiting = "v.state IN ('pending','needs-password') AND a.password=v.sentinel"

func migrationUserViews(q recordingQueries, run media.Row, users []migrationReviewedUser, mappings []jellyfinMetadataMapping) ([]migrationUserView, error) {
	out := make([]migrationUserView, 0, len(users))
	id, server := scanText(run, "id"), scanText(run, "server_id")
	for _, u := range users {
		check, err := migrationCheckUser(q, run, u, users, mappings)
		if err != nil {
			return nil, err
		}
		row := u.row
		source := scanText(row, "source_user_id")
		activation, err := migrationFirstRow(q, `SELECT v.state,(`+migrationWaiting+`) waiting FROM jellyfin_migration_activations v
			JOIN accounts a ON a.id=v.account_id WHERE v.server_id=? AND v.source_user_id=?`, server, source)
		if err != nil {
			return nil, err
		}
		state := "none"
		if activation != nil {
			state = scanText(activation, "state")
		}
		outcome := scanText(row, "outcome")
		if profile := scanText(row, "native_profile_id"); profile != "" {
			local, err := migrationLocalProfile(q, profile)
			if err != nil {
				return nil, err
			}
			if local != nil {
				check.target = &migrationUserTarget{&profile, scanText(local, "name"), scanText(local, "account_name")}
			}
		}
		if result := scanText(row, "library_outcome"); outcome == "applied" && result != "" {
			if check.scope == nil {
				check.scope = &migrationLibraryScope{Mode: "unrestricted", Libraries: []string{}, Narrowed: []migrationScopeNarrowing{}}
			}
			check.scope.Outcome = result
		}
		var states int
		if err := q.QueryRow("SELECT COUNT(*) FROM jellyfin_migration_user_items WHERE migration_id=? AND source_user_id=?", id, source).Scan(&states); err != nil {
			return nil, err
		}
		problem := row["outcome_reason"].JS()
		if scanText(run, "state") == "review" {
			problem = check.problem
		}
		policy, err := migrationUserPolicy(q, row, u.decision)
		if err != nil {
			return nil, err
		}
		out = append(out, migrationUserView{
			Ref: scanText(row, "ref"), Name: scanText(row, "name"), Administrator: row["administrator"].Truthy(),
			Disabled: row["disabled"].Truthy(), HasPassword: row["has_password"].Truthy(), AgeLimit: check.translation.Age,
			RatingLevel: row["max_rating"].JS(), AgeTranslation: check.translation, RestrictedLibraries: !row["all_libraries"].Truthy() || !row["policy_known"].Truthy(),
			LibraryScope: check.scope, LastActivity: row["last_activity_at"].JS(), StateEntries: states, Decision: u.decision.value,
			Target: check.target, Warnings: check.warnings, Problem: problem, Outcome: outcome, Activation: state,
			ActivationWaiting: activation["waiting"].Truthy(), Policy: policy, Consent: check.consent,
		})
	}
	return out, nil
}

type migrationPlanned struct {
	Details              int                                 `json:"details"`
	Artwork              int                                 `json:"artwork"`
	People               int                                 `json:"people"`
	ProviderIDs          int                                 `json:"providerIds"`
	Stills               int                                 `json:"stills"`
	SubtitlesLocal       int                                 `json:"subtitlesLocal"`
	SubtitlesCopy        int                                 `json:"subtitlesCopy"`
	SubtitlesUnsupported int                                 `json:"subtitlesUnsupported"`
	SubtitlesNative      int                                 `json:"subtitlesNative"`
	Viewing              int                                 `json:"viewing"`
	Favourites           int                                 `json:"favourites"`
	KeptNative           int                                 `json:"keptNative"`
	ConflictsState       int                                 `json:"conflictsState"`
	Classified           int                                 `json:"classified"`
	Declassified         jsjson.Optional[int]                `json:"declassified"`
	Taste                jsjson.Optional[migrationTastePlan] `json:"taste"`
}

type migrationReviewRating struct {
	Label  string `json:"label"`
	Reason string `json:"reason"`
	Titles int    `json:"titles"`
}

type migrationSummary struct {
	Matches               *jsjson.Object                           `json:"matches"`
	ByKind                *jsjson.Object                           `json:"byKind"`
	Planned               migrationPlanned                         `json:"planned"`
	Outcomes              *jsjson.Object                           `json:"outcomes"`
	Unclassified          []migrationReviewRating                  `json:"unclassifiedRatings"`
	ClassificationCountry jsjson.Optional[string]                  `json:"classificationCountry"`
	Withdrawn             jsjson.Optional[[]migrationReviewRating] `json:"withdrawnRatings"`
	Taste                 jsjson.Optional[*jsjson.Object]          `json:"taste"`
}

func migrationZeroCounts(fields []string) *jsjson.Object {
	counts := jsjson.NewObject()
	for _, field := range fields {
		counts.Set(field, 0)
	}
	return counts
}
func migrationAddCount(obj *jsjson.Object, key string, delta int) {
	value, _ := obj.Get(key)
	before, _ := value.(int)
	obj.Set(key, before+delta)
}
func migrationTasteCounts(q recordingQueries, id string) (*jsjson.Object, error) {
	out := migrationZeroCounts([]string{"pending", "applied", "already", "kept", "conflict", "skipped", "withdrawn"})
	rows, err := scanRows(q, "SELECT outcome,COUNT(*) n FROM jellyfin_migration_user_feedback WHERE migration_id=? GROUP BY outcome", id)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		out.Set(scanText(row, "outcome"), scanInt(row, "n"))
	}
	return out, nil
}

func migrationCountRating(list []migrationReviewRating, label, reason string) []migrationReviewRating {
	for i := range list {
		if list[i].Label == label {
			list[i].Titles++
			return list
		}
	}
	if len(list) < 50 {
		list = append(list, migrationReviewRating{label, reason, 1})
	}
	return list
}

func (h *jellyfinMigration) reviewSummary(q recordingQueries, run media.Row, config jellyfinMetadataConfig, options jellyfinMigrationOptions, users []migrationReviewedUser, summary *migrationSummary) error {
	id, server := scanText(run, "id"), scanText(run, "server_id")
	country := migrationClassCountry(h.country)
	withdrawn := []migrationReviewRating{}
	removals := 0
	if options.Classification {
		summary.ClassificationCountry = jsjson.Some(country)
	}
	items, err := scanRows(q, "SELECT * FROM jellyfin_migration_items WHERE migration_id=? AND match='exact' ORDER BY rowid", id)
	if err != nil {
		return err
	}
	planned := &summary.Planned
	for _, row := range items {
		item, err := stagedMigrationItem(scanText(row, "snapshot"))
		if err != nil {
			return err
		}
		if scanText(row, "kind") != "episode" {
			title, err := migrationFirstRow(q, "SELECT * FROM titles WHERE id=?", scanText(row, "title_id"))
			if err != nil {
				return err
			}
			if title == nil {
				continue
			}
			plan, err := planMigrationTitle(q, server, country, item, title, options, false)
			if err != nil {
				return err
			}
			planned.Details += flag(plan.details.Len() > 0)
			planned.Artwork += flag(plan.art.Len() > 0)
			planned.People += flag(plan.facts != nil)
			planned.ProviderIDs += flag(len(plan.providers) > 0 || plan.tmdb == "record")
			planned.KeptNative += flag(len(plan.kept) > 0)
			if rating := plan.classification; rating != nil {
				if rating.Age != nil {
					planned.Classified++
				} else {
					removals++
					reason := "missing"
					if rating.Reason != nil {
						reason = *rating.Reason
					}
					withdrawn = migrationCountRating(withdrawn, rating.Label, reason)
				}
			}
			if rating := plan.unclassified; rating != nil && rating.Reason != nil {
				summary.Unclassified = migrationCountRating(summary.Unclassified, rating.Label, *rating.Reason)
			}
		} else if options.Artwork && item.Poster != nil {
			prior, err := migrationFirstRow(q, "SELECT tag FROM jellyfin_migration_episode_art WHERE episode_id=?", scanText(row, "episode_id"))
			if err != nil {
				return err
			}
			planned.Stills += flag(scanText(prior, "tag") != *item.Poster)
		}
		mapping, ok := migrationSourceMapping(config, scanText(row, "library_id"))
		if file := scanText(row, "file_id"); options.Subtitles && ok && file != "" {
			for _, sub := range item.Subtitles {
				selectPlan, err := planMigrationSubtitle(q, mapping, file, sub, server, item.ID)
				if err != nil {
					return err
				}
				switch selectPlan.state {
				case "local":
					planned.SubtitlesLocal++
				case "copy":
					planned.SubtitlesCopy++
				case "native":
					planned.SubtitlesNative++
				case "unsupported":
					planned.SubtitlesUnsupported++
				}
			}
		}
	}
	if removals > 0 {
		planned.Declassified = jsjson.Some(removals)
		summary.Withdrawn = jsjson.Some(withdrawn)
	}
	for _, u := range users {
		if u.decision.Kind == "skip" {
			continue
		}
		source := scanText(u.row, "source_user_id")
		state, err := scanRows(q, `SELECT u.*,i.kind,i.title_id,i.episode_id FROM jellyfin_migration_user_items u
			JOIN jellyfin_migration_items i ON i.migration_id=u.migration_id AND i.item_id=u.item_id
			WHERE u.migration_id=? AND u.source_user_id=? AND i.match='exact'`, id, source)
		if err != nil {
			return err
		}
		for _, entry := range state {
			kind := scanText(entry, "kind")
			if options.Viewing && kind != "series" && (entry["played"].Truthy() || scanInt(entry, "position_ticks") > 0) {
				planned.Viewing++
				if u.decision.Kind == "profile" {
					item := scanText(entry, "episode_id")
					if item == "" {
						item = scanText(entry, "title_id")
					}
					native, err := sourceRowExists(q, `SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=? AND NOT EXISTS (
						SELECT 1 FROM jellyfin_migration_state s WHERE s.profile_id=p.profile_id AND s.item_id=p.item_id
						AND s.kind='progress' AND s.completed=p.completed AND ABS(s.position-p.position)<0.5)`, u.decision.Profile, item)
					if err != nil {
						return err
					}
					planned.ConflictsState += flag(native)
				}
			}
			if options.Favourites && kind != "episode" && entry["favorite"].Truthy() {
				contradicted := false
				if options.likes() {
					contradicted, err = sourceRowExists(q, `SELECT 1 FROM jellyfin_migration_user_feedback
						WHERE migration_id=? AND source_user_id=? AND item_id=? AND likes=0 AND favorite=1`, id, source, scanText(entry, "item_id"))
					if err != nil {
						return err
					}
				}
				planned.Favourites += flag(!contradicted)
			}
		}
	}
	if options.likes() {
		taste, err := plannedMigrationTaste(q, run, users)
		if err != nil {
			return err
		}
		planned.Taste = jsjson.Some(taste)
	}
	return nil
}

type migrationProgress struct {
	Done  int    `json:"done"`
	Total *int   `json:"total"`
	Label string `json:"label"`
}

func migrationProgressOf(q recordingQueries, run media.Row) (migrationProgress, error) {
	id, phase := scanText(run, "id"), scanText(run, "phase")
	out := migrationProgress{}
	count := func(query string, args ...any) (int, error) {
		var n int
		err := q.QueryRow(query, args...).Scan(&n)
		return n, err
	}
	switch phase {
	case "items":
		out.Label = "Reading the Jellyfin libraries"
		n, err := count("SELECT COUNT(*) FROM jellyfin_migration_items WHERE migration_id=?", id)
		out.Done = n
		return out, err
	case "state":
		out.Label = "Reading each person’s watched, resume and favourite state"
		c, err := jsjson.Parse(scanText(run, "cursor"))
		if err != nil {
			return out, err
		}
		n, err := count("SELECT COUNT(*) FROM jellyfin_migration_users WHERE migration_id=?", id)
		out.Done, out.Total = int(migrationCursorInt(c, "u")), &n
		return out, err
	case "finalize", "accounts":
		one := 1
		label := "Grouping series and checking conflicts"
		if phase == "accounts" {
			label = "Setting up people"
		}
		return migrationProgress{0, &one, label}, nil
	case "faces":
		out.Label = "Copying cast photos"
		n, err := count("SELECT COUNT(*) FROM jellyfin_migration_person_art WHERE server_id=?", scanText(run, "server_id"))
		out.Done = n
		return out, err
	case "taste":
		out.Label = "Applying likes and dislikes"
		counts, err := migrationTasteCounts(q, id)
		if err != nil {
			return out, err
		}
		var total int
		for _, key := range counts.Keys() {
			value, _ := counts.Get(key)
			n, _ := value.(int)
			total += n
			if key != "pending" {
				out.Done += n
			}
		}
		out.Total = &total
		return out, nil
	case "titles", "episodes", "viewing":
		table, filter := "jellyfin_migration_items", "AND match IN ('exact','grouped')"
		switch phase {
		case "titles":
			out.Label = "Applying films and series"
			filter += " AND kind IN ('movie','series')"
		case "episodes":
			out.Label = "Applying episodes, stills and subtitles"
			filter += " AND kind='episode'"
		case "viewing":
			out.Label = "Applying watched, resume and favourite state"
			table, filter = "jellyfin_migration_user_items", ""
		}
		base := "SELECT COUNT(*) FROM " + table + " WHERE migration_id=? " + filter
		n, err := count(base, id)
		if err != nil {
			return out, err
		}
		out.Total = &n
		out.Done, err = count(base+" AND outcome<>'pending'", id)
		return out, err
	default:
		one, label := 1, "Finished"
		if scanText(run, "state") == "review" {
			label = "Ready for review"
		}
		return migrationProgress{1, &one, label}, nil
	}
}

type migrationView struct {
	ID             string                        `json:"id"`
	State          string                        `json:"state"`
	Phase          string                        `json:"phase"`
	Step           any                           `json:"step"`
	Server         metadataServer                `json:"server"`
	Libraries      []migrationConfiguredLibrary  `json:"libraries"`
	Associations   []migrationLibraryAssociation `json:"libraryAssociations"`
	Options        jellyfinMigrationOptions      `json:"options"`
	LikesAvailable bool                          `json:"likesAvailable"`
	Users          []migrationUserView           `json:"users"`
	Summary        migrationSummary              `json:"summary"`
	Digest         string                        `json:"digest"`
	CanConfirm     bool                          `json:"canConfirm"`
	Blockers       []string                      `json:"blockers"`
	Progress       migrationProgress             `json:"progress"`
	Problem        any                           `json:"problem"`
	Created        any                           `json:"createdAt"`
	Updated        any                           `json:"updatedAt"`
	Confirmed      any                           `json:"confirmedAt"`
	Completed      any                           `json:"completedAt"`
}

func (h *jellyfinMigration) view(q recordingQueries, run media.Row) (migrationView, error) {
	var out migrationView
	id, state := scanText(run, "id"), scanText(run, "state")
	options, err := migrationStoredOptions(run)
	if err != nil {
		return out, err
	}
	libraries, err := migrationStrings(scanText(run, "libraries"))
	if err != nil {
		return out, err
	}
	_, config := h.configView(q)
	users, err := migrationReviewedUsers(q, id)
	if err != nil {
		return out, err
	}
	userViews, err := migrationUserViews(q, run, users, config.mappings)
	if err != nil {
		return out, err
	}
	associations, err := migrationAssociations(q, id, config.mappings)
	if err != nil {
		return out, err
	}
	progress, err := migrationProgressOf(q, run)
	if err != nil {
		return out, err
	}
	summary := migrationSummary{
		Matches:      migrationZeroCounts(migrationMatches),
		ByKind:       migrationZeroCounts([]string{"movie", "series", "episode"}),
		Outcomes:     migrationZeroCounts(migrationOutcomes),
		Unclassified: []migrationReviewRating{},
	}
	counts, err := scanRows(q, `SELECT kind,match,outcome,COUNT(*) n FROM jellyfin_migration_items WHERE migration_id=? GROUP BY kind,match,outcome`, id)
	if err != nil {
		return out, err
	}
	var matched int
	for _, row := range counts {
		kind, match, n := scanText(row, "kind"), scanText(row, "match"), scanInt(row, "n")
		migrationAddCount(summary.Matches, match, n)
		migrationAddCount(summary.ByKind, kind, n)
		if match == "exact" || match == "grouped" {
			migrationAddCount(summary.Outcomes, scanText(row, "outcome"), n)
			matched += n
		}
	}
	blockers := []string{}
	if state == "review" {
		if err := h.reviewSummary(q, run, config, options, users, &summary); err != nil {
			return out, err
		}
		people := 0
		for _, u := range userViews {
			if migrationObjectText(u.Decision, "kind") == "skip" {
				continue
			}
			people++
			if problem, ok := u.Problem.(*string); ok && problem != nil {
				blockers = append(blockers, u.Name+": "+*problem)
			}
		}
		if matched == 0 && people == 0 {
			blockers = append(blockers, "Nothing matched Lantern files and nobody is chosen for import.")
		}
		consolidated, err := sourceRowExists(q, `SELECT 1 FROM jellyfin_migration_items i JOIN title_redirects r ON r.old_id=i.title_id WHERE i.migration_id=? LIMIT 1`, id)
		if err != nil {
			return out, err
		}
		if consolidated {
			blockers = append(blockers, "Lantern series were consolidated after this review. Cancel it and start a new migration; nothing was changed.")
		}
		attached, err := sourceRowExists(q, "SELECT 1 FROM source_episode_attachments WHERE migration_id=? LIMIT 1", id)
		if err != nil {
			return out, err
		}
		if attached {
			blockers = append(blockers, "Files were added to Lantern from this review. Cancel it and start a new migration to bring their watched state across; nothing was changed.")
		}
	} else if options.likes() {
		taste, err := migrationTasteCounts(q, id)
		if err != nil {
			return out, err
		}
		summary.Taste = jsjson.Some(taste)
	}
	review := scanText(run, "confirmed_digest")
	if state == "review" || review == "" {
		review, err = migrationReviewDigest(q, run, libraries, userViews, associations, options, summary)
		if err != nil {
			return out, err
		}
	}
	chosen := make([]migrationConfiguredLibrary, 0, len(libraries))
	for _, id := range libraries {
		library := migrationConfiguredLibrary{Library: id, Name: id, Kind: "mixed"}
		if mapping, ok := migrationSourceMapping(config, id); ok {
			library.Name, library.Kind = mapping.library.Name, mapping.library.Kind
		}
		chosen = append(chosen, library)
	}
	return migrationView{
		ID: id, State: state, Phase: scanText(run, "phase"), Step: run["step"].JS(),
		Server:    metadataServer{Name: scanText(run, "server_name"), Version: scanText(run, "server_version")},
		Libraries: chosen, Associations: associations, Options: options, LikesAvailable: run["likes_read"].Truthy(),
		Users: userViews, Summary: summary, Digest: review, CanConfirm: state == "review" && len(blockers) == 0,
		Blockers: blockers, Progress: progress, Problem: run["problem"].JS(), Created: run["created_at"].JS(),
		Updated: run["updated_at"].JS(), Confirmed: run["confirmed_at"].JS(), Completed: run["completed_at"].JS(),
	}, nil
}

func migrationReviewDigest(q recordingQueries, run media.Row, libraries []string, users []migrationUserView, associations []migrationLibraryAssociation, options jellyfinMigrationOptions, summary migrationSummary) (string, error) {
	rows, err := scanRows(q, `SELECT item_id,match,fingerprint,title_id,episode_id,file_id FROM jellyfin_migration_items WHERE migration_id=? ORDER BY item_id`, scanText(run, "id"))
	if err != nil {
		return "", err
	}
	digests := make([]string, 0, len(rows))
	for _, row := range rows {
		fields := []string{}
		for _, key := range []string{"item_id", "match", "fingerprint", "title_id", "episode_id", "file_id"} {
			fields = append(fields, scanText(row, key))
		}
		digests = append(digests, strings.Join(fields, "|"))
	}
	people := make([][]any, 0, len(users))
	for _, u := range users {
		row := []any{u.Ref, u.Decision, u.Target, u.Warnings, u.Problem, u.AgeTranslation, u.LibraryScope}
		if scanInt(run, "policy_read") == 1 {
			row = append(row, u.Consent)
		}
		people = append(people, row)
	}
	value := jsjson.NewObject()
	value.Set("id", scanText(run, "id"))
	value.Set("revision", scanText(run, "config_revision"))
	value.Set("server", scanText(run, "server_id"))
	value.Set("libraries", libraries)
	value.Set("options", options)
	value.Set("users", people)
	value.Set("associations", associations)
	value.Set("items", api.Digest(strings.Join(digests, "\n")))
	value.Set("planned", summary.Planned)
	var country any
	if c, ok := summary.ClassificationCountry.Get(); ok {
		country = c
	}
	withdrawn, ok := summary.Withdrawn.Get()
	if !ok {
		withdrawn = []migrationReviewRating{}
	}
	value.Set("classification", []any{country, withdrawn, summary.Unclassified})
	return metadataDigest(value)
}

func (h *jellyfinMigration) items(q recordingQueries, id string, query [][2]string) (any, error) {
	if _, err := migrationStoredRow(q, id); err != nil {
		return nil, err
	}
	filter := map[string]string{}
	for _, part := range query {
		filter[part[0]] = part[1]
	}
	var offset int64
	if text, exists := filter["offset"]; exists {
		n := api.Number(text)
		v, ok := metadataInt(n, 0, 10_000_000)
		if !ok {
			return nil, api.Fail(400, api.MessageInvalidFields)
		}
		offset = v
	}
	where, args := []string{"i.migration_id=?"}, []any{id}
	for _, rule := range []struct {
		name    string
		allowed []string
	}{
		{"match", migrationMatches}, {"kind", []string{"movie", "series", "episode"}}, {"outcome", migrationOutcomes},
	} {
		if value, exists := filter[rule.name]; exists {
			if !slices.Contains(rule.allowed, value) {
				return nil, api.Fail(400, api.MessageInvalidFields)
			}
			where = append(where, "i."+rule.name+"=?")
			args = append(args, value)
		}
	}
	sql := strings.Join(where, " AND ")
	var total int
	if err := q.QueryRow("SELECT COUNT(*) FROM jellyfin_migration_items i WHERE "+sql, args...).Scan(&total); err != nil {
		return nil, err
	}
	rows, err := scanRows(q, `SELECT i.*,t.name title_name,e.season native_season,e.number native_number,e.name native_episode
		FROM jellyfin_migration_items i LEFT JOIN titles t ON t.id=i.title_id LEFT JOIN episodes e ON e.id=i.episode_id
		WHERE `+sql+" ORDER BY i.kind,i.rowid LIMIT 50 OFFSET ?", append(args, offset)...)
	if err != nil {
		return nil, err
	}
	out := []*jsjson.Object{}
	for _, row := range rows {
		item, err := stagedMigrationItem(scanText(row, "snapshot"))
		if err != nil {
			return nil, err
		}
		kind, match := scanText(row, "kind"), scanText(row, "match")
		view := jsjson.NewObject()
		view.Set("ref", api.Digest(id + ":" + item.ID)[:32])
		view.Set("kind", kind)
		view.Set("name", item.Name)
		view.Set("seriesName", migrationPtr(item.SeriesName))
		view.Set("season", item.Season)
		view.Set("episode", item.Episode)
		view.Set("episodeEnd", item.EpisodeEnd)
		view.Set("match", match)
		view.Set("reason", row["reason"].JS())
		view.Set("native", nil)
		if t := scanText(row, "title_id"); t != "" {
			native := jsjson.NewObject()
			native.Set("titleId", t)
			native.Set("titleName", scanText(row, "title_name"))
			native.Set("episode", nil)
			if scanText(row, "episode_id") != "" {
				native.Set("episode", fmt.Sprintf("S%s E%s · %s", api.JSString(row["native_season"].JS()), api.JSString(row["native_number"].JS()), api.JSString(row["native_episode"].JS())))
			}
			view.Set("native", native)
		}
		view.Set("outcome", row["outcome"].JS())
		view.Set("outcomeReason", row["outcome_reason"].JS())
		if kind == "series" && match == "conflict" {
			spans, err := migrationSeriesSpans(q, id, item.ID)
			if err != nil {
				return nil, err
			}
			if len(spans) > 1 {
				view.Set("spans", spans)
			}
		}
		if kind == "episode" && match == "unmatched" && item.Valid && item.Season != nil && item.Episode != nil && (item.EpisodeEnd == nil || *item.EpisodeEnd == *item.Episode) {
			view.Set("attachable", true)
		}
		out = append(out, view)
	}
	return struct {
		Total  int              `json:"total"`
		Offset int64            `json:"offset"`
		Items  []*jsjson.Object `json:"items"`
	}{total, offset, out}, nil
}

type migrationSpanEpisode struct {
	SourceSeason  any `json:"sourceSeason"`
	SourceEpisode any `json:"sourceEpisode"`
	NativeSeason  any `json:"nativeSeason"`
	NativeEpisode any `json:"nativeEpisode"`
}
type migrationSpan struct {
	ID       string                 `json:"titleId"`
	Name     string                 `json:"titleName"`
	Year     any                    `json:"year"`
	Episodes []migrationSpanEpisode `json:"episodes"`
}

func migrationSeriesSpans(q recordingQueries, run, item string) ([]migrationSpan, error) {
	rows, err := scanRows(q, `SELECT i.title_id,t.name,t.year,e.season native_season,e.number native_number,
		json_extract(i.snapshot,'$.season') source_season,json_extract(i.snapshot,'$.episode') source_episode
		FROM jellyfin_migration_items i JOIN titles t ON t.id=i.title_id JOIN episodes e ON e.id=i.episode_id
		WHERE i.migration_id=? AND i.kind='episode' AND i.match='exact' AND json_extract(i.snapshot,'$.seriesId')=?
		ORDER BY e.season,e.number LIMIT 500`, run, item)
	if err != nil {
		return nil, err
	}
	out := []migrationSpan{}
	index := map[string]int{}
	for _, row := range rows {
		id := scanText(row, "title_id")
		at, found := index[id]
		if !found {
			at = len(out)
			index[id] = at
			out = append(out, migrationSpan{ID: id, Name: scanText(row, "name"), Year: row["year"].JS(), Episodes: []migrationSpanEpisode{}})
		}
		out[at].Episodes = append(out[at].Episodes, migrationSpanEpisode{row["source_season"].JS(), row["source_episode"].JS(), row["native_season"].JS(), row["native_number"].JS()})
	}
	slices.SortStableFunc(out, func(a, b migrationSpan) int {
		if difference := len(b.Episodes) - len(a.Episodes); difference != 0 {
			return difference
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	return out, nil
}
