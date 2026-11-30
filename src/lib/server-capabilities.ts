export type ServerCapabilities = {
  acquisition: boolean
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
  mediaProtection: true,
  libraryLifecycle: true,
  recordingLifecycle: true,
  jellyfinMigration: true,
  jellyfinOrganisation: true,
  seerrMigration: true,
  historyImport: true,
})
