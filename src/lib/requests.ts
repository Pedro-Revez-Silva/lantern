import type { RequestEvent, RequestItem, RequestStatus } from './types'

export const requestStages = [
  ['requested', 'Requested'],
  ['searching', 'Finding a copy'],
  ['downloading', 'Downloading'],
  ['validating', 'Checking files'],
  ['ready', 'Ready to watch'],
] as const

export function statusLabel(status: RequestStatus) {
  if (status === 'pending-approval') return 'Awaiting approval'
  if (status === 'declined') return 'Declined'
  if (status === 'partial') return 'Partially available'
  return status === 'failed'
    ? 'Needs attention'
    : status === 'withdrawn'
      ? 'Withdrawn'
      : requestStages.find(([key]) => key === status)![1]
}
export function requestDescription(request: RequestItem) {
  switch (request.status) {
    case 'pending-approval':
      return 'Your request is waiting for an administrator’s decision.'
    case 'declined':
      return (
        request.review.note || 'This request was declined. You can change it and request again.'
      )
    case 'partial':
      return 'Some requested episodes are available. Your remaining interest is kept.'
    case 'ready':
      return request.title.sample
        ? 'An official trailer is available to play.'
        : 'A playable file is in your library.'
    case 'withdrawn':
      return 'Your interest is withdrawn. Your history and other people’s requests are kept.'
    case 'searching':
      return 'Demo: looking for a suitable release.'
    case 'downloading':
      return 'Demo: a download is in progress.'
    case 'validating':
      return 'Demo: checking the downloaded files before playback.'
    case 'failed':
      return 'Demo: the download was interrupted. You can try the demo request again.'
    default:
      return request.simulated
        ? 'Demo: queued for another attempt.'
        : 'Your interest is saved. Acquisition is not connected yet.'
  }
}
export function eventLabel(event: RequestEvent) {
  if (event.kind === 'approved') return 'Request approved'
  if (event.kind === 'scope-updated') return 'You changed the requested seasons'
  if (event.kind === 'requested')
    return event.simulated ? 'Demo request queued' : 'You requested this title'
  if (event.kind === 'withdrawn') return 'You withdrew your request'
  if (event.kind === 'retry') return 'Demo request queued again'
  if (event.kind === 'failed') return 'Demo download interrupted'
  return `${event.simulated ? 'Demo: ' : ''}${statusLabel(event.kind)}`
}
export function requestDate(value: string, detailed = false) {
  const date = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`)
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    ...(detailed ? { hour: '2-digit', minute: '2-digit' } : {}),
  })
}
