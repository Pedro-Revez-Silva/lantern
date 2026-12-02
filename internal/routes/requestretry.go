package routes

import (
	"errors"

	"lantern/internal/api"
)

func (h requestItems) inspectRetry(r *api.Request) (bool, error) {
	err := r.Read(func(s *api.Scope) error {
		_, err := h.details(s, r.Param("title"))
		return err
	})
	if errors.Is(err, api.ErrUnproven) {
		return true, nil
	}
	return false, err
}

func (h requestItems) retry(r *api.Request) (api.Response, error) {
	return h.simulate(r, "requested", nil, true)
}

func (h requestItems) simulate(r *api.Request, status string, progress any, retry bool) (api.Response, error) {
	title := r.Param("title")
	if err := r.Write(func(w *api.Writing) error {
		request, err := h.details(&w.Scope, title)
		if err != nil {
			return err
		}
		if !request.CanSimulate {
			return api.Fail(403, "Acquisition previews are only available to the demo household owner.")
		}
		if request.Status == "withdrawn" || request.Availability == "ready" {
			return api.Fail(409, "Only active requests without a playable file can be simulated.")
		}
		kind := status
		if retry {
			kind = "retry"
		}
		if retry && request.Status != "failed" {
			return api.Fail(409, "This request does not need a retry.")
		}
		if _, err := w.Exec(`INSERT INTO acquisition_previews (title_id,status,progress) VALUES (?,?,?)
			ON CONFLICT(title_id) DO UPDATE SET status=excluded.status,progress=excluded.progress,updated_at=CURRENT_TIMESTAMP`, title, status, progress); err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO request_events (id,title_id,kind,simulated) VALUES (?,?,?,1)", newID(), title, kind)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	var result *requestItem
	err := r.Read(func(s *api.Scope) error {
		var err error
		result, err = h.details(s, title)
		return err
	})
	return api.JSON(result), err
}
