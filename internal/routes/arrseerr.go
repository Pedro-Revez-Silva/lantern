package routes

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/nodeenv"
)

const (
	seerrUnexpected       = "Seerr answered in a way Lantern does not understand."
	seerrUnreachable      = "Seerr could not be reached. Check that it is running, then try again."
	seerrArrUnkeptAddress = "Seerr’s address for this server is malformed or carries credentials, so Lantern did not keep it."
)

var (
	seerrInstanceID  = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
	seerrImportKey   = regexp.MustCompile(`^[A-Za-z0-9+/=._~-]{16,512}$`)
	seerrHostname    = regexp.MustCompile(`^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\[[0-9A-Fa-f:.]{2,45}\]$`)
	seerrBasePath    = regexp.MustCompile(`^/?(?:[A-Za-z0-9._~-]+/)*[A-Za-z0-9._~-]*$`)
	seerrOverrideTag = regexp.MustCompile(`^[0-9]{1,9}$`)
)

type arrSeerrConfig struct {
	base                    *jellyfinBaseURL
	key, instance, revision string
}

type arrSetupConfiguration struct {
	State   string                  `json:"state"`
	Problem jsjson.Optional[string] `json:"problem"`
}

func arrSeerrConfiguration(raw nodeenv.SeerrImport) (arrSetupConfiguration, arrSeerrConfig) {
	raw = nodeenv.SeerrImport{
		URL: jsstring.Trim(raw.URL), APIKey: jsstring.Trim(raw.APIKey),
		Instance: jsstring.Trim(raw.Instance), JellyfinServer: jsstring.Trim(raw.JellyfinServer),
	}
	if raw == (nodeenv.SeerrImport{}) {
		return arrSetupConfiguration{State: "off"}, arrSeerrConfig{}
	}
	invalid := func(message string) (arrSetupConfiguration, arrSeerrConfig) {
		return arrSetupConfiguration{"invalid", jsjson.Some(message)}, arrSeerrConfig{}
	}
	if raw.URL == "" || raw.APIKey == "" || raw.Instance == "" {
		return invalid("Set the Seerr import address, API key and Seerr instance identity together, then restart Lantern.")
	}
	base, err := canonicalServiceBase(raw.URL, true)
	if err != nil {
		if sourceMessage(err, "") == jellyfinPlainAddress {
			return invalid("The Seerr import address must be a plain http(s) address without credentials.")
		}
		return invalid("The Seerr import address is not a valid address.")
	}
	if !seerrImportKey.MatchString(raw.APIKey) {
		return invalid("The Seerr import API key is malformed.")
	}
	instance := strings.ToLower(raw.Instance)
	if !seerrInstanceID.MatchString(instance) {
		return invalid("The Seerr instance identity is malformed.")
	}
	jellyfin := strings.ToLower(strings.ReplaceAll(raw.JellyfinServer, "-", ""))
	if raw.JellyfinServer != "" {
		if _, ok := arrDigestInput(jellyfin); !ok {
			return invalid("The Jellyfin server identity for Seerr people is malformed.")
		}
	}
	return arrSetupConfiguration{State: "ready"}, arrSeerrConfig{
		base, raw.APIKey, instance, arrHash([]any{"seerr-1", base.String(), instance, downloadNullable(jellyfin)}),
	}
}

func (a *arrRoutes) seerrReady() (arrSeerrConfig, error) {
	status, config := arrSeerrConfiguration(a.env.SeerrImport)
	if status.State == "ready" {
		return config, nil
	}
	if problem, ok := status.Problem.Get(); ok {
		return config, api.Fail(409, problem)
	}
	return config, api.Fail(409, "Connect the Seerr import in the server settings before reading Seerr’s Radarr and Sonarr setup.")
}

