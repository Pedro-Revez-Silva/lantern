package routes

import (
	"fmt"
	"io"
	"lantern/internal/backgroundjobs"
	"lantern/internal/nodeenv"
	"log/slog"
	"net/http"
	"net/http/httptest"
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
	before := openUpgradeDirectories(t)[root]
	if _, err := upgrades.planDestination(nil); err == nil || !strings.Contains(err.Error(), "plain directory") {
		t.Fatal(err)
	}
	if after := openUpgradeDirectories(t)[root]; after != before {
		t.Fatalf("refused staging changed the number of open root descriptors: %d to %d", before, after)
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
	t.Cleanup(plan.close)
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
			err = c.verifyIncoming(facts, 720.0)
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

func TestUpgradeRejectsUnprovenPayloadAndKeepsTheFormerVersion(t *testing.T) {
	for _, test := range []struct {
		name, filename, placement, message string
		complete                           bool
	}{
		{"downloader has not finished", "Feature.2024.720p.WEB.mp4", "plain", "Tracking the upgrade download.", false},
		{"two videos", "Feature.2024.720p.WEB.mp4", "multiple", "must contain exactly one complete video file", true},
		{"unselected video", "Feature.2024.720p.WEB.mp4", "unselected", "must contain exactly one complete video file", true},
		{"reviewer lost access", "Feature.2024.720p.WEB.mp4", "actor", "The reviewing administrator no longer has acquisition rights or access to this title.", true},
		{"outside payload symlink", "Feature.2024.720p.WEB.mp4", "symlink", "The downloaded file is outside the configured root.", true},
		{"hard link to lower quality source", "Feature.2024.720p.WEB.mp4", "hardlink", "below the release’s 720p label", true},
		{"conflicting edition", "Feature.2024.Extended.720p.WEB.mp4", "plain", "declares a conflicting edition", true},
		{"unreadable video data", "Feature.2024.720p.WEB.mp4", "invalid", "FFprobe could not validate this media file.", true},
		{"downloader ignored destination", "Feature.2024.720p.WEB.mp4", "moved", "did not keep this upgrade in its reviewed destination", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, router, upgrades, former := upgradeReviewFixture(t)
			plan, err := upgrades.planDestination(nil)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(plan.close)
			destination := plan.LocalPath
			const hash = "cccccccccccccccccccccccccccccccccccccccc"
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v2/auth/login":
					w.Header().Set("Set-Cookie", "SID=fixture; Path=/")
					fmt.Fprint(w, "Ok.")
				case "/api/v2/torrents/info":
					state, progress, left := "uploading", 1, 0
					if !test.complete {
						state, progress, left = "downloading", 0, 1
					}
					path := destination
					if test.placement == "moved" {
						path = filepath.Dir(path)
					}
					fmt.Fprintf(w, `[{"hash":%q,"infohash_v1":%q,"infohash_v2":"","state":%q,"progress":%d,"amount_left":%d,"save_path":%q}]`, hash, hash, state, progress, left, path)
				case "/api/v2/torrents/files":
					priority := 1
					if test.placement == "unselected" {
						priority = 0
					}
					second := ""
					if test.placement == "multiple" {
						second = `,{"index":1,"name":"Extra.mp4","size":1,"progress":1,"priority":1}`
					}
					fmt.Fprintf(w, `[{"index":0,"name":%q,"size":1,"progress":1,"priority":%d}%s]`, test.filename, priority, second)
				default:
					t.Errorf("unexpected downloader call %s", r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			t.Cleanup(backend.Close)
			acquisition := upgrades.acquisition
			acquisition.env.CompletedDownloader = nodeenv.CompletedDownloader{Kind: "qbittorrent", QBURL: backend.URL, QBUser: "fixture", QBPassword: "fixture"}
			acquisition.client = newCompletedDownloader(acquisition.env.CompletedDownloader)
			endpoint, err := acquisition.client.endpoint()
			if err != nil {
				t.Fatal(err)
			}
			result := metadataCall(t, router, http.MethodPost, upgradeTestPrefix+"/reviews", ownerToken, upgradeTestIntent, 201)
			ack := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, downloaderValue(result, "digest"))
			receipt := metadataCall(t, router, http.MethodPost, upgradeTestPrefix+"/reviews/"+downloaderValue(result, "id")+"/confirm", ownerToken, ack, 200)
			policy := downloaderValue(vod.Optional(receipt, "policy"), "id")
			var attempt, body string
			if err := f.raw.QueryRow("SELECT a.id,p.binding FROM acquisition_upgrade_attempts a JOIN acquisition_upgrade_policies p ON p.id=a.policy_id").Scan(&attempt, &body); err != nil {
				t.Fatal(err)
			}
			bound, err := jsjson.Parse(body)
			if err != nil {
				t.Fatal(err)
			}
			payload := filepath.Join(destination, test.filename)
			original, err := os.ReadFile(former)
			if err != nil {
				t.Fatal(err)
			}
			switch test.placement {
			case "symlink":
				err = os.Symlink(former, payload)
			case "hardlink":
				err = os.Link(former, payload)
			case "invalid":
				err = os.WriteFile(payload, []byte("not a video"), 0600)
			default:
				err = os.WriteFile(payload, original, 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			storetest.Exec(t, f.raw, `INSERT INTO download_jobs
				(id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by)
				VALUES ('download','film',?,'Feature.2024.720p.WEB.English',7,'Fixture',?,'null','downloading','owner')`, hash,
				fmt.Sprintf(`{"signature":%q,"release":{"indexerId":7}}`, downloaderValue(bound, "policySignature")))
			storetest.Exec(t, f.raw, "INSERT INTO acquisition_downloader_bindings (job_id,backend,endpoint,origin) VALUES ('download','qbittorrent',?,'dispatch')", endpoint.digest)
			storetest.Exec(t, f.raw, "INSERT INTO acquisition_torrent_identities (job_id,title_id,v1,complete) VALUES ('download','film',?,1)", hash)
			storetest.Exec(t, f.raw, "UPDATE acquisition_upgrade_attempts SET state='tracking',job_id='download',candidate_height=720 WHERE id=?", attempt)
			storetest.Exec(t, f.raw, `INSERT INTO acquisition_upgrade_destinations (job_id,attempt_id,relative,client_path,local_path,device,inode,created_at)
				VALUES ('download',?,?,?,?,?,?,?)`, attempt, plan.relative, plan.ClientPath, plan.LocalPath, plan.Device, plan.Inode, now)
			storetest.Exec(t, f.raw, `INSERT INTO settings (key,value) VALUES ('automation','{"acquisition":true,"actorId":"owner","revision":"revision"}')`)
			storetest.Exec(t, f.raw, "INSERT INTO background_jobs (id,kind,target,title_id) VALUES ('upgrade','upgrade',?,'film')", policy)
			if test.placement == "actor" {
				storetest.Exec(t, f.raw, "UPDATE profiles SET is_manager=0 WHERE id='owner'")
			}
			worker := backgroundjobs.New(f.kernel, slog.New(slog.NewTextHandler(io.Discard, nil)), map[string]backgroundjobs.Handler{"upgrade": upgrades.background(f.kernel)})
			if ran, err := worker.RunOnce(t.Context()); err != nil || !ran {
				t.Fatal(ran, err)
			}
			if test.placement == "actor" {
				scanAssertCount(t, f, "SELECT COUNT(*) FROM acquisition_upgrade_policies WHERE state='paused' AND reason='actor'", 1)
			}
			var message string
			if err := f.raw.QueryRow("SELECT message FROM background_jobs WHERE id='upgrade'").Scan(&message); err != nil || !strings.Contains(message, test.message) {
				t.Fatalf("want %q, got %q (%v)", test.message, message, err)
			}
			scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='former' AND present=1", 1)
			scanAssertCount(t, f, "SELECT count(*) FROM files", 1)
			scanAssertCount(t, f, "SELECT count(*) FROM media_default_promotions", 0)
			after, err := os.ReadFile(former)
			if err != nil || string(after) != string(original) {
				t.Fatalf("former bytes were lost: %v", err)
			}
			if _, err := os.Lstat(payload); err != nil {
				t.Fatalf("payload was removed: %v", err)
			}
		})
	}
}

func TestUpgradeDestinationPinsBothDirectoriesUntilRelease(t *testing.T) {
	f, _, upgrades, _ := upgradeReviewFixture(t)
	plan, err := upgrades.planDestination(nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(plan.close)
	found := openUpgradeDirectories(t)
	if found[plan.root] != 1 || found[plan.LocalPath] != 1 {
		t.Fatalf("destination handles: root=%d, child=%d", found[plan.root], found[plan.LocalPath])
	}
	if err := os.Remove(plan.LocalPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(plan.LocalPath, 0700); err != nil {
		t.Fatal(err)
	}
	if err := plan.beforeMutation(f.env.Media.DownloadRoot); !strings.Contains(fmt.Sprint(err), "destination changed") {
		t.Fatalf("replaced destination was not refused: %v", err)
	}
	plan.close()
	if after := openUpgradeDirectories(t); after[plan.root] != 0 || after[plan.LocalPath] != 0 {
		t.Fatalf("released destination holds descriptors: root=%d, child=%d", after[plan.root], after[plan.LocalPath])
	}
}

func openUpgradeDirectories(t *testing.T) map[string]int {
	t.Helper()
	descriptors, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]int{}
	for _, descriptor := range descriptors {
		path, err := os.Readlink(filepath.Join("/proc/self/fd", descriptor.Name()))
		if err == nil {
			found[strings.TrimSuffix(path, " (deleted)")]++
		}
	}
	return found
}
