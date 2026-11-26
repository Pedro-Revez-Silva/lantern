package frontdoor

import (
	"net/http"
	"net/netip"
	"strings"
	"sync"
)

type clientKey = netip.Prefix

func clientOf(r *http.Request, plan requestPlan) clientKey {
	address, err := netip.ParseAddr(plan.peer)
	if plan.trustedPeer {
		if appended, ok := lastForwardedFor(r.Header); ok {
			address, err = appended, nil
		}
	}
	if err != nil {
		return clientKey{}
	}
	address = address.WithZone("").Unmap()
	bits := 32
	if address.Is6() {
		bits = 64
	}
	key, _ := address.Prefix(bits)
	return key
}

func lastForwardedFor(header http.Header) (netip.Addr, bool) {
	values := header.Values("X-Forwarded-For")
	if len(values) == 0 {
		return netip.Addr{}, false
	}
	entries := strings.Split(values[len(values)-1], ",")
	address, err := netip.ParseAddr(strings.TrimSpace(entries[len(entries)-1]))
	return address, err == nil
}

type clientLimiter struct {
	mu     sync.Mutex
	limit  int
	active map[clientKey]int
}

func newClientLimiter(limit int) *clientLimiter {
	return &clientLimiter{limit: limit, active: map[clientKey]int{}}
}

func (l *clientLimiter) acquire(key clientKey) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.active[key] >= l.limit {
		return false
	}
	l.active[key]++
	return true
}

func (l *clientLimiter) release(key clientKey) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.active[key] <= 1 {
		delete(l.active, key)
		return
	}
	l.active[key]--
}
