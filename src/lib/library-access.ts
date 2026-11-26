export const LIBRARY_ACCESS_PATH = 'manage/library-access'

export const LIBRARY_SCOPE_SUBJECTS = ['account', 'profile'] as const
export type LibraryScopeSubject = (typeof LIBRARY_SCOPE_SUBJECTS)[number]

export const LIBRARY_SCOPE_ORIGINS = ['native', 'jellyfin-migration'] as const
export type LibraryScopeOrigin = (typeof LIBRARY_SCOPE_ORIGINS)[number]

export type LibraryScopeView = {
  subject: LibraryScopeSubject
  subjectId: string
  subjectName: string
  accountName: string
  libraries: string[] | null
  origin: LibraryScopeOrigin
  revision: number
  updatedAt: number
}

export type LibraryAccessStatus = {
  libraries: { id: string; name: string; kind: string }[]
  scopes: LibraryScopeView[]
}

export type LibraryScopeChange = {
  subject: LibraryScopeSubject
  subjectId: string
  libraries: string[] | null
  revision: number
}
