package routes

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store/storetest"
	"lantern/internal/vod"
)

const upgradeTestPrefix = "/api/manage/acquisition-upgrades"
const upgradeTestIntent = `{"titleId":"film","episodeId":null,"intent":{"goal":"quality","minHeight":720,"maxHeight":null,"dynamicRange":"sdr","minAudioChannels":1,"sources":["web"],"targetEdition":null,"acceptProviderEdition":false}}`

func upgradeReviewFixture(t *testing.T) (*fixture, *api.Router, *upgradeRoutes, string) {
	t.Helper()
	f, root, _ := newScanFixture(t, "", false)
	former := filepath.Join(root, "Feature.mp4")
	realMovie(t, former)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('film','Feature','movie',2024,14)")
	storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,path,mime,duration,resolution) VALUES ('former','film',?,'video/mp4',6,'480p')", former)
	storetest.Exec(t, f.raw, "INSERT INTO acquisition_policies (title_id,original_language,min_height) VALUES ('film','en',480)")
	f.env.Media.DownloadRoot = t.TempDir()
	a, upgrades := newAcquisitionServices(f.env)
	routes := append(a.routes(), upgrades.routes()...)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: []string{AcquisitionGroup, AcquisitionUpgradesGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	return f, router, upgrades, former
}

func TestUpgradeConfirmationRetainsTheFormerFileAndReplays(t *testing.T) {
	f, router, _, former := upgradeReviewFixture(t)
	bytes, err := os.ReadFile(former)
	if err != nil {
		t.Fatal(err)
	}
	status := metadataCall(t, router, http.MethodGet, upgradeTestPrefix+"/titles/film", ownerToken, "", 200)
	items := vod.Optional(status, "items").([]any)
	if got := vod.Optional(vod.Optional(items[0], "current"), "versionKey"); got != "file:former" {
		t.Fatal(got)
	}
	metadataCall(t, router, http.MethodGet, upgradeTestPrefix+"/titles/film", memberToken, "", 403)
	review := metadataCall(t, router, http.MethodPost, upgradeTestPrefix+"/reviews", ownerToken, upgradeTestIntent, 201)
	id, digest := downloaderValue(review, "id"), downloaderValue(review, "digest")
	body := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, digest)
	endpoint := upgradeTestPrefix + "/reviews/" + id + "/confirm"
	first := metadataCall(t, router, http.MethodPost, endpoint, ownerToken, body, 200)
	again := metadataCall(t, router, http.MethodPost, endpoint, ownerToken, body, 200)
	if vod.Optional(first, "replayed") != false || vod.Optional(again, "replayed") != true ||
		vod.Optional(first, "confirmedAt") != vod.Optional(again, "confirmedAt") {
		t.Fatalf("invalid confirmation and replay: %#v %#v", first, again)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='former' AND present=1", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM acquisition_upgrade_attempts WHERE state='searching'", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM media_default_promotions", 0)
	if actual, err := os.ReadFile(former); err != nil || string(actual) != string(bytes) {
		t.Fatalf("former copy changed: %v", err)
	}
}

