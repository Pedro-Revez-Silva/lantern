package api

import (
	"context"
	"errors"
	"io"
	"net/http"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/store"
)

const MaxBodyBytes = 16384

type Request struct {
	HTTP    *http.Request
	Device  string
	Profile Profile
	kernel  *Kernel
}

func (r *Request) Context() context.Context {
	return r.HTTP.Context()
}

func (r *Request) Store() *store.Store {
	return r.kernel.store
}

func (r *Request) Now() int64 {
	return r.kernel.now()
}

func (r *Request) Demo() bool {
	return r.kernel.demo
}

func (r *Request) CheckedProfile() (Profile, error) {
	fresh, err := r.kernel.active(r.Context(), r.Device)
	if err != nil {
		return Profile{}, err
	}
	if fresh.ID != r.Profile.ID {
		return Profile{}, Fail(409, MessageProfileSwitched)
	}
	return fresh, nil
}

func (r *Request) RateLimit(key string, maximum int) error {
	return r.kernel.limits.Hit(key, maximum)
}

func (r *Request) ReadJSON() (any, error) {
	if r.HTTP.ContentLength > MaxBodyBytes {
		return nil, Fail(413, MessageTooLarge)
	}
	raw, err := io.ReadAll(io.LimitReader(r.HTTP.Body, MaxBodyBytes+1))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return nil, Fail(413, MessageTooLarge)
	}
	if err != nil {
		return nil, err
	}
	if len(raw) > MaxBodyBytes {
		return nil, Fail(413, MessageTooLarge)
	}
	text := jsstring.DecodeStrippingBOM(raw)
	if text == "" {
		text = "{}"
	}
	value, err := jsjson.Parse(text)
	if err != nil {
		return nil, invalidFields()
	}
	return value, nil
}
