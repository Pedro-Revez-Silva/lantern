package routes

import (
	"fmt"
	"math"
	"strconv"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const upgradeJoined = "This episode is joined from reviewed files. Reviewed upgrades are not available for joined episodes; nothing is changed."

type upgradeSource struct {
	Key             string `json:"key"`
	Kind            string `json:"kind"`
	FileID          string `json:"fileId"`
	SegmentID       any    `json:"segmentId"`
	LibraryID       any    `json:"libraryId"`
	Device          string `json:"device"`
	Inode           string `json:"inode"`
	Size            string `json:"size"`
	Mtime           string `json:"mtime"`
	LabelRevision   int64  `json:"labelRevision"`
	Edition         any    `json:"edition"`
	BindingRevision int64  `json:"bindingRevision"`
}

type upgradeDownloader struct {
	Kind     string `json:"kind"`
	Endpoint string `json:"endpoint"`
}

type upgradeBinding struct {
	TitleID         string             `json:"titleId"`
	EpisodeID       any                `json:"episodeId"`
	ItemID          string             `json:"itemId"`
	Source          upgradeSource      `json:"source"`
	PolicySignature string             `json:"policySignature"`
	Settings        string             `json:"settings"`
	Downloader      *upgradeDownloader `json:"downloader"`
	Promotion       any                `json:"promotion"`
}

type upgradeBoundFacts struct {
	upgradeBinding
	Facts upgradeFacts `json:"facts"`
}

func upgradeEdition(value any) any {
	if name, ok := value.(string); ok && versionEditions[name] != "" {
		return name
	}
	return nil
}

func (b upgradeBinding) resource() api.ClaimResource {
	library, _ := b.Source.LibraryID.(string)
	return api.ClaimResource{Scope: "file", ID: b.Source.FileID, LibraryID: library, Device: b.Source.Device, Inode: b.Source.Inode}
}

type upgradeEntry struct {
	playable  media.Playable
	file      media.Row
	label     media.Row
	promotion media.Row
	blocked   string
}

func upgradeLabel(s *api.Scope, id any) (media.Row, error) {
	return firstRow(s, "SELECT label,edition,revision FROM media_version_labels WHERE file_id=?", id)
}

func upgradePromotion(s *api.Scope, titleID string, episode any) (media.Row, error) {
	return firstRow(s, "SELECT * FROM media_default_promotions WHERE title_id=? AND episode_id IS ? ORDER BY at DESC,rowid DESC LIMIT 1", titleID, episode)
}

func (a *upgradeRoutes) source(s *api.Scope, titleID string, episode any) (upgradeEntry, error) {
	var out upgradeEntry
	if episode != nil {
		joined, err := present(s.QueryRow("SELECT 1 FROM episode_part_sets WHERE episode_id=?", episode))
		if err != nil {
			return out, err
		}
		if joined {
			out.blocked = upgradeJoined
			return out, nil
		}
	}
	resolver := media.NewResolver(a.acquisition.env.Media, s)
	versions, err := (vodRoutes{}).versionPlayables(s, versionItem{title: titleID, episode: episode}, resolver)
	if err != nil {
		return out, err
	}
	model, err := catalogue.NewModel(s, a.acquisition.env.Media)
	if err != nil {
		return out, err
	}
	versions, err = model.VersionOrder(titleID, episode, versions)
	if err != nil {
		return out, err
	}
	if len(versions) == 0 {
		out.blocked = "No playable version is available for this item. Missing, unreadable or held media is a review condition, never evidence that it may be replaced."
		return out, nil
	}
	entry := versions[0]
	if entry.Kind == "parts" {
		out.blocked = upgradeJoined
		return out, nil
	}
	file, err := firstRow(s, "SELECT * FROM files WHERE id=?", entry.FileID)
	if err != nil {
		return out, err
	}
	if scanText(file, "source") == "demo" {
		out.blocked = "Preview samples cannot be upgraded."
		return out, nil
	}
	rows, err := scanAll(s, "SELECT path,present FROM files WHERE title_id=? AND episode_id IS ?", titleID, episode)
	if err != nil {
		return out, err
	}
	unavailable := 0
	for _, row := range rows {
		if !row["present"].Truthy() || !resolver.Readable(scanText(row, "path")) {
			unavailable++
		}
	}
	out.playable, out.file = entry, file
	switch {
	case unavailable == 1:
		out.blocked = "One version of this item is missing, unreadable or held for review. Resolve that first; unavailable media is never treated as replaceable."
	case unavailable > 1:
		out.blocked = fmt.Sprintf("%d versions of this item are missing, unreadable or held for review. Resolve that first; unavailable media is never treated as replaceable.", unavailable)
	}
	out.label, err = upgradeLabel(s, entry.FileID)
	if err == nil {
		out.promotion, err = upgradePromotion(s, titleID, file["episode_id"].JS())
	}
	return out, err
}

func (e upgradeEntry) summary() *jsjson.Object {
	out := jsjson.NewObject()
	edition := upgradeEdition(e.label["edition"].JS())
	name := scanText(e.label, "label")
	if name == "" {
		name = versionEditions[api.JSString(edition)]
	}
	if name == "" {
		name = "Version 1"
	}
	container := versionContainers[scanText(e.file, "mime")]
	if container == "" {
		container = "Video file"
	}
	origin := scanText(e.file, "source")
	switch origin {
	case "library", "download", "demo":
	default:
		origin = "other"
	}
	out.Set("versionKey", e.playable.VersionKey)
	out.Set("sourceKind", e.playable.Kind)
	out.Set("displayName", name)
	out.Set("resolution", e.file["resolution"].JS())
	out.Set("duration", e.playable.Duration)
	out.Set("container", container)
	out.Set("origin", origin)
	out.Set("label", e.label["label"].JS())
	out.Set("edition", edition)
	out.Set("fromUpgrade", e.playable.Kind == "file" && e.promotion["to_file_id"].JS() == e.playable.FileID)
	return out
}

func (a *upgradeRoutes) settings() (string, *upgradeDownloader, error) {
	opts := a.acquisition.env
	var d *upgradeDownloader
	var kind, endpoint any
	if configured, err := a.acquisition.client.configuredEndpoint(false); err == nil {
		d = &upgradeDownloader{configured.kind, configured.digest}
		kind, endpoint = d.Kind, d.Endpoint
	}
	var indexer any
	if opts.PTPTIndexerID != "" {
		if n := jsstring.ToNumber(opts.PTPTIndexerID); n != 0 && !math.IsNaN(n) && !math.IsInf(n, 0) {
			indexer = n
		}
	}
	option := func(value string, defined bool) any {
		if defined || value != "" {
			return value
		}
		return nil
	}
	values := []any{"upgrade-settings-v1", kind, endpoint, option(opts.Media.DownloadRoot, opts.DownloadRootDefined),
		option(opts.Media.DownloadClientPath, opts.DownloadClientPathDefined), option(opts.ProwlarrURL, opts.ProwlarrURLDefined), indexer}
	if jsstring.Trim(opts.PTPTIndexerName) != "" {
		values = append(values, acquisitionName(opts.PTPTIndexerName))
	}
	raw, err := jsjson.Marshal(values)
	return digestText(string(raw)), d, err
}

func (a *upgradeRoutes) binding(s *api.Scope, title media.Row, episode any) (upgradeBinding, upgradeEntry, error) {
	out := upgradeBinding{TitleID: scanText(title, "id"), EpisodeID: episode, ItemID: scanText(title, "id")}
	if id, ok := episode.(string); ok {
		out.ItemID = id
	}
	entry, err := a.source(s, out.TitleID, episode)
	if err != nil {
		return out, entry, err
	}
	if entry.blocked != "" {
		return out, entry, api.Fail(409, entry.blocked)
	}
	path, err := media.NewPointResolver(a.acquisition.env.Media, s).MediaPath(scanText(entry.file, "path"))
	if err != nil {
		return out, entry, api.Fail(409, "The current version is no longer readable. Nothing was changed.")
	}
	st, err := statPath(path)
	if err != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return out, entry, api.Fail(409, "The current version is no longer readable. Nothing was changed.")
	}
	revision, err := upgradeBindingRevision(s, entry.playable.FileID)
	if err != nil {
		return out, entry, err
	}
	id := scanIdentityOf(st)
	out.Source = upgradeSource{Key: entry.playable.VersionKey, Kind: entry.playable.Kind, FileID: entry.playable.FileID,
		SegmentID: entry.playable.SegmentID, LibraryID: entry.file["library_id"].JS(), Device: strconv.FormatUint(uint64(st.Dev), 10),
		Inode: strconv.FormatUint(st.Ino, 10), Size: id.size, Mtime: id.mtime,
		LabelRevision: int64(api.Number(entry.label["revision"].JS())), Edition: upgradeEdition(entry.label["edition"].JS()), BindingRevision: revision}
	_, out.PolicySignature, err = downloadPolicyFor(s, title)
	if err == nil {
		out.Settings, out.Downloader, err = a.settings()
	}
	promotion, queryErr := upgradePromotion(s, out.TitleID, episode)
	if err == nil {
		err = queryErr
	}
	out.Promotion = promotion["id"].JS()
	return out, entry, err
}

