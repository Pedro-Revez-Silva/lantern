package routes

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

type upgradeProof struct {
	edition any
	height  int
	reason  string
}

type upgradeCandidate struct {
	item    releaseCandidate
	release *jsjson.Object
	proof   upgradeProof
}

var upgradeEditions = []struct {
	name  string
	label *regexp.Regexp
}{
	{"directors-cut", regexp.MustCompile(`(?i)\bdirector'?s?[\s\p{Zs}._-]*cut\b`)},
	{"extended", regexp.MustCompile(`(?i)\bextended(?:[\s\p{Zs}._-]*(?:cut|edition|version))?\b`)},
	{"theatrical", regexp.MustCompile(`(?i)\btheatrical(?:[\s\p{Zs}._-]*(?:cut|edition|version))?\b`)},
	{"unrated", regexp.MustCompile(`(?i)\bunrated\b`)},
	{"remastered", regexp.MustCompile(`(?i)\bremaster(?:ed)?\b`)},
	{"special", regexp.MustCompile(`(?i)\bspecial[\s\p{Zs}._-]*edition\b`)},
}

var upgradeUnknownEdition = regexp.MustCompile(`(?i)\b(?:uncut|imax|final[\s\p{Zs}._-]*cut|ultimate[\s\p{Zs}._-]*(?:cut|edition)|criterion|alternate[\s\p{Zs}._-]*(?:cut|ending)|recut|redux|despecialized|fan[\s\p{Zs}._-]*edit|open[\s\p{Zs}._-]*matte|collector'?s?[\s\p{Zs}._-]*edition|anniversary[\s\p{Zs}._-]*edition|limited[\s\p{Zs}._-]*edition|\d+(?:st|nd|rd|th)[\s\p{Zs}._-]*anniversary)\b`)
var upgradeHDR = regexp.MustCompile(`(?i)\b(?:hdr(?:10\+?)?|dv|dovi|dolby[\s\p{Zs}._-]*vision|hlg)\b`)
var upgradeEpisodeWords = regexp.MustCompile(`[^\p{L}\p{N}']+`)
var upgradeYearDelimiter = regexp.MustCompile(`^[\s\p{Zs}._)\]-]`)
var upgradeSourceNames = map[string]*regexp.Regexp{
	"remux":  regexp.MustCompile(`(?i)\bremux\b`),
	"bluray": regexp.MustCompile(`(?i)\b(?:blu[\s\p{Zs}._-]*ray|bdrip|brrip|bd(?:25|50|remux)?)\b`),
	"web":    regexp.MustCompile(`(?i)\bweb(?:[\s\p{Zs}._-]*(?:dl|rip))?\b`),
	"hdtv":   regexp.MustCompile(`(?i)\bhdtv\b`),
	"dvd":    regexp.MustCompile(`(?i)\bdvd(?:rip|5|9|r)?\b`),
}

func upgradeEditionClaims(text string) ([]string, bool) {
	text = acquisitionSubstring(text, 500)
	claims := []string{}
	for _, rule := range upgradeEditions {
		if rule.label.MatchString(text) {
			claims = append(claims, rule.name)
		}
	}
	return claims, upgradeUnknownEdition.MatchString(text)
}

func (c upgradeContext) labelOutsideIdentity(name string) (string, bool) {
	names := []string{acquisitionName(scanText(c.title, "name"))}
	if c.original != "" {
		names = append(names, acquisitionName(c.original))
	}
	end := -1
	for _, match := range releaseYear.FindAllStringSubmatchIndex(name, -1) {
		if match[1] < len(name) && !upgradeYearDelimiter.MatchString(name[match[1]:]) {
			continue
		}
		if api.Number(name[match[2]:match[3]]) == api.Number(c.title["year"].JS()) && slices.Contains(names, acquisitionName(name[:match[0]])) {
			end = match[1]
			break
		}
	}
	if end < 0 {
		for at := range name {
			if at > 0 && slices.Contains(names, acquisitionName(name[:at])) {
				end = at
				break
			}
		}
		if end < 0 && slices.Contains(names, acquisitionName(name)) {
			end = len(name)
		}
	}
	if end < 0 {
		return "", false
	}
	label := name[end:]
	words := slices.DeleteFunc(upgradeEpisodeWords.Split(scanText(c.episode, "name"), -1), func(word string) bool { return word == "" })
	if len(words) > 0 {
		for i, word := range words {
			words[i] = regexp.QuoteMeta(word)
		}
		pattern := regexp.MustCompile("(?i)" + strings.Join(words, `[\s\p{Zs}._'-]+`))
		label = pattern.ReplaceAllString(label, " ")
	}
	return label, true
}

