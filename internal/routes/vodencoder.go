package routes

import (
	"context"
	"errors"
	"net/http"
	"os"
	"sync"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/mediaproc"
	"lantern/internal/nodeenv"
	"lantern/internal/vod"
)

const (
	invalidEncoderBackend = "LANTERN_VOD_ENCODER has an unsupported value. Set it to software or vaapi, then restart Lantern."
	invalidEncoderDevice  = "LANTERN_VAAPI_DEVICE must name a DRM render node such as /dev/dri/renderD128. Correct it, then restart Lantern."
	vaapiUnavailable      = "Hardware video encoding is configured but unavailable on this server, and Lantern does not switch to software automatically. Choose Original, or ask the administrator to check Server status."
	vaapiRenderFailed     = "Hardware video encoding failed for this part of the video. Lantern did not switch to software. Choose Original, or ask the administrator to check Server status."
	encoderChanged        = "The video encoder setting changed. Reopen playback."
)

var encoderCheckFamily = rateFamily{Bucket: "vod-encoder-check:", Limit: 6, Group: "vod", Members: []familyMember{
	{Node: "http.ts: if (path === 'manage/encoder/check' && method === 'POST') {", Routes: []string{"POST manage/encoder/check"}},
}}

type encoderConfig struct {
	backend string
	problem string
	device  string
}

func playbackEncoderConfig(config nodeenv.Playback) encoderConfig {
	setting := jsstring.Trim(config.Encoder)
	if setting == "" || setting == "software" {
		return encoderConfig{backend: "software"}
	}
	if setting != "vaapi" {
		return encoderConfig{backend: "invalid", problem: invalidEncoderBackend}
	}
	device := jsstring.Trim(config.VAAPIDevice)
	if device == "" {
		device = "/dev/dri/renderD128"
	}
	if !vod.RenderNode(device) {
		return encoderConfig{backend: "invalid", problem: invalidEncoderDevice}
	}
	return encoderConfig{backend: "vaapi", device: device}
}

type softwareEncoderReason struct {
	ID     string `json:"id"`
	Label  string `json:"label"`
	Reason string `json:"reason"`
}

var softwareEncoderReasons = []softwareEncoderReason{
	{"hdr", "HDR sources", "HDR tone mapping runs in the software filter chain."},
	{"burn-in", "Burned-in captions", "Bitmap captions are composited in software before encoding."},
	{"range", "Reviewed episode ranges", "Frame-exact range trimming keeps its verified software clock."},
	{"parts", "Episodes joined from several files", "Each file’s exact join on the episode clock is verified on the software path."},
}

type vaapiStatus struct {
	Device        string  `json:"device"`
	State         string  `json:"state"`
	CheckedAt     *int64  `json:"checkedAt"`
	Failure       *string `json:"failure"`
	Renders       int     `json:"renders"`
	Failures      int     `json:"failures"`
	LastFailureAt *int64  `json:"lastFailureAt"`
}

type encoderStatus struct {
	Configured   string                  `json:"configured"`
	Error        *string                 `json:"error"`
	VAAPI        *vaapiStatus            `json:"vaapi"`
	SoftwareOnly []softwareEncoderReason `json:"softwareOnly"`
}

type encoderCheck struct {
	done chan struct{}
	err  error
}

type vodEncoder struct {
	mu     sync.Mutex
	config encoderConfig
	status vaapiStatus
	prefix string
	check  *encoderCheck
	closed bool
}

func newVODEngine(config nodeenv.Playback) *vodEncoder {
	choice := playbackEncoderConfig(config)
	return &vodEncoder{config: choice, status: vaapiStatus{Device: choice.device, State: "unchecked"}}
}

func (e *vodEncoder) snapshot() encoderStatus {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := encoderStatus{Configured: e.config.backend, SoftwareOnly: softwareEncoderReasons}
	switch e.config.backend {
	case "invalid":
		out.Error = &e.config.problem
	case "vaapi":
		status := e.status
		out.VAAPI = &status
	}
	return out
}

func (e *vodEncoder) codec(device string) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.status.Device != device || e.status.State != "available" {
		return "", api.Fail(503, vaapiUnavailable)
	}
	return e.prefix, nil
}

func (v vodRoutes) ensureEncoder(ctx context.Context, force bool) error {
	check, err := v.beginEncoderCheck(force)
	if err != nil || check == nil {
		return err
	}
	select {
	case <-check.done:
		return check.err
	case <-ctx.Done():
		return api.Fail(499, messageRequestCancelled)
	}
}

