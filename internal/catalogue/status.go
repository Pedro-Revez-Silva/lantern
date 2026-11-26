package catalogue

import (
	"lantern/internal/api"
	"lantern/internal/media"
)

const (
	messageOffline      = "The library folder is unavailable now. Its catalogue entries and viewing history are kept."
	messageUnconfigured = "This library is no longer configured. Its files are unavailable; catalogue entries and history are kept."
)

type LibrarySource struct {
	ID          any     `json:"id"`
	Name        any     `json:"name"`
	Kind        any     `json:"kind"`
	Legacy      bool    `json:"legacy"`
	Available   bool    `json:"available"`
	State       any     `json:"state"`
	Message     any     `json:"message"`
	LastScan    any     `json:"lastScan"`
	LastSuccess any     `json:"lastSuccess"`
	Files       float64 `json:"files"`
	Titles      float64 `json:"titles"`
	Probed      float64 `json:"probed"`
	Unprobed    float64 `json:"unprobed"`
	Skipped     float64 `json:"skipped"`
}

type Status struct {
	MediaRootConfigured bool            `json:"mediaRootConfigured"`
	Files               any             `json:"files"`
	Titles              any             `json:"titles"`
	LastScan            any             `json:"lastScan"`
	DemoMediaReady      bool            `json:"demoMediaReady"`
	Acquisition         string          `json:"acquisition"`
	Playback            string          `json:"playback"`
	SubtitleLanguages   []string        `json:"subtitleLanguages"`
	Libraries           []LibrarySource `json:"libraries"`
	ConfigurationError  *string         `json:"configurationError"`
	UnassignedFiles     any             `json:"unassignedFiles"`
}

func orZero(row media.Row, key string) float64 {
	value := js(row, key)
	if value == nil {
		return 0
	}
	return api.Number(value)
}

func (m *Model) count(query string) (any, error) {
	row, err := m.one(query)
	return js(row, "n"), err
}

func (m *Model) Status(acquisitionReady bool) (*Status, error) {
	config := m.media.Libraries()
	status := &Status{MediaRootConfigured: len(config.Libraries) > 0, Acquisition: "not-configured", Playback: "direct", SubtitleLanguages: []string{"en", "pt-PT"}, Libraries: []LibrarySource{}, ConfigurationError: config.Error}
	if acquisitionReady {
		status.Acquisition = "configured"
	}
	var err error
	if status.Files, err = m.count("SELECT COUNT(*) n FROM files WHERE present=1"); err != nil {
		return nil, err
	}
	if status.Titles, err = m.count("SELECT COUNT(*) n FROM titles"); err != nil {
		return nil, err
	}
	scan, err := m.one("SELECT value FROM settings WHERE key='last_scan'")
	if err != nil {
		return nil, err
	}
	status.LastScan = js(scan, "value")
	demo, err := m.exists("SELECT id FROM files WHERE source='demo' AND present=1")
	if err != nil {
		return nil, err
	}
	status.DemoMediaReady = demo
	sourceRows, err := m.all("SELECT * FROM library_sources")
	if err != nil {
		return nil, err
	}
	rows := map[string]media.Row{}
	for _, row := range sourceRows {
		rows[api.JSString(js(row, "id"))] = row
	}
	countRows, err := m.all(`SELECT f.library_id,COUNT(*) files,COUNT(DISTINCT f.title_id) titles,
          SUM(CASE WHEN p.ok=1 THEN 1 ELSE 0 END) probed
         FROM files f LEFT JOIN library_probes p ON p.path=f.path
         WHERE f.source='library' AND f.present=1 AND f.library_id IS NOT NULL GROUP BY f.library_id`)
	if err != nil {
		return nil, err
	}
	counts := map[string]media.Row{}
	var order []string
	for _, row := range countRows {
		id := api.JSString(js(row, "library_id"))
		if _, seen := counts[id]; !seen {
			order = append(order, id)
		}
		counts[id] = row
	}
	source := func(id string, name, kind any, legacy, available bool, state, message any) LibrarySource {
		row, count := rows[id], counts[id]
		files, probed := orZero(count, "files"), orZero(count, "probed")
		return LibrarySource{ID: id, Name: name, Kind: kind, Legacy: legacy, Available: available, State: state, Message: message,
			LastScan: js(row, "scanned_at"), LastSuccess: js(row, "succeeded_at"), Files: files, Titles: orZero(count, "titles"),
			Probed: probed, Unprobed: files - probed, Skipped: orZero(row, "skipped")}
	}
	configured := map[string]bool{}
	for _, library := range config.Libraries {
		configured[library.ID] = true
		row := rows[library.ID]
		var state any = "invalid"
		var message any = library.Problem
		if library.Problem == "" {
			state = js(row, "state")
			if state == nil {
				state = "never-scanned"
			}
			if !library.Online {
				message = messageOffline
			} else if message = js(row, "message"); !truthy(message) {
				message = nil
			}
		}
		status.Libraries = append(status.Libraries, source(library.ID, library.Name, library.Kind, library.Legacy, library.Online && library.Problem == "", state, message))
	}
	for _, id := range order {
		if configured[id] {
			continue
		}
		row := rows[id]
		var name, kind any = js(row, "name"), js(row, "kind")
		if name == nil {
			name = id
		}
		if kind == nil {
			kind = "mixed"
		}
		status.Libraries = append(status.Libraries, source(id, name, kind, id == "media", false, "unconfigured", messageUnconfigured))
	}
	if status.UnassignedFiles, err = m.count("SELECT COUNT(*) n FROM files WHERE source='library' AND present=1 AND library_id IS NULL"); err != nil {
		return nil, err
	}
	return status, nil
}
