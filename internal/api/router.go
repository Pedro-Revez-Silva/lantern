package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lantern/internal/frontdoor"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

type Access int

const (
	ProfileAccess Access = iota
	DeviceAccess
	SessionAccess
	PairingAccess
	OpenAccess
)

type Route struct {
	Group       string
	Method      string
	Path        string
	Except      []string
	Where       func(path string) bool
	Access      Access
	Tables      []store.Table
	Ready       func(context.Context, store.Querier) (bool, error)
	ReadyReason string
	Withheld    string
	NotReady    string
	StartupOnly bool
	Always      bool
	LastResort  bool
	Start       func(*Kernel) string
	Count       *Count
	ProxyCount  *Count
	Inspect     func(*Request) (bool, error)
	Handle      Handler
	MatchPath   func(*http.Request) bool
	ClaimOpen   func(*Request) (http.Handler, bool)

	InspectWhenUnready bool
	FallbackOnError    error
}

type Count struct {
	When               func(*Request) bool
	Key                func(*Request) string
	Limit              int
	Before             func(*Request) error
	FallbackAfterCount bool
}

var KernelTables = []store.Table{
	{Name: "devices", Columns: []string{"token", "active_profile_id", "expires_at"}},
	{Name: "native_devices", Columns: []string{"device_token"}},
	{Name: "account_sessions", Columns: []string{"device_token", "account_id", "last_seen_at", "expires_at"}},
	{Name: "accounts", Columns: []string{"id", "name", "username", "is_admin", "can_request", "can_record", "age_limit", "disabled", "created_at"}},
	{Name: "profiles", Columns: []string{"id", "account_id", "name", "avatar", "age_limit", "can_request", "can_record", "pin", "is_manager", "disabled"}},
}

func Groups(routes []Route) []string {
	var groups []string
	for _, route := range routes {
		if !slices.Contains(groups, route.Group) {
			groups = append(groups, route.Group)
		}
	}
	return groups
}

type Selection struct {
	All    bool
	Groups []string
}

func (s Selection) Validate(routes []Route, standalone bool) error {
	known := Groups(routes)
	var unknown []string
	for _, group := range s.Groups {
		if !slices.Contains(known, group) {
			unknown = append(unknown, group)
		}
	}
	if len(unknown) > 0 {
		return fmt.Errorf("unknown route group %s; the groups are %s", strings.Join(unknown, ", "), strings.Join(known, ", "))
	}
	if standalone {
		return nil
	}
	for _, route := range routes {
		if !route.LastResort || !s.includes(route.Group, notReady(routes, route.Group)) {
			continue
		}
		var missing []string
		for _, group := range known {
			if group != route.Group && !s.includes(group, notReady(routes, group)) {
				missing = append(missing, group)
			}
		}
		if len(missing) != 0 {
			return fmt.Errorf("%s requires every other route group; enable %s", route.Group, strings.Join(missing, ", "))
		}
	}

	return nil
}

func (s Selection) includes(group, notReady string) bool {
	return slices.Contains(s.Groups, group) || (s.All && notReady == "")
}

type Router struct {
	kernel      *Kernel
	routes      []claimed
	enabled     []string
	waiting     []string
	lastResort  Handler
	unavailable []claimed
}

type claimed struct {
	group      string
	method     string
	segments   []string
	except     []string
	where      func(string) bool
	access     Access
	ready      func(context.Context, store.Querier) (bool, error)
	reason     string
	count      *Count
	proxyCount *Count
	inspect    func(*Request) (bool, error)
	gate       *gate
	handle     Handler
	matchPath  func(*http.Request) bool
	claimOpen  func(*Request) (http.Handler, bool)

	inspectWhenUnready bool
	fallbackOnError    error
}

type gate struct {
	store   *store.Store
	tables  []store.Table
	ready   atomic.Bool
	mu      sync.Mutex
	checked time.Time
	state   atomic.Int32
}

const (
	readinessUnknown int32 = iota
	readinessNative
	readinessProxied
)

const recheckInterval = time.Second