func (v vodRoutes) beginEncoderCheck(force bool) (*encoderCheck, error) {
	e := v.encoder
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return nil, api.Fail(499, messageServerStopping)
	}
	check := e.check
	if check == nil {
		if !force && (e.status.State == "available" ||
			e.status.State == "unavailable" && e.status.CheckedAt != nil && v.kernel.Now()-*e.status.CheckedAt < 60000) {
			return nil, nil
		}
		v.metricsCache.Store(v.cache)
		previous := e.status.State
		e.status.State = "checking"
		check = &encoderCheck{done: make(chan struct{})}
		e.check = check
		if !v.tasks.Go(func() { v.finishEncoderCheck(e, check, previous) }) {
			e.status.State = previous
			e.check = nil
			return nil, api.Fail(499, messageServerStopping)
		}
	}
	return check, nil
}

func (v vodRoutes) finishEncoderCheck(e *vodEncoder, check *encoderCheck, previous string) {
	slot, err := v.runner.Acquire(v.life)
	var prefix, failure string
	if err == nil {
		defer slot.Release()
		prefix, failure = v.testEncoder(slot, e.config.device)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	check.err = mapped(err)
	if err != nil {
		e.status.State = previous
	} else {
		now := v.kernel.Now()
		e.status.CheckedAt = &now
		e.prefix = prefix
		e.status.State, e.status.Failure = "available", nil
		if failure != "" {
			e.status.State, e.status.Failure = "unavailable", &failure
		}
	}
	e.check = nil
	close(check.done)
}

func (v vodRoutes) testEncoder(slot *mediaproc.Slot, device string) (prefix, failure string) {
	info, err := os.Stat(device)
	if err != nil {
		return "", "device-missing"
	}
	if info.Mode()&os.ModeCharDevice == 0 {
		return "", "device-invalid"
	}
	if unix.Access(device, unix.R_OK|unix.W_OK) != nil {
		return "", "device-permission"
	}
	job, err := vod.VAAPIEncodeCheck(device)
	if err != nil {
		return "", "device-invalid"
	}
	if v.runner.Available(mediaproc.FFmpeg) != nil {
		return "", "ffmpeg-missing"
	}
	encoded, err := v.runner.RunEncoderCheck(v.life, slot, job)
	if err != nil {
		return "", encoderFailure(err, "driver-failed")
	}
	if len(encoded) < 188 || encoded[0] != 0x47 || v.runner.Available(mediaproc.FFprobe) != nil {
		return "", "output-invalid"
	}
	decoded, err := v.runner.RunEncoderCheck(v.life, slot, vod.VAAPIDecodeCheck([]byte(encoded)))
	if err != nil {
		return "", encoderFailure(err, "output-invalid")
	}
	if prefix = vod.VAAPICodecPrefix(decoded); prefix == "" {
		return "", "output-invalid"
	}
	return prefix, ""
}

func encoderFailure(err error, fallback string) string {
	if errors.Is(err, mediaproc.ErrEncoderMissing) {
		if fallback == "driver-failed" {
			return "encoder-missing"
		}
		return fallback
	}
	var known *mediaproc.Failure
	if errors.As(err, &known) {
		switch known.Message {
		case mediaproc.MessageCancelled:
			return "cancelled"
		case mediaproc.MessageTooSlow:
			return "timeout"
		case mediaproc.MessageOutputTooLarge:
			return "output-invalid"
		}
	}
	return fallback
}

func (v vodRoutes) checkEncoder(s *vodSession) error {
	current, err := v.encoderFor(s.dto.hdr, s.caption != nil, s.src.reviewed != nil, s.parts != nil)
	if err != nil {
		return err
	}
	if current.backend != s.encoder.backend || current.device != s.encoder.device {
		return api.Fail(409, encoderChanged)
	}
	if current.backend == "vaapi" {
		_, err = v.encoder.codec(current.device)
	}
	return err
}

func (e *vodEncoder) renderResult(device string, err error, now int64) error {
	var failure *mediaproc.Failure
	if errors.As(err, &failure) && failure.Status == 499 {
		return err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.status.Device == device {
		if err == nil {
			e.status.Renders++
		} else {
			e.status.Failures++
			e.status.LastFailureAt = &now
		}
	}
	if failure != nil && failure.Status == 503 && failure.Message == mediaproc.MessageNotConverted {
		return api.Fail(503, vaapiRenderFailed)
	}
	return err
}

func (v vodRoutes) manageEncoder(r *api.Request) (api.Response, error) {
	check := func(scope *api.Scope) error {
		_, err := scope.RequireAdministrator()
		return err
	}
	if err := r.Read(check); err != nil {
		return api.Response{}, err
	}
	if r.HTTP.Method == http.MethodPost {
		if err := encoderCheckFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
		if v.encoder.config.backend != "vaapi" {
			return api.Response{}, api.Fail(409, "Hardware video encoding is not configured on this server.")
		}
		if err := v.ensureEncoder(r.Context(), true); err != nil {
			return api.Response{}, err
		}
		if err := r.Read(check); err != nil {
			return api.Response{}, err
		}
	}
	return api.Response{Status: 200, Body: v.encoder.snapshot(), CacheControl: vodPrivate}, nil
}
