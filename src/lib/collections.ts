import type { Title } from './types.ts'
export type CollectionSummary = {
  id: string
  name: string
  description: string
  archived: boolean
  count: number
  updatedAt: number
  included?: boolean
}
export type Collection = CollectionSummary & { titles: Title[] }
export type RecommendationSignal = 'like' | 'dislike' | 'hide' | null
