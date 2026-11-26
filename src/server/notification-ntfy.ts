/** ntfy's topic publishing protocol. Only generic Lantern alert facts enter here. */
export function ntfyTopic(url: URL): string | null {
  // /topic/sequence is a different publishing route, not evidence of a proxy.
  // A proxy base and topic must be configured separately by the operator.
  if (url.search || !/^\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname)) return null
  return url.pathname.slice(1)
}

/** No recipient values are included in this permanent configuration refusal. */
export class NtfyTopicMismatch extends Error {}

export function validNtfyToken(token: string) {
  // RFC 6750 bearer token characters, with bounded size and no whitespace.
  return token.length >= 16 && token.length <= 1024 && /^[A-Za-z0-9._~+/-]+=*$/.test(token)
}

export function ntfyRequest(token: string, id: string, text: string, link: string | null) {
  return {
    body: text,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'User-Agent': 'Lantern-Alerts/1',
      Authorization: `Bearer ${token}`,
      'X-Lantern-Delivery': id,
      // Modern ntfy clients update this message on retries. Older clients may
      // still notify twice: delivery remains at-least-once, never exactly-once.
      'X-Sequence-ID': `lantern-${id}`,
      ...(link ? { 'X-Click': link } : {}),
    },
  }
}

/**
 * A 2xx HTML login page or malformed success is an unknown publication outcome.
 * Bound the acknowledgement before parsing; never retain or expose its contents.
 */
export async function ntfyAcknowledged(
  response: Response,
  expected: { topic: string; text: string; link: string | null },
) {
  const maximum = 16 * 1024
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel().catch(() => {})
    return false
  }
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > maximum)) {
    await response.body?.cancel().catch(() => {})
    return false
  }
  const reader = response.body?.getReader()
  if (!reader) return false
  try {
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maximum) return false
      chunks.push(value)
    }
    const bytes = Buffer.concat(chunks, size)
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (value == null || typeof value !== 'object' || Array.isArray(value)) return false
    const message = value as Record<string, unknown>
    const publication =
      message.event === 'message' &&
      typeof message.id === 'string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(message.id) &&
      Number.isSafeInteger(message.time) &&
      (message.time as number) >= 0
    if (publication && typeof message.topic === 'string' && message.topic !== expected.topic)
      throw new NtfyTopicMismatch()
    return (
      publication &&
      message.topic === expected.topic &&
      message.message === expected.text &&
      (expected.link == null || message.click === expected.link)
    )
  } catch (error) {
    if (error instanceof NtfyTopicMismatch) throw error
    return false
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