func (g *gate) open(ctx context.Context) bool {
	if g.ready.Load() {
		return true
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.ready.Load() || time.Since(g.checked) < recheckInterval {
		return g.ready.Load()
	}
	g.checked = time.Now()
	missing, err := g.store.Missing(ctx, g.tables)
	if err == nil && len(missing) == 0 {
		g.ready.Store(true)
	}
	return g.ready.Load()
}

type Disabled struct {
	Group    string
	Missing  []string
	Waiting  bool
	Reason   string
	NotReady string
}

func NewRouter(ctx context.Context, kernel *Kernel, routes []Route, selection Selection) (*Router, []Disabled, error) {
	if err := selection.Validate(routes, kernel.standalone); err != nil {
		return nil, nil, err
	}
	router := &Router{kernel: kernel}
	var disabled []Disabled
	kernelMissing, err := kernel.store.Missing(ctx, KernelTables)
	if err != nil {
		return nil, nil, err
	}
	for _, group := range Groups(routes) {
		unfinished := notReady(routes, group)
		if !selection.includes(group, unfinished) {
			if selection.All && unfinished != "" {
				disabled = append(disabled, Disabled{Group: group, NotReady: unfinished})
			}
			continue
		}
		if len(kernelMissing) > 0 {
			disabled = append(disabled, Disabled{Group: group, Missing: kernelMissing})
			continue
		}
		if reason := withheld(routes, group); reason != "" {
			disabled = append(disabled, Disabled{Group: group, Reason: reason})
			continue
		}
		if reason := started(kernel, routes, group); reason != "" {
			disabled = append(disabled, Disabled{Group: group, Reason: reason})
			continue
		}
		g := &gate{store: kernel.store}
		for _, route := range routes {
			if route.Group == group && !route.Always {
				g.tables = append(g.tables, route.Tables...)
			}
		}
		missing, err := kernel.store.Missing(ctx, g.tables)
		if err != nil {
			return nil, nil, err
		}
		startupOnly := requiresStartupReadiness(routes, group)
		if len(missing) > 0 {
			slices.Sort(missing)
			if startupOnly {
				disabled = append(disabled, Disabled{Group: group, Missing: slices.Compact(missing), Reason: "required tables must exist before this group starts"})
				continue
			}
			disabled = append(disabled, Disabled{Group: group, Missing: slices.Compact(missing), Waiting: true})
			router.waiting = append(router.waiting, group)
			g.checked = time.Now()
		} else {
			g.ready.Store(true)
		}
		reason, ready := readiness(ctx, kernel.store, routes, group)
		if startupOnly && !ready {
			disabled = append(disabled, Disabled{Group: group, Reason: reason})
			continue
		}
		if len(missing) == 0 {
			router.enabled = append(router.enabled, group)
		}
		for _, route := range routes {
			if route.Group == group && !route.Always {
				if route.LastResort {
					router.lastResort = route.Handle
					continue
				}
				routeReady := route.Ready
				if startupOnly {
					routeReady = nil
				}
				claim := route.claimed()
				claim.ready, claim.gate = routeReady, g
				router.routes = append(router.routes, claim)
			}
		}
		if !ready {
			g.state.Store(readinessProxied)
			disabled = append(disabled, Disabled{Group: group, Reason: reason, Waiting: true})
		} else {
			g.state.Store(readinessNative)
		}
	}
	for _, route := range routes {
		if route.Always {
			router.routes = append(router.routes, route.claimed())
		}
	}
	if !kernel.standalone && router.lastResort != nil && len(disabled) != 0 {
		group := disabled[0]
		return nil, disabled, fmt.Errorf("the API fallback requires all route groups to be ready; %s is unavailable (%s %s)", group.Group, group.Reason, strings.Join(group.Missing, ", "))
	}
	if kernel.standalone {
		for _, group := range disabled {
			if group.Waiting || group.NotReady != "" {
				continue
			}
			for _, route := range routes {
				if route.Group == group.Group && !route.Always && !route.LastResort && (route.Handle != nil || route.ClaimOpen != nil) {
					router.unavailable = append(router.unavailable, route.claimed())
				}
			}
		}
	}
	for _, route := range routes {
		if route.LastResort && selection.includes(route.Group, notReady(routes, route.Group)) && router.lastResort == nil {
			return nil, disabled, fmt.Errorf("%s is unavailable", route.Group)
		}
	}

	return router, disabled, nil
}

func (r Route) claimed() claimed {
	return claimed{group: r.Group, method: r.Method, segments: strings.Split(r.Path, "/"), except: r.Except,
		where: r.Where, access: r.Access, reason: r.ReadyReason, count: r.Count, proxyCount: r.ProxyCount,
		inspect: r.Inspect, inspectWhenUnready: r.InspectWhenUnready, fallbackOnError: r.FallbackOnError, handle: r.Handle, matchPath: r.MatchPath, claimOpen: r.ClaimOpen}
}

func requiresStartupReadiness(routes []Route, group string) bool {
	for _, route := range routes {
		if route.Group == group && route.StartupOnly {
			return true
		}
	}
	return false
}

func readiness(ctx context.Context, q store.Querier, routes []Route, group string) (string, bool) {
	for _, route := range routes {
		if route.Group != group || route.Ready == nil {
			continue
		}
		ready, err := route.Ready(ctx, q)
		if err != nil || !ready {
			return route.ReadyReason, false
		}
		return "", true
	}
	return "", true
}

func notReady(routes []Route, group string) string {
	for _, route := range routes {
		if route.Group == group && route.NotReady != "" {
			return route.NotReady
		}
	}
	return ""
}

func started(kernel *Kernel, routes []Route, group string) string {
	for _, route := range routes {
		if route.Group == group && route.Start != nil {
			return route.Start(kernel)
		}
	}
	return ""
}

func withheld(routes []Route, group string) string {
	for _, route := range routes {
		if route.Group == group && route.Withheld != "" {
			return route.Withheld
		}
	}
	return ""
}

func (rt *Router) Enabled() []string {
	return rt.enabled
}

func (rt *Router) Waiting() []string {
	return rt.waiting
}

func (rt *Router) APIFallbackEnabled() bool { return rt.lastResort != nil }

func (rt *Router) Claim(r *http.Request) (http.Handler, bool) {
	pathname := nodepath.Pathname(r)
	if nodepath.AppleApp(pathname) {
		return rt.claimApple(r, pathname), true
	}
	path, ok := nodepath.APIPath(pathname)
	decodable := ok && nodepath.Decodable(pathname)
	fallbackPath := nodepath.InAPI(pathname)
	if rt.lastResort != nil && fallbackPath && !nodepath.Decodable(pathname) {
		return ReservedRouteProtocol(r.Method, false), true
	}
	if rt.lastResort != nil && fallbackPath && r.Method == http.MethodOptions {
		return ReservedRouteProtocol(r.Method, true), true
	}
	if rt.lastResort != nil && fallbackPath && !frontdoor.APIMethod(r.Method) {
		return http.HandlerFunc(frontdoor.UnsupportedAPIMethod), true
	}

	for _, route := range rt.routes {
		if route.claimOpen != nil {
			if !route.matchPath(r) {
				continue
			}
			if rt.ready(r, route) {
				if handler, claimed := route.claimOpen(&Request{HTTP: r, kernel: rt.kernel}); claimed {
					return handler, true
				}
			} else if rt.kernel.standalone {
				return rt.kernel.refuse(nativeUnavailable()), true
			}
			continue
		}
		if !ok || (!decodable && route.gate != nil) {
			continue
		}
		params, matched := route.match(r, path)
		if !matched {
			continue
		}
		if route.gate == nil {
			if protocol := ReservedRouteProtocol(r.Method, decodable); protocol != nil {
				return protocol, true
			}
		}
		if route.count != nil {
			if rt.lastResort != nil && route.count.FallbackAfterCount {
				return rt.kernel.countedWithReply(r, route.access, params, route.count, rt.lastResort)
			}
			return rt.kernel.counted(r, route.access, params, route.count)
		}
		if !rt.ready(r, route) {
			if rt.kernel.standalone {
				return rt.kernel.serve(unavailableResponse, route.access, params), true
			}
			if route.proxyCount != nil {
				return rt.kernel.counted(r, route.access, params, route.proxyCount)
			}
			if route.inspectWhenUnready && route.inspect != nil {
				return rt.kernel.inspected(r, route.access, params, route.inspect, nil)
			}
			return nil, false
		}
		if route.fallbackOnError != nil && !rt.kernel.standalone {
			return rt.claimWithErrorFallback(r, route, params)
		}
		if route.inspect != nil {
			return rt.kernel.inspected(r, route.access, params, route.inspect, route.handle)
		}
		return rt.kernel.serve(route.handle, route.access, params), true
	}
	for _, route := range rt.unavailable {
		if route.claimOpen != nil && route.matchPath(r) {
			return rt.kernel.refuse(nativeUnavailable()), true
		}
		if ok && decodable {
			if params, matched := route.match(r, path); matched {
				return rt.kernel.serve(unavailableResponse, route.access, params), true
			}
		}
	}
	if rt.lastResort != nil && fallbackPath {
		return rt.kernel.fallback(r, pathname, path, rt.lastResort), true
	}

	return nil, false
}

func (rt *Router) claimApple(r *http.Request, pathname string) http.Handler {
	path, ok := nodepath.APIPath(pathname)
	if ok && nodepath.Decodable(pathname) {
		for _, route := range rt.routes {
			if route.group != "apple-app" {
				continue
			}
			params, matched := route.match(r, path)
			if !matched || !rt.ready(r, route) {
				continue
			}
			if route.inspect != nil {
				if handler, claimed := rt.kernel.inspected(r, route.access, params, route.inspect, route.handle); claimed {
					return handler
				}
				continue
			}
			if route.handle != nil {
				return rt.kernel.serve(route.handle, route.access, params)
			}
		}
	}
	return http.HandlerFunc(ReservedNotFound)
}

func (rt *Router) claimWithErrorFallback(r *http.Request, route claimed, params map[string]string) (http.Handler, bool) {
	request, err := rt.kernel.admit(r, route.access, params)
	if err != nil {
		return rt.kernel.refuse(err), true
	}
	if route.inspect != nil {
		toNode, err := route.inspect(request)
		if err != nil {
			return rt.kernel.refuse(err), true
		}
		if toNode {
			return unclaimRequest(request, r)
		}
	}
	response, err := route.handle(request)
	if errors.Is(err, route.fallbackOnError) {
		return unclaimRequest(request, r)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rt.kernel.reply(w, r, response, err)
	}), true
}