type arrAddressView struct {
	Scheme   string `json:"scheme"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	BasePath string `json:"basePath"`
}

func (a arrAddress) view() arrAddressView { return arrAddressView{a.scheme, a.host, a.port, a.path} }

type arrSeerrAnime struct {
	QualityProfileID any       `json:"qualityProfileId"`
	RootFolderPath   any       `json:"rootFolderPath"`
	Tags             []float64 `json:"tags"`
}

type arrSeerrServer struct {
	App                 string          `json:"app"`
	ServerID            float64         `json:"serverId"`
	Name                string          `json:"name"`
	Address             *arrAddressView `json:"address"`
	AddressProblem      any             `json:"addressProblem"`
	Is4K                bool            `json:"is4k"`
	IsDefault           bool            `json:"isDefault"`
	QualityProfileID    float64         `json:"qualityProfileId"`
	QualityProfileName  string          `json:"qualityProfileName"`
	RootFolderPath      string          `json:"rootFolderPath"`
	Tags                []float64       `json:"tags"`
	SearchOnAdd         bool            `json:"searchOnAdd"`
	TagRequests         bool            `json:"tagRequests"`
	OverrideRuleIDs     []float64       `json:"overrideRuleIds"`
	MinimumAvailability any             `json:"minimumAvailability"`
	SeasonFolder        any             `json:"seasonFolder"`
	SeriesType          any             `json:"seriesType"`
	Anime               *arrSeerrAnime  `json:"anime"`
}

type arrSeerrRule struct {
	ID               float64   `json:"id"`
	App              any       `json:"app"`
	ServerID         any       `json:"serverId"`
	Conditions       []string  `json:"conditions"`
	QualityProfileID any       `json:"qualityProfileId"`
	RootFolderPath   any       `json:"rootFolderPath"`
	Tags             []float64 `json:"tags"`
}

var arrSeerrSharedFields = []api.Field{
	arrField("id", arrInputInt),
	arrField("name", api.Text(api.Length(0, 200))),
	arrField("hostname", api.Text(api.Length(0, 255))),
	arrField("port", api.Integer(1, 65535)),
	arrField("useSsl", arrBool),
	arrOptionalNull("baseUrl", api.Text(api.Length(0, 200))),
	arrField("activeProfileId", arrInputInt),
	arrField("activeProfileName", api.Text(api.Length(0, 200))),
	arrField("activeDirectory", arrPath),
	arrField("tags", arrArray(arrInputInt, 50)),
	arrField("is4k", arrBool),
	arrField("isDefault", arrBool),
	arrField("preventSearch", arrBool),
	arrOptionalNull("tagRequests", arrBool),
	arrOptionalNull("overrideRule", arrArray(arrInputInt, 200)),
}

var (
	arrSeerrRadarr = arrArray(arrShape(append(slices.Clone(arrSeerrSharedFields),
		arrField("minimumAvailability", arrStatusText),
	)...), 20)
	arrSeerrSonarr = arrArray(arrShape(append(slices.Clone(arrSeerrSharedFields),
		arrField("seriesType", arrStatusText),
		arrOptionalNull("animeSeriesType", arrStatusText),
		arrOptionalNull("activeAnimeProfileId", arrInputInt),
		arrOptionalNull("activeAnimeDirectory", arrPath),
		arrOptionalNull("animeTags", arrArray(arrInputInt, 50)),
		arrField("enableSeasonFolders", arrBool),
	)...), 20)
	arrSeerrRules = arrArray(arrShape(
		arrField("id", arrInputInt),
		arrOptionalNull("radarrServiceId", arrInputInt),
		arrOptionalNull("sonarrServiceId", arrInputInt),
		arrOptionalNull("users", api.Text(api.Length(0, 4000))),
		arrOptionalNull("genre", api.Text(api.Length(0, 4000))),
		arrOptionalNull("language", api.Text(api.Length(0, 4000))),
		arrOptionalNull("keywords", api.Text(api.Length(0, 4000))),
		arrOptionalNull("profileId", arrInputInt),
		arrOptionalNull("rootFolder", arrPath),
		arrOptionalNull("tags", api.Text(api.Length(0, 4000), validSeerrOverrideTags)),
	), 200)
)

func validSeerrOverrideTags(raw string) (string, bool) {
	for tag := range strings.SplitSeq(raw, ",") {
		if tag = jsstring.Trim(tag); tag != "" && !seerrOverrideTag.MatchString(tag) {
			return "", false
		}
	}
	return raw, true
}

func arrSeerrServerAddress(server any) *arrAddressView {
	host, path := arrText(server, "hostname"), arrText(server, "baseUrl")
	if !seerrHostname.MatchString(host) || !seerrBasePath.MatchString(path) {
		return nil
	}
	scheme := "http"
	if arrFlag(server, "useSsl") {
		scheme = "https"
	}
	_, address, ok := arrBaseAddress(fmt.Sprintf("%s://%s:%d/%s", scheme, host, int(arrNumber(server, "port")), strings.TrimLeft(path, "/")))
	if !ok {
		return nil
	}
	view := address.view()
	return &view
}

func arrSortedNumbers(values []any) []float64 {
	out := arrSortedEpisodeIDs(values)
	return slices.Compact(out)
}

func sanitizeArrServer(app string, raw any) arrSeerrServer {
	server := arrSeerrServer{
		App: app, ServerID: arrNumber(raw, "id"), Name: jsstring.Trim(arrText(raw, "name")),
		Address: arrSeerrServerAddress(raw), Is4K: arrFlag(raw, "is4k"), IsDefault: arrFlag(raw, "isDefault"),
		QualityProfileID: arrNumber(raw, "activeProfileId"), QualityProfileName: arrText(raw, "activeProfileName"),
		RootFolderPath: arrText(raw, "activeDirectory"), Tags: arrSortedNumbers(arrList(raw, "tags")),
		SearchOnAdd: !arrFlag(raw, "preventSearch"), TagRequests: arrFlag(raw, "tagRequests"),
		OverrideRuleIDs:     arrSortedNumbers(arrList(raw, "overrideRule")),
		MinimumAvailability: arrValue(raw, "minimumAvailability"), SeasonFolder: arrValue(raw, "enableSeasonFolders"),
		SeriesType: arrValue(raw, "seriesType"),
	}
	if server.Address == nil {
		server.AddressProblem = seerrArrUnkeptAddress
	}
	if app == "sonarr" && (arrValue(raw, "activeAnimeProfileId") != nil || arrText(raw, "activeAnimeDirectory") != "") {
		server.Anime = &arrSeerrAnime{arrValue(raw, "activeAnimeProfileId"),
			downloadNullable(arrText(raw, "activeAnimeDirectory")), arrSortedNumbers(arrList(raw, "animeTags"))}
	}
	return server
}

func sanitizeArrRule(raw any) arrSeerrRule {
	out := arrSeerrRule{ID: arrNumber(raw, "id"), Conditions: []string{},
		QualityProfileID: arrValue(raw, "profileId"), RootFolderPath: downloadNullable(arrText(raw, "rootFolder")),
	}
	if id := arrValue(raw, "radarrServiceId"); id != nil {
		out.App, out.ServerID = "radarr", id
	} else if id := arrValue(raw, "sonarrServiceId"); id != nil {
		out.App, out.ServerID = "sonarr", id
	}
	for _, name := range []string{"users", "genre", "language", "keywords"} {
		if jsstring.Trim(arrText(raw, name)) != "" {
			out.Conditions = append(out.Conditions, name)
		}
	}
	var tags []any
	for value := range strings.SplitSeq(arrText(raw, "tags"), ",") {
		if value = jsstring.Trim(value); value != "" {
			tags = append(tags, api.Number(value))
		}
	}
	out.Tags = arrSortedNumbers(tags)
	return out
}

type arrSeerrSettings struct {
	Servers       []arrSeerrServer `json:"servers"`
	OverrideRules []arrSeerrRule   `json:"overrideRules"`
}

func (s arrSeerrSettings) sha(instance string) string {
	return arrHash([]any{"lantern-arr-setup-snapshot-v1", instance, s.Servers, s.OverrideRules})
}

func (a *arrRoutes) seerrRead(ctx context.Context, config arrSeerrConfig, path string, limit int64, check api.Check, allowMissing bool) (any, error) {
	response, err := sendAcquisitionHTTP(ctx, a.http.client, http.MethodGet,
		config.base.scheme+"://"+config.base.host+config.base.path+"api/v1/"+path, "",
		"X-Api-Key", config.key, "Accept", "application/json")
	if err != nil {
		return nil, api.Fail(502, seerrUnreachable)
	}
	status := response.StatusCode
	marked := len(response.Header.Values("X-Pilot-Guard")) != 0
	if status < 200 || status >= 300 || marked {
		response.Body.Close()
		switch status {
		case 301, 302, 303, 307, 308:
			return nil, api.Fail(502, seerrUnreachable)
		case 404:
			if allowMissing && !marked {
				return nil, nil
			}
			if !marked {
				return nil, api.Fail(502, seerrUnexpected)
			}
		case 401, 403:
			return nil, api.Fail(502, "Seerr refused Lantern’s key. Check the Seerr import API key in the server settings.")
		}
		return nil, api.Fail(502, "Seerr could not answer this read. Try again shortly.")
	}
	raw, err := arrBounded(response, limit)
	if err != nil {
		if errors.As(err, new(*api.Error)) {
			return nil, api.Fail(502, "Seerr sent more data than Lantern accepts for one read.")
		}
		return nil, api.Fail(502, seerrUnexpected)
	}
	value, err := jsjson.Parse(jsstring.Decode(raw))
	if err == nil {
		if value == nil && allowMissing {
			return nil, nil
		}
		if result, ok := check(value); ok {
			return result, nil
		}
	}
	return nil, api.Fail(502, seerrUnexpected)
}

func (a *arrRoutes) seerrArrSettings(ctx context.Context, config arrSeerrConfig) (arrSeerrSettings, error) {
	settings := arrSeerrSettings{Servers: []arrSeerrServer{}}
	public, err := a.seerrRead(ctx, config, "settings/public", arrResponseLimit, arrShape(
		arrField("plexClientIdentifier", api.Text(api.Length(0, 64))),
		arrOptionalNull("applicationTitle", api.Text(api.Length(0, 200))),
	), false)
	if err != nil {
		return settings, err
	}
	if strings.ToLower(arrText(public, "plexClientIdentifier")) != config.instance {
		return settings, api.Fail(409, "This Seerr is not the instance Lantern is configured to read. Nothing was read.")
	}
	for _, server := range []struct {
		app   string
		check api.Check
	}{{"radarr", arrSeerrRadarr}, {"sonarr", arrSeerrSonarr}} {
		value, err := a.seerrRead(ctx, config, "settings/"+server.app, 262144, server.check, false)
		if err != nil {
			return settings, err
		}
		for _, raw := range value.([]any) {
			settings.Servers = append(settings.Servers, sanitizeArrServer(server.app, raw))
		}
	}
	slices.SortStableFunc(settings.Servers, func(a, b arrSeerrServer) int {
		if a.App != b.App {
			return cmp.Compare(a.App, b.App)
		}
		return cmp.Compare(a.ServerID, b.ServerID)
	})
	rules, err := a.seerrRead(ctx, config, "overrideRule", 262144, arrSeerrRules, true)
	if err != nil {
		return settings, err
	}
	if rules != nil {
		list := rules.([]any)
		settings.OverrideRules = make([]arrSeerrRule, 0, len(list))
		for _, raw := range list {
			settings.OverrideRules = append(settings.OverrideRules, sanitizeArrRule(raw))
		}
		slices.SortStableFunc(settings.OverrideRules, func(a, b arrSeerrRule) int { return cmp.Compare(a.ID, b.ID) })
	}
	return settings, nil
}
