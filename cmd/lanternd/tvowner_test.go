package main

import (
	"log/slog"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
)

func TestTVGroupsUseOneTunerOwner(t *testing.T) {
	for _, test := range []struct {
		name              string
		owner             string
		groups            []string
		programSelections string
		want              tvSelection
		refuse            string
	}{
		{name: "Node default"},
		{name: "Node and bridged guide", owner: "node", groups: []string{"tv-guide"}},
		{name: "playback", owner: "lanternd", groups: []string{routes.TVPlaybackGroup, "tv-guide"}, want: tvSelection{playback: true}},
		{name: "refresh", owner: "lanternd", groups: []string{routes.TVRefreshGroup}, want: tvSelection{guide: true}},
		{name: "both", owner: "lanternd", groups: []string{routes.TVPlaybackGroup, routes.TVRefreshGroup}, want: tvSelection{playback: true, guide: true}},
		{name: "capture and guide", owner: "lanternd", groups: []string{routes.TVRefreshGroup, routes.DVRCaptureGroup}, want: tvSelection{guide: true, capture: true}},
		{name: "capture with selected MPEG programme", owner: "lanternd", groups: []string{routes.TVRefreshGroup, routes.DVRCaptureGroup},
			programSelections: `[{"channelId":"tv-000000000000000000000001","sourceRevision":"23000000000000000000000000000000","programmeId":7}]`,
			want:              tvSelection{guide: true, capture: true}},
		{name: "capture without native guide", owner: "lanternd", groups: []string{routes.TVPlaybackGroup, routes.DVRCaptureGroup}, refuse: "requires explicit tv-dvr"},
		{name: "Node owner with capture", owner: "node", groups: []string{routes.TVRefreshGroup, routes.DVRCaptureGroup}, refuse: "requires explicit tv-playback or tv-dvr"},
		{name: "native owner without groups", owner: "lanternd", refuse: "requires explicit tv-playback or tv-dvr"},
		{name: "Node owner with playback", groups: []string{routes.TVPlaybackGroup}, refuse: "requires explicit tv-playback or tv-dvr"},
		{name: "Node owner with refresh", owner: "node", groups: []string{routes.TVRefreshGroup}, refuse: "requires explicit tv-playback or tv-dvr"},
		{name: "two guide publishers", owner: "lanternd", groups: []string{routes.TVRefreshGroup, "tv-guide"}, refuse: "cannot be selected together"},
		{name: "unknown owner", owner: "invalid", refuse: "must be node or lanternd"},
	} {
		t.Run(test.name, func(t *testing.T) {
			env := nodeenv.Options{TV: nodeenv.TV{TunerOwner: test.owner, ProgramSelections: test.programSelections}}
			got, err := tvOwnership(env, api.Selection{All: true, Groups: test.groups})
			if test.refuse != "" {
				if err == nil || !strings.Contains(err.Error(), test.refuse) {
					t.Fatalf("wanted %q, got %v", test.refuse, err)
				}
			} else if got != test.want || err != nil {
				t.Fatalf("wanted %+v, got %+v and %v", test.want, got, err)
			}
		})
	}
}

func TestStandaloneFallbackLeavesTVWriterChecksInPlace(t *testing.T) {
	for _, test := range []struct {
		name   string
		owner  string
		mixed  bool
		omit   []string
		refuse string
	}{
		{name: "both guide implementations selected", owner: config.SchemaOwnerGo, refuse: "tv-dvr and the Node-backed tv-guide cannot be selected together"},
		{name: "Go guide and programme routes replace the bridge", owner: config.SchemaOwnerGo, omit: []string{"tv-guide"}, refuse: "metadata cutover requires the initialized metadata schema"},
		{name: "mixed runtime keeps the bridge requirement", owner: config.SchemaOwnerNode, mixed: true, omit: []string{"tv-guide"}, refuse: "api-fallback requires every other route group; enable tv-guide"},
		{name: "reduced profile can omit the programme routes", owner: config.SchemaOwnerGo, omit: []string{"tv-guide", routes.DVRCaptureGroup}, refuse: "metadata cutover requires the initialized metadata schema"},
	} {
		t.Run(test.name, func(t *testing.T) {
			cfg := backgroundTVConfig(t)
			cfg.SchemaOwner = test.owner
			if test.mixed {
				cfg.Upstream = &url.URL{Scheme: "http", Host: "127.0.0.1:47897"}
			}
			t.Setenv("LANTERN_TV_TUNER_OWNER", "lanternd")
			t.Setenv("LANTERN_FILE_RECORD_OWNER", "lanternd")
			t.Setenv("LANTERN_BACKGROUND_WORK_OWNER", "lanternd")
			t.Setenv("LANTERN_SUBTITLE_REQUEST_OWNER", "lanternd")
			env := nodeenv.Load(os.LookupEnv)
			cfg.NativeRoutes.Groups = api.Groups(slices.Concat(routes.NewMetadataService(os.LookupEnv, env.Media).Routes(), routes.All(env)))
			cfg.NativeRoutes.Groups = slices.DeleteFunc(cfg.NativeRoutes.Groups, func(group string) bool { return slices.Contains(test.omit, group) })
			_, closeRoutes, err := nativeRoutes(t.Context(), cfg, slog.New(slog.DiscardHandler))
			if closeRoutes != nil {
				closeRoutes()
			}
			if err == nil || !strings.Contains(err.Error(), test.refuse) {
				t.Fatalf("wanted %q, got %v", test.refuse, err)
			}
		})
	}
}
