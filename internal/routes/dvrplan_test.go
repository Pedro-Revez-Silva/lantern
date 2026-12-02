package routes

import (
	"encoding/json"
	"net/http"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store/storetest"
)

func TestDVRPlanOmitsForecastFieldsForNonNumericEnd(t *testing.T) {
	f := newCaptureFixture(t, http.NotFound)
	f.seedRecording("ordinary", "scheduled", now+30000, now+60000, 0, "")
	f.seedRecording("after", "scheduled", now+30000, now+60000, 0, "")
	f.seedRecording("before", "scheduled", now+30000, now+60000, 0, "")
	f.seedRecording("malformed", "scheduled", now+30000, now+60000, 0, "")
	f.seedRecording("expired", "scheduled", now-10000, now, 0, "")
	f.seedRecording("expired-fractional", "scheduled", now-10000, now, 0, "")
	f.seedRecording("live-fractional", "scheduled", now-10000, now, 0, "")
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET ends_at=? WHERE id='after'", float64(now+60000)+0.5)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET ends_at=? WHERE id='before'", float64(now+60000)-0.5)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET ends_at='unknown' WHERE id='malformed'")
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET ends_at=? WHERE id='expired-fractional'", float64(now)-0.5)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET ends_at=? WHERE id='live-fractional'", float64(now)+0.5)
	items := dvrPlanItems(t, f)
	if len(items) != 5 {
		t.Fatalf("plan items %v", items)
	}
	for i, item := range items {
		if item["endsAt"] != "unknown" {
			start := float64(now + 30000)
			if item["id"] == "live-fractional" {
				start = float64(now)
			}
			if item["state"] != "ready" || item["captureStartsAt"] != start {
				t.Errorf("control item %d: %+v", i, item)
			}
			continue
		}
		for _, k := range []string{"id", "state", "captureStartsAt"} {
			if _, found := item[k]; found {
				t.Errorf("malformed window has %s=%v, Node omits it", k, item[k])
			}
		}
	}
}

func TestDVRPlanPreservesValidStartsBesideNonNumericStart(t *testing.T) {
	f := newCaptureFixture(t, http.NotFound)
	f.seedRecording("ordinary", "scheduled", now+30000, now+60000, 0, "")
	f.seedRecording("earlier", "scheduled", now+30000, now+60000, 0, "")
	f.seedRecording("later", "scheduled", now+30000, now+60000, 0, "")
	f.seedRecording("unknown", "scheduled", now+20000, now+45000, 0, "")
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET starts_at=? WHERE id='earlier'", float64(now+30000)-0.5)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET starts_at=? WHERE id='later'", float64(now+30000)+0.5)
	storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET starts_at='unknown' WHERE id='unknown'")
	want := map[string]float64{"ordinary": float64(now + 30000), "earlier": float64(now+30000) - 0.5, "later": float64(now+30000) + 0.5, "unknown": float64(now)}
	for _, item := range dvrPlanItems(t, f) {
		id, _ := item["id"].(string)
		start, found := want[id]
		if !found || item["captureStartsAt"] != start || item["state"] != "ready" {
			t.Errorf("plan item %v, want %s ready at %v", item, id, start)
		}
		delete(want, id)
	}
	if len(want) != 0 {
		t.Errorf("missing forecasts %v", want)
	}
}

func dvrPlanItems(t *testing.T, f *captureFixture) []map[string]any {
	t.Helper()
	dvr := &DVRCapture{live: f.live}
	var forecast dvrPlanResult
	err := f.kernel.BackgroundRead(t.Context(), func(b *api.Background) error {
		p, _, err := b.LiveProfile("owner")
		if err != nil {
			return err
		}
		forecast, err = dvr.forecast(&b.As(p).Scope)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	body, err := jsjson.Marshal(forecast)
	if err != nil {
		t.Fatal(err)
	}
	var result struct{ Items []map[string]any }
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatal(err)
	}
	return result.Items
}
