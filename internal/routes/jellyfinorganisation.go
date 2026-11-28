package routes

import (
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/media"
)

var jellyfinPlaylistItems = regexp.MustCompile(`^playlists/([^/]+)/items$`)

type jellyfinOrganisation struct {
	call           *jellyfinCall
	scope          *api.Scope
	model          *catalogue.Model
	playlistsReady bool
}

func (h jellyfinRoutes) organisation(c *jellyfinCall, s *api.Scope) (*jellyfinOrganisation, error) {
	for _, table := range []string{"collections", "collection_titles"} {
		exists, err := jellyfinTableExists(s, table)
		if err != nil {
			return nil, err
		}
		if !exists {
			return nil, api.ErrUnproven
		}
	}
	playlistsReady := true
	for _, table := range []string{"playlists", "playlist_entries"} {
		exists, err := jellyfinTableExists(s, table)
		if err != nil {
			return nil, err
		}
		playlistsReady = playlistsReady && exists
	}
	model, err := catalogue.NewModel(s, h.options.Media)
	if err != nil {
		return nil, err
	}
	return &jellyfinOrganisation{call: c, scope: s, model: model, playlistsReady: playlistsReady}, nil
}

func (o *jellyfinOrganisation) summaries(view string) ([]media.Row, []any, error) {
	s := o.scope
	switch view {
	case "playlists":
		if !o.playlistsReady {
			return nil, nil, nil
		}
		rows, err := scanAll(s, "SELECT * FROM playlists WHERE profile_id=? ORDER BY updated_at DESC,id DESC LIMIT ?", s.Profile.ID, playlistsPerProfile)
		if err != nil {
			return nil, nil, err
		}
		ids := make([]string, 0, len(rows))
		for _, row := range rows {
			ids = append(ids, rowText(row, "id"))
		}
		v := newPlaylistView(s, o.model)
		entries, err := v.byIDs("SELECT * FROM playlist_entries WHERE playlist_id IN (SELECT value FROM json_each(?)) ORDER BY position,rowid", ids)
		if err != nil {
			return nil, nil, err
		}
		visible, err := v.visibleEntries(entries)
		if err != nil {
			return nil, nil, err
		}
		counts := map[string]int{}
		for _, row := range visible {
			counts[rowText(row, "playlist_id")]++
		}
		count := make([]any, 0, len(rows))
		for _, row := range rows {
			count = append(count, counts[rowText(row, "id")])
		}
		return rows, count, nil
	case "collections":
		rows, err := scanAll(s, "SELECT * FROM collections WHERE profile_id=? AND archived_at IS NULL ORDER BY updated_at DESC,id DESC LIMIT 100", s.Profile.ID)
		if err != nil {
			return nil, nil, err
		}
		counts, err := collectionCounts(s, o.model, rows)
		if err != nil {
			return nil, nil, err
		}
		count := make([]any, 0, len(rows))
		for _, row := range rows {
			count = append(count, summaryOf(row, counts).Count)
		}
		return rows, count, nil
	default:
		return nil, nil, nil
	}
}

