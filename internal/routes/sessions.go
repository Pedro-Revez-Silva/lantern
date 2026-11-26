package routes

import (
	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

type sessions struct {
	env nodeenv.Options
}

func (h sessions) bootstrap(r *api.Request) (api.Response, error) {
	var body bootstrapBody
	err := r.ReadSession(func(s *api.Session) (err error) {
		body, err = bootstrapOf(s, h.env, r.Device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(body), nil
}