func TestUpgradeSafetyKeepsFormerBytesWhenBindingChanges(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*testing.T, *fixture, string)
	}{
		{"physical replacement", func(t *testing.T, _ *fixture, former string) {
			if err := os.Rename(former, former+".retained"); err != nil {
				t.Fatal(err)
			}
			b, err := os.ReadFile(former + ".retained")
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(former, b, 0600); err != nil {
				t.Fatal(err)
			}
		}},
		{"outside symlink", func(t *testing.T, _ *fixture, former string) {
			if err := os.Rename(former, former+".retained"); err != nil {
				t.Fatal(err)
			}
			outside := filepath.Join(t.TempDir(), "elsewhere.mp4")
			b, err := os.ReadFile(former + ".retained")
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(outside, b, 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(outside, former); err != nil {
				t.Fatal(err)
			}
		}},
		{"acquisition ceiling", func(t *testing.T, f *fixture, _ string) {
			storetest.Exec(t, f.raw, "UPDATE acquisition_policies SET max_height=480 WHERE title_id='film'")
		}},
		{"missing second version", func(t *testing.T, f *fixture, former string) {
			storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,path,mime) VALUES ('missing','film',?,'video/mp4')", former+".missing")
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, router, _, former := upgradeReviewFixture(t)
			hardlink := former + ".hardlink"
			if err := os.Link(former, hardlink); err != nil {
				t.Fatal(err)
			}
			before, err := os.Stat(hardlink)
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(hardlink)
			if err != nil {
				t.Fatal(err)
			}
			review := metadataCall(t, router, http.MethodPost, upgradeTestPrefix+"/reviews", ownerToken, upgradeTestIntent, 201)
			test.change(t, f, former)
			metadataCall(t, router, http.MethodPost, upgradeTestPrefix+"/reviews/"+downloaderValue(review, "id")+"/confirm", ownerToken,
				fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, downloaderValue(review, "digest")), 409)
			after, err := os.Stat(hardlink)
			if err != nil || !os.SameFile(before, after) {
				t.Fatalf("former inode lost: %v", err)
			}
			got, err := os.ReadFile(hardlink)
			if err != nil || string(data) != string(got) {
				t.Fatalf("former bytes changed: %v", err)
			}
			scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='former' AND present=1", 1)
			scanAssertCount(t, f, "SELECT count(*) FROM media_default_promotions", 0)
			scanAssertCount(t, f, "SELECT count(*) FROM acquisition_upgrade_policies", 0)
		})
	}
}

func TestUpgradeDestinationCannotOverwriteAnExistingPayload(t *testing.T) {
	f, _, upgrades, former := upgradeReviewFixture(t)
	root := f.env.Media.DownloadRoot
	parent := filepath.Join(root, "lantern-upgrades")
	if err := os.Symlink(filepath.Dir(former), parent); err != nil {
		t.Fatal(err)
	}
	if _, err := upgrades.planDestination(nil); err == nil || !strings.Contains(err.Error(), "plain directory") {
		t.Fatal(err)
	}
	if _, err := os.Stat(former); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(parent); err != nil {
		t.Fatal(err)
	}
	plan, err := upgrades.planDestination(nil)
	if err != nil {
		t.Fatal(err)
	}
	incoming := filepath.Join(plan.LocalPath, "incoming.mp4")
	if err := os.Link(former, incoming); err != nil {
		t.Fatal(err)
	}
	if err := plan.beforeMutation(root); err == nil || !strings.Contains(err.Error(), "not empty") {
		t.Fatal(err)
	}
	a, err := os.Stat(former)
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.Stat(incoming)
	if err != nil || !os.SameFile(a, b) {
		t.Fatalf("physical former copy changed: %v", err)
	}
}

func TestUpgradeProbeRequiresActualVideoRangeAndAudio(t *testing.T) {
	c := upgradeContext{intent: upgradeIntent{Goal: "quality", MinHeight: 720, DynamicRange: "sdr", MinAudioChannels: 2}, facts: upgradeFacts{NominalHeight: 480}}
	for _, case_ := range []struct{ metadata, want string }{
		{`{"streams":[]}`, "A valid video stream is required."},
		{`{"streams":[{"codec_type":"video","width":160,"height":90}]}`, "below the release’s 720p label"},
		{`{"streams":[{"codec_type":"video","width":1280,"height":720,"color_transfer":"smpte2084"}]}`, "review requires SDR"},
		{`{"streams":[{"codec_type":"video","width":1280,"height":720},{"codec_type":"audio","channels":1}]}`, "review requires at least Stereo"},
		{`{"streams":[{"codec_type":"video","width":1280,"height":720},{"codec_type":"audio","channels":2}]}`, ""},
	} {
		meta, err := jsjson.Parse(case_.metadata)
		if err != nil {
			t.Fatal(err)
		}
		facts, err := inspectUpgradeFacts(meta)
		if err == nil {
			err = c.verifyIncoming(facts, 720)
		}
		if case_.want == "" {
			if err != nil {
				t.Fatal(err)
			}
		} else if err == nil || !strings.Contains(err.Error(), case_.want) {
			t.Fatalf("want %q, got %v", case_.want, err)
		}
	}
}
