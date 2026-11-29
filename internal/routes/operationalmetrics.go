package routes

import (
	"encoding/json"
	"math"
	"net/http"
	"time"

	"lantern/internal/api"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
	"lantern/internal/opsmetrics"
)

const OperationalMetricsGroup = "operational-metrics"

func operationalRegistry(env nodeenv.Options, vod vodRoutes) *opsmetrics.Registry {
	tuners := api.Number(env.TV.Tuners)
	if tuners == 0 || math.IsNaN(tuners) {
		tuners = 2
	}
	slotLimit := playbackSlotLimit(env.Playback.Concurrency)
	if math.IsInf(api.Number(env.Playback.Concurrency), 0) {
		slotLimit = mediaproc.DefaultSlots
	}
	return opsmetrics.New(time.Now, int(max(1, min(16, math.Floor(tuners)))), slotLimit,
		mediaproc.QueueLimit, nil, vod.operationalAggregate)
}

func operationalMetricsRoutes(metrics *opsmetrics.Registry) []api.Route {
	handle := func(r *api.Request) (api.Response, error) {
		if err := operationalMetricsFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
		if r.HTTP.Method != http.MethodGet {
			return api.Response{}, api.Fail(405, "Server metrics are read-only.")
		}
		admin := func(s *api.Scope) error {
			if s.Profile.AccountID == api.DemoHousehold {
				return api.Fail(403, "Demo profiles cannot read server metrics. Use a native administrator.")
			}
			_, err := s.RequireAdministrator()
			return err
		}
		if err := r.Read(admin); err != nil {
			return api.Response{}, err
		}
		if len(r.QueryPairs()) != 0 {
			return api.Response{}, api.Fail(400, "Server metrics take no query parameters.")
		}
		payload, err := json.Marshal(metrics.Snapshot())
		if err != nil {
			return api.Response{}, api.Fail(500, "Server metrics are unavailable right now.")
		}
		if err := r.Read(admin); err != nil {
			return api.Response{}, err
		}
		return api.Response{Status: http.StatusOK, CacheControl: "private, no-store", Payload: payload}, nil
	}
	suffix := func(r *api.Request) (api.Response, error) {
		if err := operationalMetricsFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	const notReady = "operational metrics requires explicit process-local monitoring selection"
	return []api.Route{
		{Group: OperationalMetricsGroup, Method: "*", Path: "manage/metrics", NotReady: notReady, Handle: handle, Start: func(k *api.Kernel) string {
			metrics.Start()
			k.Go(metrics.Run)
			return ""
		}},
		{Group: OperationalMetricsGroup, Method: "*", Path: "manage/metrics/*", NotReady: notReady, Handle: suffix},
	}
}

func (v vodRoutes) operationalAggregate() *opsmetrics.VOD {
	cache := v.metricsCache.Load()
	if cache == nil {
		return nil
	}
	stats := cache.stats()
	active, queued := cache.runner.Load()
	return &opsmetrics.VOD{
		Active: active, Queued: queued, Files: stats.Entries, Hits: stats.Hits, Renders: stats.Renders,
		Allocated: stats.Used, Reserved: stats.Reserved, Maximum: stats.Maximum,
	}
}
