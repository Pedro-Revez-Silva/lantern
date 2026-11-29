package routes

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"lantern/internal/api"
)

const tvGuideBridgeLimit = 1 << 20

type tvGuideSnapshot struct {
	Version          int                    `json:"version"`
	Configured       bool                   `json:"configured"`
	Demo             bool                   `json:"demo"`
	PlaylistKey      string                 `json:"playlistKey"`
	GuideKey         string                 `json:"guideKey"`
	Generation       *string                `json:"generation"`
	Warning          *string                `json:"warning"`
	InvalidSelection bool                   `json:"invalidSelection"`
	Administrator    bool                   `json:"administrator"`
	Bindings         map[string]string      `json:"bindings"`
	Channels         map[string]tvGuideFeed `json:"channels"`
	WithoutStream    map[string]string      `json:"withoutStream"`
	ProgrammeSource  *tvProgrammeSource     `json:"programmeSource"`
}

type tvGuideFeed struct {
	Available     bool   `json:"available"`
	Format        string `json:"format"`
	Revision      string `json:"revision"`
	Configuration string `json:"configuration"`
}

type tvProgrammeSource struct {
	Loaded  bool `json:"loaded"`
	Problem bool `json:"problem"`
}

func ownedTVGuidePath(path string, mode os.FileMode) bool {
	st, err := os.Lstat(path)
	if err != nil {
		return false
	}
	owner, ok := st.Sys().(*syscall.Stat_t)
	return ok && owner.Uid == uint32(os.Geteuid()) && st.Mode() == mode
}

func tvGuideClient(path string) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				if !ownedTVGuidePath(filepath.Dir(path), os.ModeDir|0700) ||
					!ownedTVGuidePath(path, os.ModeSocket|0600) {
					return nil, api.ErrUnproven
				}
				return (&net.Dialer{}).DialContext(ctx, "unix", path)
			},
		},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
		Timeout:       30 * time.Second,
	}
}

func (g tvGuideRoutes) snapshot(r *api.Request, search *tvProgrammeRequest) (tvGuideSnapshot, error) {
	snapshot := tvGuideSnapshot{}
	params := url.Values{"device": {r.Device}, "profile": {r.Profile.ID}}
	if id := r.Param("channel"); id != "" {
		params.Set("channel", id)
	}
	path := "/v1"
	if search != nil {
		path = "/v1/programmes"
		if search.channel != "" {
			params.Set("channel", search.channel)
		}
	}
	request, err := http.NewRequestWithContext(r.Context(), http.MethodGet, "http://lantern"+path+"?"+params.Encode(), nil)
	if err != nil {
		return snapshot, api.ErrUnproven
	}
	response, err := g.client.Do(request)
	if err != nil {
		return snapshot, api.ErrUnproven
	}
	defer response.Body.Close()
	body := http.MaxBytesReader(nil, response.Body, tvGuideBridgeLimit)
	decoder := json.NewDecoder(body)
	switch response.StatusCode {
	case http.StatusOK:
		if err := decoder.Decode(&snapshot); err != nil || snapshot.Version != 1 ||
			snapshot.PlaylistKey != g.queries.playlistKey || snapshot.GuideKey != g.queries.guideKey ||
			snapshot.Configured != (g.queries.tv.Playlist != "") || (snapshot.ProgrammeSource != nil) != (search != nil) {
			return snapshot, api.ErrUnproven
		}
		return snapshot, nil
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusConflict:
		var refused struct {
			Error string `json:"error"`
		}
		if err := decoder.Decode(&refused); err == nil && refused.Error != "" {
			return snapshot, api.Fail(response.StatusCode, refused.Error)
		}
	}
	return snapshot, api.ErrUnproven
}