func upgradeBindingRevision(s *api.Scope, file string) (int64, error) {
	found, err := tableExists(s, "file_binding_current")
	if err != nil || !found {
		return 0, err
	}
	row, err := firstRow(s, "SELECT revision FROM file_binding_current WHERE file_id=?", file)
	return int64(api.Number(row["revision"].JS())), err
}

func upgradeBindingChange(bound, current upgradeBinding) string {
	switch {
	case bound.Source.Key != current.Source.Key || bound.Source.FileID != current.Source.FileID:
		return "The default version of this item changed."
	case bound.Source.LabelRevision != current.Source.LabelRevision:
		return "The current version’s reviewed label changed."
	case bound.Source.BindingRevision != current.Source.BindingRevision:
		return "The current version’s catalogue binding changed."
	case bound.Source != current.Source:
		return "The current version changed on disk."
	}
	return upgradeConfigurationChange(bound, current)
}

func upgradeConfigurationChange(bound, current upgradeBinding) string {
	switch {
	case bound.PolicySignature != current.PolicySignature:
		return "The title’s acquisition, language or source-numbering policy changed."
	case bound.Settings != current.Settings || !sameUpgradeDownloader(bound.Downloader, current.Downloader):
		return "The downloader, download folders or indexer configuration changed."
	case bound.Promotion != current.Promotion:
		return "Another upgrade changed this item’s default."
	}
	return ""
}

