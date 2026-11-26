package frontdoor

import (
	"net/http"

	"lantern/internal/nodepath"
)

func nodePathname(r *http.Request) string {
	return nodepath.Pathname(r)
}

func nodeAPIPath(pathname string) (string, bool) {
	return nodepath.APIPath(pathname)
}
