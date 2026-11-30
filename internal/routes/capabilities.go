package routes

type serverCapabilities struct {
	Acquisition          bool `json:"acquisition"`
	MediaProtection      bool `json:"mediaProtection"`
	LibraryLifecycle     bool `json:"libraryLifecycle"`
	RecordingLifecycle   bool `json:"recordingLifecycle"`
	JellyfinMigration    bool `json:"jellyfinMigration"`
	JellyfinOrganisation bool `json:"jellyfinOrganisation"`
	SeerrMigration       bool `json:"seerrMigration"`
	HistoryImport        bool `json:"historyImport"`
}

func capabilities(standalone bool) serverCapabilities {
	available := !standalone
	return serverCapabilities{
		Acquisition:          available,
		MediaProtection:      available,
		LibraryLifecycle:     available,
		RecordingLifecycle:   available,
		JellyfinMigration:    available,
		JellyfinOrganisation: available,
		SeerrMigration:       available,
		HistoryImport:        available,
	}
}
