package routes

import (
	"net/http"
	"strings"

	"lantern/internal/api"
)

func recordingEmptyComponent(path string) bool {
	tail, ok := strings.CutPrefix(path, "recordings/")
	if !ok {
		return false
	}
	recording, remainder, hasSection := strings.Cut(tail, "/")
	section, _, _ := strings.Cut(remainder, "/")
	return recording == "" || hasSection && section == ""
}

func (d *DVRCapture) emptyComponent(r *api.Request) (api.Response, error) {
	recording, remainder, _ := strings.Cut(r.Param("alias"), "/")
	section, _, _ := strings.Cut(remainder, "/")
	method := r.HTTP.Method
	if method == http.MethodGet && section == "" {
		var dto recordingDTO
		err := r.Read(func(s *api.Scope) error {
			var err error
			dto, err = d.live.env.details(s, s.Profile, recording)
			return err
		})
		if err != nil {
			return api.Response{}, err
		}
		return api.JSON(dto), nil
	}
	if recording == "" && (method == http.MethodGet || method == http.MethodHead) {
		switch section {
		case "master.m3u8", "track", "asset":
			return api.Response{}, api.Fail(404, messageRecordingGone)
		}
	}
	if recording == "" && method == http.MethodPost {
		switch section {
		case "schedule":
			return d.schedule(r)
		case "priority":
			return d.priority(r)
		case "control":
			return d.control(r)
		case "metadata":
			return d.metadata(r)
		case "progress":
			return recordingRoutes{env: d.live.env}.progress(r)
		}
	}
	return api.Response{}, api.Fail(404, "Unknown recording endpoint.")
}
