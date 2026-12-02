package routes

import (
	"math"
	"net/http"
	"testing"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/store/storetest"
)

func TestHistoryPreviewExpiryUsesStoredMilliseconds(t *testing.T) {
	f := newFixture(t)
	const preview = "a0000000000000000000000000000000"
	storetest.Exec(t, f.raw, `INSERT INTO history_import_previews
		(id,profile_id,server_key,source_key,label,snapshot,state,created_at,expires_at)
		VALUES (?,'owner','server','source','Viewer','{}','pending',?,?)`, preview, now, now+60000)
	for _, tt := range []struct {
		stored  any
		expired bool
	}{
		{0, true},
		{-1, true},
		{float64(now) + 0.25, false},
		{float64(now) - 0.25, true},
		{1<<53 - 1, false},
		{1e308, false},
		{math.Inf(1), false},
		{math.Inf(-1), true},
		{"bad", false},
		{"0x10", true},
		{"", true},
	} {
		storetest.Exec(t, f.raw, "UPDATE history_import_previews SET expires_at=?,state='pending'", tt.stored)
		var refusal error
		err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
			row, err := firstRow(b, "SELECT * FROM history_import_previews WHERE id=?", preview)
			if err != nil {
				return err
			}
			return checkHistoryLive(b.As(api.Profile{}), row, now, &refusal)
		})
		if err != nil {
			t.Fatal(err)
		}
		if (refusal != nil) != tt.expired {
			t.Errorf("expires_at=%v, got %v, want expired %t", tt.stored, refusal, tt.expired)
		}
	}
}

func TestDeliveryClaimUsesNodeStoredAttemptArithmetic(t *testing.T) {
	f := deliveryFixture(t)
	r := newRecipient(t, func(w http.ResponseWriter, _ int) { w.WriteHeader(204) })
	worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	if err := worker.enqueuePass(t.Context()); err != nil {
		t.Fatal(err)
	}
	due, err := worker.due(t.Context())
	if err != nil || len(due) != 1 {
		t.Fatalf("due %v, error %v", due, err)
	}
	for _, tt := range []struct {
		value any
		want  float64
	}{
		{0, 1},
		{-1, 1},
		{1.5, 2.5},
		{1<<53 - 1, 1 << 53},
		{1e308, 1e308},
		{math.Inf(1), math.Inf(1)},
		{math.Inf(-1), 1},
		{"0x1", 17},
		{"", 1},
	} {
		storetest.Exec(t, f.raw, "UPDATE notification_deliveries SET attempts=?,state='queued',next_at=?,lease_until=0", tt.value, now)
		claimed, err := worker.claim(t.Context(), due[0])
		if err != nil || claimed == nil || claimed.attempts != tt.want {
			t.Errorf("attempts=%v: claim %+v, error %v, want %g attempts", tt.value, claimed, err, tt.want)
		}
	}
}
