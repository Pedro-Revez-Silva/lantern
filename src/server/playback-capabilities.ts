import { z } from 'zod'
import {
  CAPABILITY_CONTRACT,
  CAPABILITY_MAX_LEVELS,
  type CapabilityEvidence,
} from '../lib/playback-capabilities.ts'

/**
 * Strict, bounded body of `POST playback/:id/capabilities`
 * (docs/playback-capabilities.md). Unknown keys, unknown sources or more rungs
 * than any ladder has are refused; cross-field rules live in `evidenceProblem`.
 * Nothing here is persisted: no device fingerprint, user agent or model.
 */
export const capabilityEvidenceSchema: z.ZodType<CapabilityEvidence> = z
  .object({
    contract: z.literal(CAPABILITY_CONTRACT),
    source: z.enum(['media-capabilities', 'media-source', 'avplay-observed', 'not-checked']),
    reason: z.enum(['native-hls', 'no-api', 'avplay-no-query']).optional(),
    levels: z
      .array(
        z
          .object({
            id: z.string().regex(/^\d{1,4}$/),
            decode: z.enum(['supported', 'unsupported', 'unknown']),
            smooth: z.boolean().nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(CAPABILITY_MAX_LEVELS),
  })
  .strict()
