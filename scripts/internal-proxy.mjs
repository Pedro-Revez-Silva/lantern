import { createHash, timingSafeEqual } from 'node:crypto'

const digest = (value) => createHash('sha256').update(value).digest()
const loopback = (peer) =>
  peer === '::1' || Boolean(peer?.startsWith('127.') || peer?.startsWith('::ffff:127.'))

export function internalProxyCheck(secret) {
  const expected = secret ? digest(secret) : undefined
  return (request, peer) =>
    expected !== undefined &&
    loopback(peer) &&
    timingSafeEqual(digest(request.headers.get('X-Lantern-Internal-Proxy-Secret') ?? ''), expected)
}
