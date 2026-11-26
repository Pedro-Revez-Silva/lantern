package frontdoor

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"strings"

	"lantern/internal/origin"
)

type peerTrust []netip.Prefix

func (t peerTrust) peer(r *http.Request) (string, bool) {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return "", false
	}
	address, err := netip.ParseAddr(host)
	if err != nil {
		return host, false
	}
	address = address.WithZone("").Unmap()
	for _, prefix := range t {
		if prefix.Contains(address) {
			return address.String(), true
		}
	}
	return address.String(), false
}

type originPolicy struct {
	public origin.Origin
	trust  peerTrust
}

type requestPlan struct {
	peer        string
	trustedPeer bool
	node        origin.Origin
	external    origin.Origin
}

type planKey struct{}

func withPlan(ctx context.Context, plan requestPlan) context.Context {
	return context.WithValue(ctx, planKey{}, plan)
}

func planFrom(ctx context.Context) requestPlan {
	plan, _ := ctx.Value(planKey{}).(requestPlan)
	return plan
}

func ExternalOrigin(r *http.Request) origin.Origin {
	return planFrom(r.Context()).external
}

func (p originPolicy) plan(r *http.Request) requestPlan {
	peer, trusted := p.trust.peer(r)
	plan := requestPlan{peer: peer, trustedPeer: trusted}
	node, err := origin.Canonical("http", r.Host)
	if err != nil {
		return plan
	}
	plan.node = node
	plan.external = node
	if p.servesPublicOrigin(r, trusted) {
		plan.external = p.public
	}
	return plan
}

func (p originPolicy) servesPublicOrigin(r *http.Request, trustedPeer bool) bool {
	if p.public.IsZero() {
		return false
	}
	asPublic, err := origin.Canonical(p.public.Scheme, r.Host)
	if err != nil || asPublic.Host != p.public.Host {
		return false
	}
	return !p.public.Secure() || (trustedPeer && forwardedHTTPS(r.Header))
}

func forwardedHTTPS(header http.Header) bool {
	values := header.Values("X-Forwarded-Proto")
	return len(values) == 1 && strings.EqualFold(strings.TrimSpace(values[0]), "https")
}

func (plan requestPlan) authoritative() bool {
	return plan.external != plan.node
}

func stateChanging(method string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	return true
}

type refusal struct {
	status  int
	message string
}

const (
	messageCrossOrigin = "Cross-origin requests are not allowed."
	messageOneOrigin   = "Send one Origin header."
)

var lanternCredential = regexp.MustCompile(`^Lantern(?:Device|Pair) `)

func (plan requestPlan) checkOrigin(r *http.Request) (refusal, bool) {
	if !plan.authoritative() {
		return refusal{}, false
	}
	values := r.Header.Values("Origin")
	switch {
	case len(values) == 0:
		return refusal{}, false
	case len(values) > 1:
		return refusal{http.StatusBadRequest, messageOneOrigin}, true
	case values[0] == plan.external.String():
		return refusal{}, false
	case values[0] == plan.node.String():
		return refusal{http.StatusForbidden, messageCrossOrigin}, true
	case stateChanging(r.Method) && nodeRefusesCrossOrigin(r):
		return refusal{http.StatusForbidden, messageCrossOrigin}, true
	}
	return refusal{}, false
}

func nodeRefusesCrossOrigin(r *http.Request) bool {
	path, ok := nodeAPIPath(nodePathname(r))
	if !ok || (path == "tv-pairing" && r.Method == http.MethodPost) {
		return false
	}
	if strings.Join(r.Header.Values("X-Lantern-Request"), ", ") != "1" {
		return false
	}
	return !lanternCredential.MatchString(strings.Join(r.Header.Values("Authorization"), ", "))
}

func (plan requestPlan) verifiedOrigin(header http.Header) bool {
	values := header.Values("Origin")
	return plan.authoritative() && len(values) == 1 && values[0] == plan.external.String()
}