func unclaimRequest(request *Request, r *http.Request) (http.Handler, bool) {
	request.restoreBody()
	frontdoor.MarkRateLimitCounted(r, request.countedFamily)
	return nil, false
}

func (c claimed) match(r *http.Request, path string) (map[string]string, bool) {
	if (c.method != "*" && c.method != r.Method) || slices.Contains(c.except, path) ||
		(c.where != nil && !c.where(path)) || (c.matchPath != nil && !c.matchPath(r)) {
		return nil, false
	}
	return match(c.segments, strings.Split(path, "/"))
}

func unavailableResponse(*Request) (Response, error) {
	return Response{}, nativeUnavailable()
}

func (rt *Router) ready(r *http.Request, route claimed) bool {
	if route.gate != nil && !route.gate.open(r.Context()) {
		return false
	}
	if route.ready == nil {
		return true
	}
	ready, err := route.ready(r.Context(), rt.kernel.store)
	rt.note(route, err == nil && ready)
	return err == nil && ready
}

func (rt *Router) note(route claimed, ready bool) {
	next := readinessProxied
	if ready {
		next = readinessNative
	}
	if previous := route.gate.state.Swap(next); previous == next || previous == readinessUnknown {
		return
	}
	if ready {
		rt.kernel.logger.Info("route group native again", "group", route.group)
		return
	}
	rt.kernel.logger.Info("route group proxied to Node for now; it goes native without a restart", "group", route.group, "reason", route.reason)
}

func match(pattern, path []string) (map[string]string, bool) {
	params := map[string]string{}
	for i, segment := range pattern {
		switch {
		case segment == "*" && i == len(pattern)-1:
			return params, len(path) >= i
		case strings.HasPrefix(segment, "...") && i == len(pattern)-1:
			if len(path) <= i {
				return nil, false
			}
			params[segment[3:]] = strings.Join(path[i:], "/")
			return params, true
		case i >= len(path):
			return nil, false
		case strings.HasPrefix(segment, ":"):
			if path[i] == "" {
				return nil, false
			}
			params[segment[1:]] = path[i]
		case segment != path[i]:
			return nil, false
		}
	}
	return params, len(path) == len(pattern)
}

func ReservedRouteProtocol(method string, decodable bool) http.Handler {
	if !decodable {
		return http.HandlerFunc(invalidNodeURL)
	}
	if method == http.MethodOptions {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			corsHeaders(w.Header(), true)
			w.WriteHeader(http.StatusNoContent)
		})
	}
	return nil
}

func invalidNodeURL(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=UTF-8")
	w.Header().Set("Content-Length", "11")
	w.WriteHeader(http.StatusBadRequest)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte("Invalid URL"))
	}
}
