package routes

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

const (
	numberingBase         = "/api/series/numbering-show/matching"
	numberingPreviews     = numberingBase + "/coordinates/previews"
	initialSourceRevision = "10000000000000000000000000000000"
)

func seedNumbering(f *fixture) {
	t := f.t
	t.Helper()
	storetest.Exec(t, f.raw, "INSERT INTO titles(id, kind, name, age_rating) VALUES ('numbering-show','series','Numbering show',14)")
	storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES ('numbering-episode','numbering-show',2,4,'The fourth episode')")
	storetest.Exec(t, f.raw, "INSERT INTO series_sources(id,title_id,kind,name,mode,evidence,revision,actor_id) VALUES ('numbering-source','numbering-show','library','Reviewed source','aliases','Verified source',?,'owner')", initialSourceRevision)
}

func numberingPost(t *testing.T, f *fixture, path, payload string, expected int) string {
	t.Helper()
	status, body := f.send(http.MethodPost, path, ownerToken, payload)
	if status != expected {
		t.Fatalf("POST %s got %d %s, want %d", path, status, body, expected)
	}
	return body
}

func coordinateProposal(revision, kind, value, episode string) string {
	return fmt.Sprintf(`{"sourceId":"numbering-source","sourceRevision":"%s","kind":"%s","value":"%s","episodeId":%s,"evidence":"  Checked broadcast source  "}`, revision, kind, value, episode)
}

type reviewKeys struct {
	ID     string `json:"id"`
	Digest string `json:"digest"`
}

func parseNumberingReply[T any](t *testing.T, raw string) T {
	t.Helper()
	var reply T
	if err := json.Unmarshal([]byte(raw), &reply); err != nil {
		t.Fatal(err, raw)
	}
	return reply
}

func (p reviewKeys) confirmPath() string {
	return numberingPreviews + "/" + p.ID + "/confirm"
}

func (p reviewKeys) confirmBody() string {
	return fmt.Sprintf(`{"digest":"%s","acknowledge":true}`, p.Digest)
}

func TestNumberingLegacyRulesAndAliasConflicts(t *testing.T) {
	f := newFixture(t)
	seedNumbering(f)
	status, body := f.send("GET", numberingBase, ownerToken, "")
	expect(t, status, body, 200, fmt.Sprintf(`{"sources":[{"id":"numbering-source","kind":"library","indexerId":0,"group":"","name":"Reviewed source","mode":"aliases","evidence":"Verified source","revision":"%s","aliases":[],"seasons":[],"coordinates":[]}],"audit":[],"coordinateHistory":[]}`, initialSourceRevision))

	list := numberingPost(t, f, numberingBase+"/sources", `{"kind":"library","indexerId":25,"group":"DUB","name":" Dub intake ","mode":"review","evidence":" verified file names ","ignored":true}`, 200)
	if !strings.Contains(list, `"group":"dub","name":"Dub intake","mode":"review","evidence":"verified file names"`) {
		t.Fatal(list)
	}
	var audit string
	if err := f.raw.QueryRow("SELECT details FROM series_matching_audit WHERE action='source-rule'").Scan(&audit); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(audit, `{"previous":null,"current":{"kind":"library","indexerId":25,"group":"DUB","name":"Dub intake","mode":"review","evidence":"verified file names"},"revision":"`) {
		t.Fatal(audit)
	}
	list = numberingPost(t, f, numberingBase+"/seasons", `{"sourceId":"numbering-source","season":3,"episodeCount":11,"evidence":"Watched broadcaster list"}`, 200)
	if !strings.Contains(list, `"seasons":[{"season":3,"episodeCount":11,"evidence":"Watched broadcaster list"}]`) {
		t.Fatal(list)
	}
	alias := `{"sourceId":"numbering-source","season":3,"number":5,"episodeId":"numbering-episode","evidence":"Watched broadcaster list"}`
	list = numberingPost(t, f, numberingBase+"/aliases", alias, 200)
	if !strings.Contains(list, `"aliases":[{"season":3,"number":5,"episodeId":"numbering-episode","evidence":"Watched broadcaster list"}]`) {
		t.Fatal(list)
	}
	numberingPost(t, f, numberingBase+"/aliases", strings.Replace(alias, `"number":5`, `"number":6`, 1), 409)
	var revision string
	if err := f.raw.QueryRow("SELECT revision FROM series_sources WHERE id='numbering-source'").Scan(&revision); err != nil {
		t.Fatal(err)
	}
	body = numberingPost(t, f, numberingPreviews, coordinateProposal(revision, "date", "2024-02-29", `"numbering-episode"`), 409)
	if !strings.Contains(body, "Source S3 E5 of this source") {
		t.Fatal(body)
	}
	status, body = f.send("GET", numberingBase, memberToken, "")
	expect(t, status, body, 403, `{"error":"This action requires the household owner."}`)
	storetest.Exec(t, f.raw, "UPDATE titles SET age_rating=18 WHERE id='numbering-show'")
	status, body = f.send("GET", numberingBase, ownerToken, "")
	expect(t, status, body, 404, `{"error":"This title is not available for this profile."}`)
}

