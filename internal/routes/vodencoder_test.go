package routes

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"testing"

	"lantern/internal/nodeenv"
)

func TestVODEncoderStatusIsAdminOnlyAndDoesNotProbe(t *testing.T) {
	f := newSessionControlWithPlayback(t, nodeenv.Playback{Encoder: "unsupported"})
	if result := recorderVOD(f.handler, "GET", "/api/manage/encoder", memberToken, ""); result.Code != 403 {
		t.Fatalf("member encoder status returned %d", result.Code)
	}
	result := recorderVOD(f.handler, "GET", "/api/manage/encoder", ownerToken, "")
	var status encoderStatus
	if result.Code != 200 || json.Unmarshal(result.Body.Bytes(), &status) != nil ||
		status.Configured != "invalid" || status.Error == nil || *status.Error != invalidEncoderBackend ||
		status.VAAPI != nil || len(status.SoftwareOnly) != 4 || f.v.runner.Started() != 0 {
		t.Fatalf("unexpected encoder status: %d %s", result.Code, result.Body.String())
	}
	for i := range 7 {
		want := 409
		if i == 6 {
			want = 429
		}
		result := recorderVOD(f.handler, "POST", "/api/manage/encoder/check", ownerToken, "")
		if result.Code != want {
			t.Fatalf("check %d returned %d, want %d", i, result.Code, want)
		}
	}
}

func TestVODEncoderChecksShareAProcessingSlot(t *testing.T) {
	const device = "/dev/dri/renderD9999"
	if _, err := os.Stat(device); !os.IsNotExist(err) {
		t.Skip("the missing render node fixture is present")
	}
	f := newSessionControlWithPlayback(t, nodeenv.Playback{Encoder: "vaapi", VAAPIDevice: device, Concurrency: "1"})
	if err := f.v.ensureEncoder(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	slot, err := f.v.runner.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer slot.Release()
	results := make(chan *httptest.ResponseRecorder, 2)
	request := func() { results <- recorderVOD(f.handler, "POST", "/api/manage/encoder/check", ownerToken, "") }
	go request()
	observeVODState(t, func() bool {
		_, queued := f.v.runner.Load()
		return queued == 1 && f.v.encoder.snapshot().VAAPI.State == "checking"
	})
	check, err := f.v.beginEncoderCheck(false)
	if err != nil {
		t.Fatal(err)
	}
	forced, err := f.v.beginEncoderCheck(true)
	if err != nil || check == nil || forced != check {
		t.Fatal("the two callers did not join the same check", err)
	}
	slot.Release()
	result := <-results
	var state encoderStatus
	if result.Code != 200 || json.Unmarshal(result.Body.Bytes(), &state) != nil || state.VAAPI == nil ||
		state.VAAPI.State != "unavailable" || state.VAAPI.Failure == nil || *state.VAAPI.Failure != "device-missing" ||
		state.VAAPI.CheckedAt == nil || state.VAAPI.Device != device || f.v.runner.Started() != 0 {
		t.Fatalf("unexpected failed check: %d %s", result.Code, result.Body.String())
	}
	result = recorderVOD(f.handler, "POST", "/api/playback", ownerToken, `{"fileId":"movie","mode":"auto"}`)
	if result.Code != 503 {
		t.Fatalf("unavailable hardware start returned %d %s", result.Code, result.Body.String())
	}
}
