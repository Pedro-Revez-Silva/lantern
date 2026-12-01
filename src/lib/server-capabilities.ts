export type ServerCapabilities = {
  acquisition: boolean
  completedDownloadReview?: boolean
  mediaProtection: boolean
  libraryLifecycle: boolean
  recordingLifecycle: boolean
  jellyfinMigration: boolean
  jellyfinOrganisation: boolean
  seerrMigration: boolean
  historyImport: boolean
}

export const nodeServerCapabilities: ServerCapabilities = Object.freeze({
  acquisition: true,
  completedDownloadReview: true,
  mediaProtection: true,
  libraryLifecycle: true,
  recordingLifecycle: true,
  jellyfinMigration: true,
  jellyfinOrganisation: true,
  seerrMigration: true,
  historyImport: true,
})