func TestNumberingCoordinatePreviewConfirmAndReplay(t *testing.T) {
	f := newFixture(t)
	seedNumbering(f)
	proposal := coordinateProposal(initialSourceRevision, "absolute", "0007", `"numbering-episode"`)
	preview := numberingPost(t, f, numberingPreviews, proposal, 201)
	first := parseNumberingReply[reviewKeys](t, preview)
	expectHash := sha256.Sum256([]byte(fmt.Sprintf(`["source-coordinate-v1","%s","owner","home","numbering-show","numbering-source","%s","absolute","7","none",null,"numbering-episode",2,4,"Checked broadcast source",%d]`, first.ID, initialSourceRevision, now+numberingReviewLifetime)))
	if first.Digest != fmt.Sprintf("%x", expectHash) || !strings.Contains(preview, `"current":{"state":"none"},"proposed":{"state":"mapped","episode":{"id":"numbering-episode","season":2,"number":4,"name":"The fourth episode"}}`) {
		t.Fatal(preview)
	}
	var aliases int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM episode_coordinate_aliases").Scan(&aliases); err != nil || aliases != 0 {
		t.Fatal(err, aliases)
	}
	numberingPost(t, f, first.confirmPath(), strings.Replace(first.confirmBody(), first.Digest, strings.Repeat("2", 64), 1), 409)
	confirmation := numberingPost(t, f, first.confirmPath(), first.confirmBody(), 200)
	change := parseNumberingReply[struct {
		ID       string `json:"changeId"`
		Revision string `json:"revision"`
	}](t, confirmation)
	if !numberingReviewID.MatchString(change.ID) || !numberingReviewID.MatchString(change.Revision) || change.Revision == initialSourceRevision ||
		!strings.Contains(confirmation, `"from":{"state":"none"},"to":{"state":"mapped","episode":`) ||
		!strings.HasSuffix(confirmation, `"superseded":false}}`) {
		t.Fatal(confirmation)
	}
	var audit string
	if err := f.raw.QueryRow("SELECT details FROM series_matching_audit WHERE action='coordinate-alias'").Scan(&audit); err != nil {
		t.Fatal(err)
	}
	wantAudit := fmt.Sprintf(`{"previous":null,"current":{"kind":"absolute","value":"7","episodeId":"numbering-episode","evidence":"Checked broadcast source"},"changeId":"%s","revision":"%s"}`, change.ID, change.Revision)
	if audit != wantAudit {
		t.Fatalf("got %s, want %s", audit, wantAudit)
	}
	replay := numberingPost(t, f, first.confirmPath(), first.confirmBody(), 200)
	if strings.Replace(replay, `"replayed":true`, `"replayed":false`, 1) != confirmation {
		t.Fatal(replay, confirmation)
	}
	legacy := numberingPost(t, f, numberingBase+"/aliases", `{"sourceId":"numbering-source","season":2,"number":7,"episodeId":"numbering-episode","evidence":"Legacy source numbering"}`, 409)
	if !strings.Contains(legacy, "Absolute episode 7 of this source") {
		t.Fatal(legacy)
	}
	block := parseNumberingReply[reviewKeys](t, numberingPost(t, f, numberingPreviews, coordinateProposal(change.Revision, "absolute", "7", "null"), 201))
	numberingPost(t, f, block.confirmPath(), block.confirmBody(), 200)
	replay = numberingPost(t, f, first.confirmPath(), first.confirmBody(), 200)
	if !strings.Contains(replay, `"current":{"state":{"state":"blocked"}`) || !strings.HasSuffix(replay, `"superseded":true}}`) {
		t.Fatal(replay)
	}
}

