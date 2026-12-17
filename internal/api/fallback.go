package api

import (
	"io"
	"net/http"
	"strconv"
	"strings"

	"lantern/internal/frontdoor"
)

const unknownEndpoint = "Unknown endpoint."

func writeGenericNotFound(w http.ResponseWriter, r *http.Request) {
	const payload = `{"error":"Not found."}`
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Type", "application/json")
	h.Set("X-Content-Type-Options", "nosniff")
	if r.Method != http.MethodHead {
		h.Set("Content-Length", strconv.Itoa(len(payload)))
	}
	w.WriteHeader(http.StatusNotFound)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, payload)
	}
}

func ReservedNotFound(w http.ResponseWriter, r *http.Request) {
	writeGenericNotFound(w, r)
}

func (k *Kernel) fallback(r *http.Request, pathname, path string, handle Handler) http.Handler {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPatch, http.MethodDelete:
	default:
		return http.HandlerFunc(frontdoor.UnsupportedAPIMethod)
	}
	if pathname == "/api/health" && r.Method == http.MethodGet {
		return k.proceed(&Request{HTTP: r, kernel: k}, func(*Request) (Response, error) {
			return JSON(struct {
				OK bool `json:"ok"`
			}{true}), nil
		})
	}
	request, err := k.admit(r, SessionAccess, nil)
	if err != nil {
		return k.refuse(err)
	}
	if strings.HasPrefix(path, "auth/") && request.LanternDeviceHeader() {
		return k.refuse(Fail(403, "Manage TV sign-ins from household settings."))
	}
	if strings.HasPrefix(path, "auth/oidc/") {
		return k.refuse(Fail(404, "Single sign-on is not enabled on this server."))
	}
	if path == "auth/setup" && r.Method != http.MethodPost {
		return k.refuse(Fail(405, "Use POST."))
	}
	if strings.HasPrefix(path, "auth/") && r.Method == http.MethodPost {
		return k.refuse(Fail(404, unknownEndpoint))
	}
	if request.Device == "" {
		return k.refuse(Fail(401, MessageSignIn))
	}
	ctx := r.Context()
	profile, err := k.active(ctx, k.store, request.Device)
	if err != nil {
		return k.refuse(err)
	}
	if err := k.touchGrant(ctx, request.Device, profile.AccountID); err != nil {
		return k.refuse(err)
	}
	if err := expectProfile(r, profile); err != nil {
		return k.refuse(err)
	}
	request.Profile = profile
	return k.proceed(request, handle)
}