func (o *jellyfinOrganisation) views() ([]any, error) {
	out := []any{}
	for _, view := range []string{"playlists", "collections"} {
		rows, _, err := o.summaries(view)
		if err != nil {
			return nil, err
		}
		if len(rows) != 0 {
			item, err := o.view(view, len(rows))
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
	}
	return out, nil
}

func (o *jellyfinOrganisation) view(view string, count int) (jellyfinRow, error) {
	id, err := o.call.aliases.id(o.scope, "view", view)
	if err != nil {
		return nil, err
	}
	item := jellyfinRow{
		"Name": "Collections", "ServerId": o.call.config.id, "Id": id, "Type": "CollectionFolder",
		"CollectionType": "boxsets", "IsFolder": true, "LocationType": "Virtual", "ChildCount": count,
		"ImageTags": jellyfinRow{}, "BackdropImageTags": []any{}, "PlayAccess": "Full", "DisplayPreferencesId": id,
	}
	if view == "playlists" {
		item["Name"], item["Type"], item["CollectionType"] = "Playlists", "ManualPlaylistsFolder", "playlists"
	}
	return item, nil
}

func (o *jellyfinOrganisation) list(view string) ([]any, error) {
	rows, counts, err := o.summaries(view)
	if err != nil {
		return nil, err
	}
	items := []any{}
	kind := "collection"
	if view == "playlists" {
		kind = "playlist"
	}
	for i, row := range rows {
		item, err := o.listItem(kind, rowText(row, "id"), row["name"].JS(), row["description"].JS(), counts[i])
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func (o *jellyfinOrganisation) listItem(kind, native string, name, description, count any) (jellyfinRow, error) {
	id, err := o.call.aliases.id(o.scope, kind, native)
	if err != nil {
		return nil, err
	}
	parent, err := o.call.aliases.id(o.scope, "view", kind+"s")
	if err != nil {
		return nil, err
	}
	user, err := jellyfinUserData(id, nil, false)
	if err != nil {
		return nil, err
	}
	item := jellyfinRow{
		"Name": name, "ServerId": o.call.config.id, "Id": id, "Type": "BoxSet", "IsFolder": true,
		"ParentId": parent, "ChildCount": count, "LocationType": "Virtual", "PlayAccess": "Full",
		"CanDelete": false, "ImageTags": jellyfinRow{}, "BackdropImageTags": []any{}, "UserData": user,
	}
	if kind == "playlist" {
		item["Type"], item["MediaType"] = "Playlist", "Video"
	}
	if truthy(description) {
		item["Overview"] = description
	}
	return item, nil
}

func (o *jellyfinOrganisation) detail(ref jellyfinRef) (jellyfinRow, error) {
	switch ref.kind {
	case "view":
		if ref.native == "playlists" || ref.native == "collections" {
			rows, _, err := o.summaries(ref.native)
			if err != nil {
				return nil, err
			}
			if len(rows) > 0 {
				return o.view(ref.native, len(rows))
			}
		}
		return nil, api.Fail(404, "Item not found.")
	case "playlist":
		list, err := o.playlist(ref.native)
		if err != nil {
			return nil, err
		}
		return o.listItem(ref.kind, ref.native, list.Name, list.Description, list.Count)
	default:
		collection, err := collectionDetails(o.scope, o.model, o.scope.Profile.ID, ref.native)
		if err != nil {
			return nil, err
		}
		return o.listItem(ref.kind, ref.native, collection.Name, collection.Description, collection.Count)
	}
}

func (h jellyfinRoutes) organisationItems(c *jellyfinCall, s *api.Scope, parent jellyfinRef, includes []string) (jellyfinResponse, error) {
	o, err := h.organisation(c, s)
	if err != nil {
		return jellyfinResponse{}, err
	}
	items := []any{}
	switch parent.kind {
	case "":
		for _, group := range []struct{ kind, view string }{{"boxset", "collections"}, {"playlist", "playlists"}} {
			if !slices.Contains(includes, group.kind) {
				continue
			}
			listed, err := o.list(group.view)
			if err != nil {
				return jellyfinResponse{}, err
			}
			items = append(items, listed...)
		}
	case "view":
		items, err = o.list(parent.native)
	case "collection":
		items, err = o.collectionItems(parent.native)
	case "playlist":
		items, err = h.playlistItems(o, parent.native)
	}
	if err != nil {
		return jellyfinResponse{}, err
	}
	page, err := c.query.page()
	return jellyfinJSON(page.page(items)), err
}

func (o *jellyfinOrganisation) collectionItems(id string) ([]any, error) {
	collection, err := collectionDetails(o.scope, o.model, o.scope.Profile.ID, id)
	if err != nil {
		return nil, err
	}
	titles, _ := collection.Titles.Get()
	rows := make([]media.Row, 0, len(titles))
	for _, title := range titles {
		row, err := jellyfinTitleRow(o.scope, api.JSString(title.ID), api.JSString(title.Kind))
		if err != nil {
			return nil, err
		}
		rows = append(rows, row)
	}
	items, err := o.call.titleItems(o.scope, rows, "")
	if err != nil {
		return nil, err
	}
	if slices.Contains(o.call.query.lowerList("fields"), "mediasources") {
		for i, row := range rows {
			if rowText(row, "kind") == "movie" {
				if err := o.call.addMediaSources(o.scope, items[i].(jellyfinRow), jellyfinRef{"movie", rowText(row, "id")}); err != nil {
					return nil, err
				}
			}
		}
	}
	return items, nil
}

func (o *jellyfinOrganisation) playlist(id string) (*playlistBody, error) {
	if !o.playlistsReady {
		return nil, api.Fail(404, messagePlaylistGone)
	}
	return newPlaylistView(o.scope, o.model).details(o.scope.Profile.ID, id)
}

func (h jellyfinRoutes) playlistItems(o *jellyfinOrganisation, id string) ([]any, error) {
	playlist, err := o.playlist(id)
	if err != nil {
		return nil, err
	}
	items := make([]any, 0, len(playlist.Entries))
	includeSources := slices.Contains(o.call.query.lowerList("fields"), "mediasources")
	for _, entry := range playlist.Entries {
		item := jellyfinRef{kind: api.JSString(entry.Title.Kind), native: api.JSString(entry.Title.ID)}
		if entry.Episode != nil {
			item = jellyfinRef{kind: "episode", native: api.JSString(entry.Episode.ID)}
		}
		dto, err := h.itemFor(o.call, o.scope, item)
		if err != nil {
			return nil, err
		}
		row := dto.(jellyfinRow)
		if includeSources && (item.kind == "movie" || item.kind == "episode") {
			if err := o.call.addMediaSources(o.scope, row, item); err != nil {
				return nil, err
			}
		}
		row["PlaylistItemId"] = entry.ID
		items = append(items, row)
	}
	return items, nil
}
