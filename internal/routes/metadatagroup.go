package routes

import (
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/store"
)

const MetadataGroup = "metadata"

var metadataTables = []store.Table{
	{Name: "titles", Columns: []string{"id", "kind", "external_ids"}},
	{Name: "title_metadata", Columns: []string{"title_id", "provider_id", "kind", "details"}},
	{Name: "title_seasons", Columns: []string{"title_id", "number", "loaded"}},
	{Name: "title_overrides", Columns: []string{"title_id"}},
	{Name: "episodes", Columns: []string{"id", "title_id", "season", "number"}},
	{Name: "files", Columns: []string{"id", "title_id", "episode_id", "present"}},
	{Name: "series_sources", Columns: []string{"id", "title_id", "revision"}},
	{Name: "download_jobs", Columns: []string{"id", "title_id", "state"}},
	{Name: "interests", Columns: []string{"title_id", "profile_id", "withdrawn"}},
	{Name: "metadata_source_reviews", Columns: []string{"payload"}},
	{Name: "metadata_source_review_art", Columns: []string{"bytes"}},
	{Name: "metadata_source_links", Columns: []string{"item_id"}},
	{Name: "metadata_source_changes", Columns: []string{"review_id"}},
	{Name: "metadata_source_identities", Columns: []string{"provider_id"}},
	{Name: "title_artwork", Columns: []string{"sha256"}},
	{Name: "artwork_blobs", Columns: []string{"bytes"}},
	{Name: "library_probes", Columns: []string{"mtime"}},
	{Name: "metadata_attachments", Columns: []string{"title_id", "provider_id", "change_id"}},
	{Name: "metadata_attachment_changes", Columns: []string{"id", "preview_id"}},
	{Name: "metadata_attachment_episodes", Columns: []string{"title_id", "provider_episode", "episode_id"}},
	{Name: "metadata_attachment_previews", Columns: []string{"id", "digest", "payload"}},
	{Name: "metadata_attachment_episode_ids", Columns: []string{"title_id", "provider_episode_id"}},
	{Name: "metadata_attachment_generations", Columns: []string{"title_id", "change_id", "generation"}},
	{Name: "metadata_attachment_extension_episodes", Columns: []string{"title_id", "provider_episode_id", "generation"}},
	{Name: "metadata_attachment_baselines", Columns: []string{"title_id", "provider_episode_id"}},
	{Name: "metadata_attachment_extension_previews", Columns: []string{"id", "digest", "payload"}},
}

var (
	metadataSeasonRoute             = regexp.MustCompile(`^metadata/[^/]+/seasons/[0-9]{1,3}$`)
	metadataPresentationSeasonRoute = regexp.MustCompile(`^titles/[^/]+/presentation/seasons/[0-9]{1,3}$`)
	metadataProviderPart            = regexp.MustCompile(`^[0-9]{1,10}$`)
)

func NewMetadataService(lookup func(string) (string, bool), options media.Options) MetadataService {
	token, _ := lookup("LANTERN_TMDB_TOKEN")
	language, _ := lookup("LANTERN_METADATA_LANGUAGE")
	country, _ := lookup("LANTERN_METADATA_COUNTRY")
	client := metadataHTTPClient(lookup)
	h := MetadataService{
		tmdb:         newTMDBClient(client, token, language, country),
		presentation: &presentationGate{}, media: options,
		sources: newMetadataSources(lookup, client),
	}
	return h
}

func metadataSegment(path string, index int) string {
	parts := strings.Split(path, "/")
	if index >= len(parts) {
		return ""
	}
	return parts[index]
}

func attachmentRoutePath(path string) bool {
	title := metadataSegment(path, 2)
	return title != "" && jsstring.Length(title) <= 100
}

func attachmentProviderPath(path string) bool {
	return attachmentRoutePath(path) && metadataProviderPart.MatchString(metadataSegment(path, 4))
}

func attachmentPreviewPath(path string) bool {
	if !attachmentRoutePath(path) {
		return false
	}
	preview := metadataSegment(path, len(strings.Split(path, "/"))-2)
	return preview != "" && jsstring.Length(preview) <= 100
}

func attachmentFamily(fn api.Handler) api.Handler {
	return func(r *api.Request) (api.Response, error) {
		key, limit := "write", 30
		if r.HTTP.Method == http.MethodGet {
			key, limit = "read", 60
		}
		if err := r.RateLimit("metadata-attachment:"+key+":"+r.Device, limit); err != nil {
			return api.Response{}, err
		}
		return fn(r)
	}
}

func (h MetadataService) Routes() []api.Route {
	routes := []api.Route{
		{Method: http.MethodGet, Path: "discovery", Handle: h.providerDiscovery},
		{Method: http.MethodPost, Path: "metadata/import", Handle: h.importMetadata},
		{Method: http.MethodPost, Path: "metadata/:title/seasons/:season", Where: metadataSeasonRoute.MatchString, Handle: h.loadMetadataSeason},
		{Method: http.MethodGet, Path: "titles/:title/presentation", Handle: h.titlePresentation},
		{Method: http.MethodGet, Path: "titles/:title/presentation/seasons/:season", Where: metadataPresentationSeasonRoute.MatchString, Handle: h.titlePresentation},
		{Method: http.MethodGet, Path: "metadata-attachment/titles/:title", Where: attachmentRoutePath, Handle: attachmentFamily(h.attachmentContext)},
		{Method: http.MethodGet, Path: "metadata-attachment/titles/:title/provider/:provider", Where: attachmentProviderPath, Handle: attachmentFamily(h.attachmentFacts)},
		{Method: http.MethodPost, Path: "metadata-attachment/titles/:title/previews", Where: attachmentRoutePath, Handle: attachmentFamily(h.previewAttachment)},
		{Method: http.MethodPost, Path: "metadata-attachment/titles/:title/previews/:preview/confirm", Where: attachmentPreviewPath, Handle: attachmentFamily(h.confirmAttachment)},
		{Method: http.MethodGet, Path: "metadata-attachment/titles/:title/extensions/provider", Where: attachmentRoutePath, Handle: attachmentFamily(h.extensionFacts)},
		{Method: http.MethodPost, Path: "metadata-attachment/titles/:title/extensions/previews", Where: attachmentRoutePath, Handle: attachmentFamily(h.previewExtension)},
		{Method: http.MethodPost, Path: "metadata-attachment/titles/:title/extensions/previews/:preview/confirm", Where: attachmentPreviewPath, Handle: attachmentFamily(h.confirmExtension)},
		{Method: "*", Path: "metadata-attachment/...rest", Where: func(path string) bool { return strings.HasPrefix(path, "metadata-attachment/") },
			Handle: attachmentFamily(func(r *api.Request) (api.Response, error) {
				return api.Response{}, api.Fail(404, "Unknown attachment endpoint.")
			})},
		{Method: "*", Path: "manage/metadata-sources", Handle: h.metadataSourceRoute},
		{Method: "*", Path: "manage/metadata-sources/...rest", Handle: h.metadataSourceRoute},
	}
	for i := range routes {
		routes[i].Group = MetadataGroup
		routes[i].NotReady = "pending independent review"
		routes[i].StartupOnly = true
	}
	routes[0].Tables = metadataTables
	return routes
}
