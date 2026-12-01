package main

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/frontdoor"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestBackgroundSelectionMustMatchExplicitOwnership(t *testing.T) {
	chosen := api.Selection{All: true}
	if here, err := backgroundSelection(nodeenv.Options{}, chosen); here || err != nil {
		t.Fatal(here, err)
	}
	chosen.Groups = []string{routes.BackgroundWorkGroup}
	if _, err := backgroundSelection(nodeenv.Options{}, chosen); err == nil {
		t.Fatal("native group without native owner")
	}
	if _, err := backgroundSelection(nodeenv.Options{BackgroundWorkOwner: "lanternd", Demo: true}, chosen); err == nil {
		t.Fatal("native group in demo mode")
	}
	if here, err := backgroundSelection(nodeenv.Options{BackgroundWorkOwner: "lanternd"}, chosen); !here || err != nil {
		t.Fatal(here, err)
	}
}

func TestNativeBackgroundRunsWithUnconfiguredAcquisitionAndChecksPendingWork(t *testing.T) {
	t.Setenv("LANTERN_BACKGROUND_WORK_OWNER", "lanternd")
	t.Setenv("LANTERN_DEMO", "false")
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	storetest.Exec(t, raw, "INSERT INTO background_jobs (id,kind,target,state) VALUES ('closed','acquire','one','completed'),('failed','upgrade','two','failed'),('cancelled','upgrade','three','cancelled')")
	cfg := config.Config{
		NativeRoutes: config.NativeRoutes{Groups: []string{routes.BackgroundWorkGroup}},
		Database:     path, WriteWait: store.DefaultLimits.WriteWait, WriteQueue: store.DefaultLimits.WriteQueue,
		WriteWindow: store.DefaultFairness.Window, WriteBurst: store.DefaultFairness.BurstWrites, WriteBurstHeld: store.DefaultFairness.BurstHeld,
	}
	native, closeNative, err := nativeRoutes(t.Context(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if native == nil || closeNative == nil || err != nil {
		t.Fatal(native, err)
	}
	status := httptest.NewRequest(http.MethodGet, "/api/manage/status", nil)
	if _, ok := native.Claim(status); !ok {
		closeNative()
		t.Fatal("the native background owner did not claim server status")
	}
	if release, err := store.LockBackgroundWork(t.Context(), path); err == nil {
		release()
		t.Fatal("a second background owner took the same database")
	}
	closeNative()
	for _, kind := range []string{"acquire", "upgrade"} {
		for _, state := range []string{"queued", "waiting", "retry", "running", "review"} {
			storetest.Exec(t, raw, "INSERT INTO background_jobs (id,kind,target,state) VALUES ('pending',?,'new',?)", kind, state)
			native, closeNative, err = nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
			if native != nil || closeNative != nil || err == nil || !strings.Contains(err.Error(), "1 \""+kind+"\" (\""+state+"\")") {
				t.Fatalf("%s %s: %v", kind, state, err)
			}
			storetest.Exec(t, raw, "DELETE FROM background_jobs WHERE id='pending'")
		}
	}
	storetest.Exec(t, raw, `INSERT INTO settings VALUES ('automation','{"acquisition":true}')`)
	native, closeNative, err = nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	if native != nil || closeNative != nil || err == nil || !strings.Contains(err.Error(), "settings.automation.acquisition") {
		t.Fatal(native, err)
	}
	release, err := store.LockBackgroundWork(t.Context(), path)
	if err != nil {
		t.Fatal("failed startup leaked its owner lock:", err)
	}
	release()
}

func TestBackgroundSelectionRefusesConfiguredDownloaders(t *testing.T) {
	chosen := api.Selection{Groups: []string{routes.BackgroundWorkGroup}}
	for _, tc := range []struct {
		env  nodeenv.Options
		want string
	}{
		{nodeenv.Options{BackgroundWorkOwner: "lanternd", AcquisitionReady: true}, "LANTERN_PROWLARR_URL"},
		{nodeenv.Options{BackgroundWorkOwner: "lanternd", ArrConfigured: true}, "LANTERN_ARR_TARGETS"},
	} {
		here, err := backgroundSelection(tc.env, chosen)
		if here || err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatal(here, err)
		}
	}
}

func TestManualCutoversRefusePendingJobsThatWouldHaveNoWorker(t *testing.T) {
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	k := api.NewKernel(api.Options{Store: db})
	defer k.Close()
	if err := rejectUnownedBackgroundJobs(t.Context(), k, true, true); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, raw, "INSERT INTO background_jobs (id,kind,target,state) VALUES ('one','iptv','default','waiting')")
	if err := rejectUnownedBackgroundJobs(t.Context(), k, true, false); err != nil {
		t.Fatal("IPTV still has its Node worker:", err)
	}
	if err := rejectUnownedBackgroundJobs(t.Context(), k, false, true); err == nil {
		t.Fatal("manual TV cutover stranded an IPTV job")
	}
	storetest.Exec(t, raw, `INSERT INTO settings VALUES ('automation','{"library":true}')`)
	if err := rejectUnownedBackgroundJobs(t.Context(), k, true, false); err == nil {
		t.Fatal("manual scan cutover stranded scheduled scans")
	}
}

