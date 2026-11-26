package api

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"lantern/internal/store"
)

type Route struct {
	Group  string
	Method string
	Path   string
	Tables []store.Table
	Handle Handler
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

func (s Selection) Validate(routes []Route) error {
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
	return nil
}

func (s Selection) includes(group string) bool {
	return s.All || slices.Contains(s.Groups, group)
}

type Router struct {
	kernel  *Kernel
	routes  map[string]http.Handler
	enabled []string
}

type Disabled struct {
	Group   string
	Missing []string
}

func NewRouter(ctx context.Context, kernel *Kernel, routes []Route, selection Selection) (*Router, []Disabled, error) {
	if err := selection.Validate(routes); err != nil {
		return nil, nil, err
	}
	router := &Router{kernel: kernel, routes: map[string]http.Handler{}}
	var disabled []Disabled
	kernelMissing, err := kernel.store.Missing(ctx, KernelTables)
	if err != nil {
		return nil, nil, err
	}
	for _, group := range Groups(routes) {
		if !selection.includes(group) {
			continue
		}
		missing := slices.Clone(kernelMissing)
		for _, route := range routes {
			if route.Group != group {
				continue
			}
			own, err := kernel.store.Missing(ctx, route.Tables)
			if err != nil {
				return nil, nil, err
			}
			missing = append(missing, own...)
		}
		if len(missing) > 0 {
			slices.Sort(missing)
			disabled = append(disabled, Disabled{Group: group, Missing: slices.Compact(missing)})
			continue
		}
		router.enabled = append(router.enabled, group)
		for _, route := range routes {
			if route.Group == group {
				router.routes[route.Method+" "+route.Path] = kernel.serve(route.Handle)
			}
		}
	}
	return router, disabled, nil
}

func (rt *Router) Enabled() []string {
	return rt.enabled
}

func (rt *Router) Claim(r *http.Request) (http.Handler, bool) {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/")
	if !ok {
		return nil, false
	}
	path = strings.TrimSuffix(path, "/")
	handler, ok := rt.routes[r.Method+" "+path]
	return handler, ok
}
