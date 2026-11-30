package routes

import (
	"net/http"
	"strings"

	"lantern/internal/api"
	"lantern/internal/frontdoor"
	"lantern/internal/nodepath"
)

func operatorAPIMethod(r *http.Request) bool {
	return r.Method != http.MethodOptions && frontdoor.APIMethod(r.Method)
}

func operatorPreflight(group, base string, prefix bool) api.Route {
	return api.Route{
		Group: group,
		MatchPath: func(r *http.Request) bool {
			if r.Method != http.MethodOptions {
				return false
			}
			pathname := nodepath.Pathname(r)
			path, ok := nodepath.APIPath(pathname)
			return ok && nodepath.Decodable(pathname) && (path == base || prefix && strings.HasPrefix(path, base+"/"))
		},
		ClaimOpen: func(r *api.Request) (http.Handler, bool) {
			return api.ReservedRouteProtocol(r.HTTP.Method, true), true
		},
	}
}