func TestStandaloneAcquisitionAdmitsArrButRefusesOutstandingUpgradeWork(t *testing.T) {
	cfg := backgroundTVConfig(t)
	cfg.NativeRoutes.Standalone = true
	cfg.SchemaOwner = config.SchemaOwnerGo
	t.Setenv("LANTERN_RECORDINGS_ROOT", t.TempDir())
	t.Setenv("LANTERN_DOWNLOAD_ROOT", t.TempDir())
	t.Setenv("LANTERN_PROWLARR_URL", "http://127.0.0.1:1/")
	t.Setenv("LANTERN_PROWLARR_KEY", "fixture")
	t.Setenv("LANTERN_DOWNLOADER", "transmission")
	t.Setenv("LANTERN_TRANSMISSION_URL", "http://127.0.0.1:2/rpc")
	t.Setenv("LANTERN_ARR_TARGETS", `[{"id":"movies","app":"radarr","url":"http://127.0.0.1:3","apiKeyFile":"/unused"}]`)
	path, releaseSchema, err := store.PrepareSchema(t.Context(), filepath.Join(t.TempDir(), "standalone.sqlite"), true)
	if err != nil {
		t.Fatal(err)
	}
	defer releaseSchema()
	cfg.Database = path
	db := storetest.Raw(t, cfg.Database)
	storetest.Exec(t, db, `INSERT INTO settings (key,value) VALUES ('automation','{"acquisition":true}')`)
	storetest.Exec(t, db, "INSERT INTO background_jobs (id,kind,target,next_at) VALUES ('acquire','acquire','pending',9999999999999)")
	storetest.Exec(t, db, `INSERT INTO accounts (id,username,name,password) VALUES ('home','operator','Home','')`)
	storetest.Exec(t, db, `INSERT INTO profiles (id,account_id,name,avatar) VALUES ('operator','home','Operator','amber')`)
	storetest.Exec(t, db, `INSERT INTO arr_routes VALUES ('movie','standard','movies','revision','fingerprint','{}','digest',0,'operator',1)`)
	start := func() (frontdoor.Native, func(), error) {
		return nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
	}
	native, closeNative, err := start()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := native.Claim(httptest.NewRequest(http.MethodGet, "/api/acquisition/pending", nil)); !ok {
		closeNative()
		t.Fatal("standalone did not claim acquisition")
	}
	if _, ok := native.Claim(httptest.NewRequest(http.MethodGet, "/api/manage/arr/setup", nil)); !ok {
		closeNative()
		t.Fatal("standalone did not claim Arr setup")
	}
	closeNative()

	checkRefused := func(message string) {
		t.Helper()
		_, release, err := start()
		if release != nil {
			release()
		}
		if err == nil || !strings.Contains(err.Error(), message) {
			t.Fatalf("want %q, got %v", message, err)
		}
	}
	storetest.Exec(t, db, "INSERT INTO background_jobs (id,kind,target,state) VALUES ('upgrade','upgrade','pending','review')")
	checkRefused(`outstanding background_jobs rows have no native owner: 1 "upgrade" ("review")`)
	storetest.Exec(t, db, "DELETE FROM background_jobs WHERE kind='upgrade'")
	storetest.Exec(t, db, "INSERT INTO titles (id,name,kind) VALUES ('pending','Pending','movie')")
	storetest.Exec(t, db, `INSERT INTO acquisition_upgrade_policies
		(id,title_id,item_id,state,revision,review_id,actor_id,actor_account_id,intent,binding,signature,created_at,updated_at)
		VALUES ('policy','pending','pending','active',1,'review','operator','home','{}','{}','signature',1,1)`)
	checkRefused("active acquisition_upgrade_policies require a native upgrade job owner")
}