func TestNumberingCoordinateRefusesStalePreviews(t *testing.T) {
	for _, tc := range []struct {
		name string
		sql  string
		want string
	}{
		{"source revision", "UPDATE series_sources SET revision='other-revision'", "This source’s numbering changed"},
		{"target coordinate", "UPDATE episodes SET number=6 WHERE id='numbering-episode'", "The chosen episode changed"},
		{"new alias", "INSERT INTO episode_aliases VALUES ('numbering-source',2,1,'numbering-episode','New alias')", "Source S2 E1"},
		{"expired", "UPDATE episode_coordinate_previews SET expires_at=0", "This review expired"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			seedNumbering(f)
			review := parseNumberingReply[reviewKeys](t, numberingPost(t, f, numberingPreviews, coordinateProposal(initialSourceRevision, "date", "2024-02-29", `"numbering-episode"`), 201))
			storetest.Exec(t, f.raw, tc.sql)
			body := numberingPost(t, f, review.confirmPath(), review.confirmBody(), 409)
			if !strings.Contains(body, tc.want) {
				t.Fatal(body)
			}
			var count int
			if err := f.raw.QueryRow("SELECT COUNT(*) FROM episode_coordinate_changes").Scan(&count); err != nil || count != 0 {
				t.Fatal(count, err)
			}
		})
	}
}

func TestNumberingGroupIsOptIn(t *testing.T) {
	f := newFixture(t)
	for _, selection := range []api.Selection{{All: true}, {Groups: []string{numberingGroup}}} {
		router, _, err := api.NewRouter(t.Context(), f.kernel, numberingRoutes(), selection)
		if err != nil {
			t.Fatal(err)
		}
		req, err := http.NewRequest("GET", "http://example.test"+numberingBase, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, claimed := router.Claim(req); claimed == selection.All {
			t.Fatalf("route claimed=%v under %+v", claimed, selection)
		}
	}
	storetest.Exec(t, f.raw, "DROP TABLE episode_coordinate_previews")
	router, _, err := api.NewRouter(t.Context(), f.kernel, numberingRoutes(), api.Selection{Groups: []string{numberingGroup}})
	if err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest("GET", "http://example.test"+numberingBase, nil)
	if _, claimed := router.Claim(req); claimed {
		t.Fatal("claimed before Node initialized the coordinate schema")
	}
}

func TestNumberingCoordinateNamespaceUsesOneRateBucket(t *testing.T) {
	var clock atomic.Int64
	clock.Store(now)
	f := newFixtureWithClock(t, nodeenv.Options{}, func() time.Time { return time.UnixMilli(clock.Load()) })
	for range 20 {
		status, body := f.send("GET", numberingBase+"/coordinates/other", ownerToken, "")
		expect(t, status, body, 404, `{"error":"Unknown numbering endpoint."}`)
	}
	numberingPost(t, f, numberingPreviews, "{}", 429)
	clock.Add(60001)
	numberingPost(t, f, numberingPreviews, "{}", 400)
}
