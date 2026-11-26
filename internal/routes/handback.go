package routes

import (
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
)

const canonicalRefreshed = `*"refreshedAt":"[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z"*`

var titleGroups = map[string]bool{"catalogue": true, "collections": true, "playlists": true, "watched": true}

var titlePaths = map[string]bool{"feed": true, "notifications": true, "activity/notifications": true}

func unprovenStoredDates(r *api.Request) (bool, error) {
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		present, err := scanAll(s, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='title_metadata'")
		if err != nil || len(present) == 0 {
			return err
		}
		rows, err := scanAll(s, "SELECT details FROM title_metadata WHERE details LIKE '%refreshedAt%' AND NOT details GLOB ?", canonicalRefreshed)
		if err != nil {
			return err
		}
		for _, row := range rows {
			text, ok := row["details"].Text()
			if !ok {
				continue
			}
			value, err := jsjson.Parse(text)
			object, isObject := value.(*jsjson.Object)
			if err != nil || !isObject {
				continue
			}
			if date, ok := object.Get("refreshedAt"); ok {
				if stored, isText := date.(string); isText && !jsdate.Known(stored) {
					toNode = true
					return nil
				}
			}
		}
		return nil
	})
	return toNode, err
}

func handBackUnprovenDates(routes []api.Route) []api.Route {
	for i, route := range routes {
		if route.Handle == nil || !(titleGroups[route.Group] || route.Group == "activity" && titlePaths[route.Path]) {
			continue
		}
		previous := route.Inspect
		routes[i].Inspect = func(r *api.Request) (bool, error) {
			if previous != nil {
				if toNode, err := previous(r); err != nil || toNode {
					return toNode, err
				}
			}
			return unprovenStoredDates(r)
		}
	}
	return routes
}

func replaceFirstSpace(text string) string {
	if at := strings.IndexByte(text, ' '); at >= 0 {
		return text[:at] + "T" + text[at+1:]
	}
	return text
}
