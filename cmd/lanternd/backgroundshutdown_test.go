package main

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/routes"
	"lantern/internal/store/storetest"
)

func TestShutdownContextStopsBackgroundAdmissionBeforeRoutesClose(t *testing.T) {
	cfg := backgroundTVConfig(t, routes.BackgroundWorkGroup, routes.LibraryScanGroup)
	t.Setenv("LANTERN_BACKGROUND_WORK_OWNER", "lanternd")
	t.Setenv("LANTERN_FILE_RECORD_OWNER", "lanternd")
	raw := storetest.Raw(t, cfg.Database)
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('home','owner','Home','',1)")
	storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('owner','home','Owner','amber',1)")

	life, stop := context.WithCancel(t.Context())
	defer stop()
	attempted := make(chan struct{}, 1)
	var worker *backgroundjobs.Worker
	_, closeRoutes, err := startNativeRoutes(life, cfg, slog.New(slog.DiscardHandler), func(s *routes.Services, k *api.Kernel, logger *slog.Logger) *backgroundjobs.Worker {
		worker = s.PrepareBackground(k, logger)
		worker.Handlers["library"] = backgroundjobs.Handler{
			Run: func(context.Context, *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
				attempted <- struct{}{}
				return backgroundjobs.Outcome{State: "waiting", Message: "ready"}, nil
			},
		}
		return worker
	})
	if err != nil {
		t.Fatal(err)
	}
	defer closeRoutes()

	stop()
	storetest.Exec(t, raw, `INSERT INTO settings (key,value) VALUES ('automation','{"library":true,"actorId":"owner","revision":"fixture"}')`)
	worker.Wake()
	select {
	case <-attempted:
		t.Fatal("the worker claimed a new job after shutdown started while routes were still open")
	case <-time.After(750 * time.Millisecond):
	}
}
