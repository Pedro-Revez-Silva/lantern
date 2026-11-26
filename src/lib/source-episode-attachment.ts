export const ATTACHMENT_BATCH_LIMIT = 25

export type AttachmentTarget = {
  titleId: string
  titleName: string
  episodeId: string
  episodeName: string
  creates: boolean
}

export type AttachmentEntry = {
  ref: string
  sourceName: string
  season: number | null
  episode: number | null
  file: string
  duration: number | null
  resolution: string | null
  target: AttachmentTarget | null
  refusal: string | null
}

export type AttachmentPlan = {
  migrationId: string
  entries: AttachmentEntry[]
  digest: string
  canConfirm: boolean
}

export type AttachmentReceipt = {
  id: string
  migrationId: string
  attached: { ref: string; fileId: string; episodeId: string; titleId: string }[]
  appliedAt: number
  alreadyApplied: boolean
}
