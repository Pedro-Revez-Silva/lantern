import { RECORDING_ARCHIVE_SCOPE_ID, type MediaClaimResource } from './media-claims.ts'

/** Reserved parent, distinct from operator-configured media-library ids. */
export const ARCHIVE_MEDIA_SCOPE: MediaClaimResource = {
  kind: 'library',
  id: RECORDING_ARCHIVE_SCOPE_ID,
}
export const recordingMediaScope = (recording: string): MediaClaimResource => ({
  kind: 'recording',
  id: recording,
  libraryId: ARCHIVE_MEDIA_SCOPE.id,
})
export const archiveAssetScope = (asset: string): MediaClaimResource => ({
  kind: 'asset',
  id: asset,
  libraryId: ARCHIVE_MEDIA_SCOPE.id,
})
