package routes

import "lantern/internal/nodeenv"

type serverCapabilities struct {
	Acquisition             bool `json:"acquisition"`
	CompletedDownloadReview bool `json:"completedDownloadReview"`
	MediaProtection         bool `json:"mediaProtection"`
	LibraryLifecycle        bool `json:"libraryLifecycle"`
	RecordingLifecycle      bool `json:"recordingLifecycle"`
	JellyfinMigration       bool `json:"jellyfinMigration"`
	JellyfinOrganisation    bool `json:"jellyfinOrganisation"`
	SeerrMigration          bool `json:"seerrMigration"`
	HistoryImport           bool `json:"historyImport"`
}

func capabilities(env nodeenv.Options) serverCapabilities {
	available := !env.Standalone
	return serverCapabilities{
		Acquisition:             available || env.NativeAcquisition,
		CompletedDownloadReview: available || env.NativeDownloadReview,
		MediaProtection:         available || env.NativeLibraryCleanup,
		LibraryLifecycle:        available || env.NativeLibraryCleanup,
		RecordingLifecycle:      available || env.NativeRecordingCleanup,
		JellyfinMigration:       available || env.NativeJellyfinMigration,
		JellyfinOrganisation:    available || env.NativeJellyfinOrganisation,
		SeerrMigration:          available || env.NativeSeerrMigration,
		HistoryImport:           available || env.NativeHistoryImport,
	}
}