func sameUpgradeDownloader(a, b *upgradeDownloader) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func (a *upgradeRoutes) bindingChangeInDB(s *api.Scope, title media.Row, b upgradeBinding) (string, error) {
	var file media.Row
	var err error
	if b.Source.SegmentID != nil {
		file, err = firstRow(s, `SELECT f.id FROM files f JOIN combined_episode_sets c ON c.file_id=f.id
			JOIN episode_file_segments r ON r.set_id=c.id WHERE f.id=? AND f.title_id=? AND f.present<>0 AND r.id=? AND r.episode_id=?`,
			b.Source.FileID, b.TitleID, b.Source.SegmentID, b.EpisodeID)
	} else {
		file, err = firstRow(s, "SELECT id FROM files WHERE id=? AND title_id=? AND present<>0 AND episode_id IS ?", b.Source.FileID, b.TitleID, b.EpisodeID)
	}
	if err != nil {
		return "", err
	}
	if file == nil {
		return "The current version is no longer catalogued for this item.", nil
	}
	label, err := upgradeLabel(s, b.Source.FileID)
	if err != nil {
		return "", err
	}
	if b.Source.LabelRevision != int64(api.Number(label["revision"].JS())) {
		return "The current version’s reviewed label changed.", nil
	}
	revision, err := upgradeBindingRevision(s, b.Source.FileID)
	if err != nil {
		return "", err
	}
	if b.Source.BindingRevision != revision {
		return "The current version’s catalogue binding changed.", nil
	}
	_, signature, err := downloadPolicyFor(s, title)
	if err != nil {
		return "", err
	}
	settings, downloader, err := a.settings()
	if err != nil {
		return "", err
	}
	promotion, err := upgradePromotion(s, b.TitleID, b.EpisodeID)
	if err != nil {
		return "", err
	}
	return upgradeConfigurationChange(b, upgradeBinding{PolicySignature: signature, Settings: settings, Downloader: downloader, Promotion: promotion["id"].JS()}), nil
}
