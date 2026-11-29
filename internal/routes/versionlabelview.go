package routes

import (
	"math"
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/media"
)

func versionAdminPromotions(s *api.Scope, title string) ([]media.Row, error) {
	exists, err := tableExists(s, "media_default_promotions")
	if err != nil || !exists {
		return nil, err
	}
	return scanAll(s, "SELECT * FROM media_default_promotions WHERE title_id=? ORDER BY at DESC,rowid DESC", title)
}

func versionAdminMembership(s *api.Scope, title string) (map[string]*versionAdminParts, error) {
	out := map[string]*versionAdminParts{}
	exists, err := tableExists(s, "episode_part_members")
	if err != nil || !exists {
		return out, err
	}
	rows, err := scanAll(s, `SELECT m.file_id,m.set_id,m.ordinal,p.count FROM episode_part_members m
		JOIN files f ON f.id=m.file_id JOIN episode_part_sets p ON p.id=m.set_id WHERE f.title_id=?`, title)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[rowText(row, "file_id")] = &versionAdminParts{row["set_id"].JS(), api.Number(row["ordinal"].JS()), api.Number(row["count"].JS())}
	}
	return out, nil
}

func versionAdminFiles(s *api.Scope, resolver *media.Resolver, episode any, files, promotions []media.Row, parts map[string]*versionAdminParts) ([]versionAdminFile, error) {
	own, available := []media.Row{}, []media.Row{}
	for _, file := range files {
		if file["episode_id"].JS() != episode {
			continue
		}
		own = append(own, file)
		if file["present"].Truthy() && resolver.Readable(rowText(file, "path")) && parts[rowText(file, "id")] == nil {
			available = append(available, file)
		}
	}
	available = catalogue.PreferUpgraded(promotions, episode, available)
	result := make([]versionAdminFile, 0, len(own))
	for _, file := range own {
		id := rowText(file, "id")
		ordinal := slices.IndexFunc(available, func(candidate media.Row) bool { return rowText(candidate, "id") == id })
		entry, err := versionAdminFileView(s, resolver, file, ordinal, parts[id])
		if err != nil {
			return nil, err
		}
		result = append(result, entry)
	}
	return result, nil
}

func versionAdminFileView(s *api.Scope, resolver *media.Resolver, file media.Row, index int, parts *versionAdminParts) (versionAdminFile, error) {
	id := file["id"].JS()
	entry := versionAdminFile{FileID: id, Available: index >= 0, IsDefault: index == 0, versionLabel: storedVersionLabel(file),
		Revision: float64(0), LabelledBy: file["actor_name"].JS(), LabelledAt: file["label_at"].JS(),
		Duration: api.Number(file["duration"].JS()), Resolution: file["resolution"].JS(), LibraryName: file["library_name"].JS(), Parts: parts}
	if !file["revision"].IsNull() {
		entry.Revision = file["revision"].JS()
	}
	if math.IsNaN(entry.Duration) {
		entry.Duration = float64(0)
	}
	entry.Container = versionContainers[rowText(file, "mime")]
	if entry.Container == "" {
		entry.Container = "Video file"
	}
	entry.Origin = rowText(file, "source")
	if entry.Origin != "library" && entry.Origin != "download" && entry.Origin != "demo" {
		entry.Origin = "other"
	}
	if entry.Available {
		entry.Ordinal = index + 1
		if path, err := resolver.MediaPath(rowText(file, "path")); err == nil {
			if info, err := statPath(path); err == nil {
				entry.SizeBytes = info.Size
			}
		}
		subtitles, err := scanAll(s, "SELECT path FROM subtitles WHERE file_id=? ORDER BY rowid", id)
		if err != nil {
			return entry, err
		}
		for _, subtitle := range subtitles {
			if resolver.Readable(rowText(subtitle, "path")) {
				entry.Subtitles++
			}
		}
	}
	history, err := scanAll(s, `SELECT e.action,e.before,e.after,e.at,p.name actor_name FROM media_version_events e LEFT JOIN profiles p ON p.id=e.actor_id
		WHERE e.file_id=? ORDER BY e.at DESC,e.rowid DESC LIMIT 20`, id)
	if err != nil {
		return entry, err
	}
	entry.History = make([]versionAdminEvent, 0, len(history))
	for _, event := range history {
		before, err := api.ParseColumn(event["before"].JS())
		if err != nil {
			return entry, err
		}
		after, err := api.ParseColumn(event["after"].JS())
		if err != nil {
			return entry, err
		}
		entry.History = append(entry.History, versionAdminEvent{event["action"].JS(), before, after, event["actor_name"].JS(), event["at"].JS()})
	}
	return entry, nil
}
