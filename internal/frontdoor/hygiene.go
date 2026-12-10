package frontdoor

import (
	"context"
	"net/http"
	"strings"
)

const (
	countedRateLimitHeader    = "X-Lantern-Counted-Rate-Limit"
	internalProxySecretHeader = "X-Lantern-Internal-Proxy-Secret"
)

var internalHeaders = []string{countedRateLimitHeader, internalProxySecretHeader}

type countedRateLimitKey struct{}

func MarkRateLimitCounted(r *http.Request, family string) {
	if family != "" {
		*r = *r.WithContext(context.WithValue(r.Context(), countedRateLimitKey{}, family))
	}
}

var protectedFromHopByHop = map[string]bool{
	"Origin":               true,
	"Cookie":               true,
	"Authorization":        true,
	"Host":                 true,
	"X-Lantern-Request":    true,
	"X-Lantern-Profile":    true,
	"Content-Length":       true,
	"Forwarded":            true,
	"X-Emby-Authorization": true,
	"X-Emby-Token":         true,
	"X-Mediabrowser-Token": true,
}

func nominatedProtectedHeader(header http.Header) (string, bool) {
	for _, value := range header.Values("Connection") {
		for _, token := range strings.Split(value, ",") {
			name := http.CanonicalHeaderKey(strings.TrimSpace(token))
			if protectedFromHopByHop[name] || strings.HasPrefix(name, "X-Forwarded-") {
				return name, true
			}
		}
	}
	return "", false
}

var forwardingAliases = []string{
	"Forwarded",
	"X-Real-Ip",
	"Cf-Connecting-Ip",
	"Cf-Connecting-Ipv6",
	"True-Client-Ip",
	"X-Client-Ip",
	"X-Cluster-Client-Ip",
	"Fastly-Client-Ip",
	"Client-Ip",
	"X-Original-Url",
	"X-Rewrite-Url",
	"X-Original-Host",
	"X-Host",
}

var replayKeys = []string{"Idempotency-Key", "X-Idempotency-Key"}

func cleanRequest(r *http.Request, plan requestPlan) {
	header := r.Header
	for _, name := range internalHeaders {
		header.Del(name)
		r.Trailer.Del(name)
	}
	if plan.verifiedOrigin(header) {
		header.Del("Origin")
	}
	for _, name := range replayKeys {
		header.Del(name)
	}
	prior := header.Values("X-Forwarded-For")
	for name := range header {
		if strings.HasPrefix(name, "X-Forwarded-") && (!plan.trustedPeer || !keptFromTrustedPeer[name]) {
			delete(header, name)
		}
	}
	for _, name := range forwardingAliases {
		header.Del(name)
	}
	if !plan.trustedPeer {
		prior = nil
		header.Set("X-Forwarded-Host", r.Host)
		header.Set("X-Forwarded-Proto", "http")
	}
	chain := append([]string(nil), prior...)
	if plan.peer != "" {
		chain = append(chain, plan.peer)
	}
	header.Del("X-Forwarded-For")
	if len(chain) > 0 {
		header.Set("X-Forwarded-For", strings.Join(chain, ", "))
	}
	if header.Get("X-Forwarded-Host") == "" {
		header.Set("X-Forwarded-Host", r.Host)
	}
	if header.Get("X-Forwarded-Proto") == "" {
		header.Set("X-Forwarded-Proto", "http")
	}
}

var forwardingHeaders = []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto"}

var keptFromTrustedPeer = map[string]bool{"X-Forwarded-For": true, "X-Forwarded-Host": true, "X-Forwarded-Proto": true}