func (c upgradeContext) verdict(s *api.Scope, candidate releaseCandidate, release *jsjson.Object) (upgradeProof, error) {
	refuse := func(reason string) (upgradeProof, error) { return upgradeProof{reason: reason}, nil }
	warnings := candidate.Warnings
	if c.episode != nil {
		match, err := matchSeriesRelease(s, c.title, c.original, release, []int{int(api.Number(c.episode["season"].JS()))})
		if err != nil {
			return upgradeProof{}, err
		}
		original, _ := candidate.Series.Get()
		warnings = slices.DeleteFunc(slices.Clone(warnings), func(message string) bool {
			return message == seriesAcquisitionWarning || original != nil && message == original.Message
		})
		if !match.Automatic {
			return refuse(match.Message)
		}
		if len(match.EpisodeIDs) != 1 || match.EpisodeIDs[0] != scanText(c.episode, "id") {
			return refuse("Upgrades only take a release of exactly this one native episode.")
		}
	}
	i := c.intent
	switch {
	case len(candidate.Rejected) > 0:
		return refuse(strings.Join(candidate.Rejected, " "))
	case len(warnings) > 0:
		return refuse(strings.Join(warnings, " "))
	case candidate.Seeders == nil || !(*candidate.Seeders > 0):
		return refuse("No seeders.")
	case candidate.Height == nil:
		return refuse("The release does not declare its resolution.")
	}
	h := *candidate.Height
	if float64(h) < i.MinHeight || i.MaxHeight != nil && float64(h) > *i.MaxHeight {
		return refuse("Outside the reviewed resolution range.")
	}
	if h < c.facts.NominalHeight || i.Goal == "quality" && h == c.facts.NominalHeight {
		return refuse("Not above the current version’s actual resolution.")
	}
	label, found := c.labelOutsideIdentity(releaseString(vod.Optional(release, "title"), candidate.Name))
	if !found {
		return refuse("The release name does not bound its title identity.")
	}
	hdr := upgradeHDR.MatchString(label)
	switch {
	case i.DynamicRange == "sdr" && hdr:
		return refuse("The release declares HDR; the review requires SDR.")
	case i.DynamicRange == "hdr" && !hdr:
		return refuse("The release does not declare HDR.")
	}
	acceptable := len(i.Sources) == 0
	for _, source := range i.Sources {
		acceptable = acceptable || upgradeSourceNames[source].MatchString(label)
	}
	if !acceptable {
		return refuse("The release does not declare a reviewed source type.")
	}
	claims, unknown := upgradeEditionClaims(label)
	if unknown || len(claims) > 1 {
		return refuse("Conflicting or unrecognised edition claims.")
	}
	claim, wanted := "", c.edition
	if len(claims) == 1 {
		claim = claims[0]
	}
	if i.Goal == "edition" && i.TargetEdition != nil {
		wanted = *i.TargetEdition
	}
	if claim != wanted {
		if wanted != "" {
			return refuse(fmt.Sprintf("The release does not declare %s unambiguously.", versionEditions[wanted]))
		}
		return refuse("The release declares an edition while the current cut is unknown.")
	}
	if claim != "" && !i.AcceptProviderEdition {
		return refuse("Provider edition assertions are not accepted.")
	}
	return upgradeProof{edition: downloadNullable(claim), height: h}, nil
}

func upgradeExclusionKey(release *jsjson.Object) string {
	raw, _ := jsjson.Marshal([]any{vod.Optional(release, "indexerId"), releaseString(vod.Optional(release, "title"), ""), vod.Optional(release, "size")})
	return digestText(string(raw))[:32]
}

func (r *upgradeRun) search(record media.Row) (backgroundjobs.Outcome, error) {
	var empty backgroundjobs.Outcome
	a := r.routes.acquisition
	if missing := a.missing(); len(missing) > 0 {
		return acquisitionOutcome("review", "Acquisition configuration needs: "+strings.Join(missing, ", ")+"."), nil
	}
	id := r.bound.TitleID
	var busy bool
	queries := []acquisitionQuery{{}}
	err := r.access.read(func(s *api.Scope) error {
		var err error
		busy, err = upgradeTitleBusy(s, id)
		if err != nil || busy || r.context.episode == nil {
			return err
		}
		ep := r.context.episode
		queries, err = acquisitionQueries(s, r.context.title, r.context.original, []catalogue.Episode{{ID: ep["id"].JS(), Season: ep["season"].JS(), Number: ep["number"].JS()}})
		return err
	})
	if err != nil {
		return empty, err
	}
	if busy {
		return acquisitionOutcome("waiting", "Another download for this title is in progress."), r.attemptMessage(record, "Another download for this title is in progress. The upgrade waits for it.")
	}
	if len(queries) == 0 {
		return acquisitionOutcome("review", "Review the source numbering for this episode before an automatic upgrade search."), nil
	}
	var excluded []string
	if err := json.Unmarshal([]byte(scanText(record, "excluded")), &excluded); err != nil {
		return empty, err
	}
	reasons := map[string]int{}
	var orderedReasons []string
	addReason := func(reason string) {
		if reasons[reason] == 0 {
			orderedReasons = append(orderedReasons, reason)
		}
		reasons[reason]++
	}
	var best upgradeCandidate
	for _, query := range queries[:min(3, len(queries))] {
		_, results, err := a.searchReleases(r.access, id, query.text, query.indexerID)
		if err != nil {
			return empty, err
		}
		err = r.access.read(func(s *api.Scope) error {
			for _, candidate := range results {
				cached, found := a.cached(candidate.ID)
				if !found {
					continue
				}
				if slices.Contains(excluded, upgradeExclusionKey(cached.release)) {
					addReason("Already tracked for this title or held by the downloader outside an upgrade destination; it is not adopted.")
					continue
				}
				proof, err := r.context.verdict(s, candidate, cached.release)
				if err != nil {
					return err
				}
				if proof.reason != "" {
					addReason(proof.reason)
					continue
				}
				if best.release == nil || proof.height > best.proof.height ||
					proof.height == best.proof.height && *candidate.Seeders > *best.item.Seeders {
					best = upgradeCandidate{candidate, cached.release, proof}
				}
			}
			return nil
		})
		if err != nil {
			return empty, err
		}
	}
	if best.release == nil {
		var common string
		for _, reason := range orderedReasons {
			if reasons[reason] > reasons[common] {
				common = reason
			}
		}
		message := "No seeded release currently satisfies the reviewed upgrade"
		if common != "" {
			message += " (most common reason: " + common + ")"
		}
		message += "."
		return acquisitionOutcome("waiting", message), r.attemptMessage(record, acquisitionSubstring(message, 500))
	}
	return r.dispatch(record, best)
}

func upgradeTitleBusy(s *api.Scope, id string) (bool, error) {
	return present(s.QueryRow("SELECT 1 FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported') LIMIT 1", id))
}
