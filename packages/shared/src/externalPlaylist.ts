import * as z from 'zod/v4'
import { EXTERNAL_PLAYLIST_MATCH_BATCH_MAX } from './constants.js'
import type { Track } from './types.js'

// ---------------------------------------------------------------------------
// External playlist contracts (Spotify / Apple Music public links)
// ---------------------------------------------------------------------------

export type ExternalPlaylistProvider = 'spotify' | 'apple-music'

export type ExternalPlaylistKind = 'playlist' | 'album'

export interface ExternalPlaylistUrl {
  provider: ExternalPlaylistProvider
  kind: ExternalPlaylistKind
  id: string
  /** Apple Music storefront country (2 letters, as it appeared in the link). */
  country?: string
  /** Apple Music URL slug (between the kind and the id). */
  slug?: string
  /** Provider canonical URL with tracking query/hash and locale prefix removed. */
  canonicalUrl: string
}

export interface ExternalPlaylistTrack {
  title: string
  artist: string[]
  album: string
  /** Duration in whole seconds (0 when unknown). */
  duration: number
}

export interface ExternalPlaylistResult {
  provider: ExternalPlaylistProvider
  kind: ExternalPlaylistKind
  id: string
  name: string
  cover: string
  creator: string
  description: string
  /** Upstream total when known, otherwise the number of tracks seen upstream. */
  trackCount: number
  tracks: ExternalPlaylistTrack[]
  /** True when upstream had more than EXTERNAL_PLAYLIST_MAX_TRACKS entries. */
  truncated: boolean
}

export type ExternalTrackMatchConfidence = 'exact' | 'fuzzy' | 'unmatched'

export interface ExternalTrackMatchResult {
  track: Track | null
  confidence: ExternalTrackMatchConfidence
  score: number
  /** Up to 3 best distinct candidates, ordered by score then source priority. */
  candidates: Track[]
}

export interface ExternalTrackMatchInput {
  title: string
  artist: string | string[]
  album?: string
  /** Duration in seconds when known. */
  duration?: number
}

/** Sources searched (in this order) when a match request omits preferredSources. */
export const DEFAULT_EXTERNAL_PLAYLIST_SOURCES = ['netease', 'tencent', 'kugou', 'youtube'] as const

const SPOTIFY_HOST = 'open.spotify.com'
const APPLE_MUSIC_HOST = 'music.apple.com'

const SPOTIFY_PATH_RE = /^(?:\/intl-[A-Za-z]{2}(?:-[A-Za-z]{2})?)?\/(playlist|album)\/([A-Za-z0-9]{6,64})\/?$/

const APPLE_MUSIC_PATH_RE =
  /^\/([A-Za-z]{2})\/(playlist|album)(?:\/((?:[A-Za-z0-9._-]|%[0-9A-Fa-f]{2})+))?\/([A-Za-z0-9._-]+)\/?$/
const APPLE_MUSIC_ALBUM_ID_RE = /^\d{4,20}$/
const APPLE_MUSIC_PLAYLIST_ID_RE = /^pl\.[A-Za-z0-9._-]{3,80}$/
const FORBIDDEN_ENCODED_PATH_RE = /%(?:2f|5c|00)/i

function isSafeAppleMusicSlug(slug: string): boolean {
  if (!slug || slug === '.' || slug === '..') return false
  if (FORBIDDEN_ENCODED_PATH_RE.test(slug)) return false
  try {
    const decoded = decodeURIComponent(slug)
    if (!decoded || decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return false
    }
  } catch {
    return false
  }
  return true
}

function isValidAppleMusicId(kind: ExternalPlaylistKind, id: string): boolean {
  return kind === 'album' ? APPLE_MUSIC_ALBUM_ID_RE.test(id) : APPLE_MUSIC_PLAYLIST_ID_RE.test(id)
}

/**
 * Parse a public Spotify / Apple Music playlist or album link into a strict,
 * canonical descriptor. Only https on the exact provider host with default
 * port and no credentials is accepted; everything else returns null so the
 * caller can never be steered toward another origin.
 */
export function parseExternalPlaylistUrl(input: string): ExternalPlaylistUrl | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed || !/^https:\/\//i.test(trimmed)) return null

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }

  if (url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.port !== '' && url.port !== '443') return null

  if (url.hostname === SPOTIFY_HOST) {
    const match = SPOTIFY_PATH_RE.exec(url.pathname)
    if (!match) return null
    const kind = match[1] as ExternalPlaylistKind
    const id = match[2]
    return {
      provider: 'spotify',
      kind,
      id,
      canonicalUrl: `https://${SPOTIFY_HOST}/${kind}/${id}`,
    }
  }

  if (url.hostname === APPLE_MUSIC_HOST) {
    const match = APPLE_MUSIC_PATH_RE.exec(url.pathname)
    if (!match) return null
    const country = match[1]
    const kind = match[2] as ExternalPlaylistKind
    const slug = match[3]
    const id = match[4]
    if (!id || !isValidAppleMusicId(kind, id)) return null
    if (slug !== undefined && !isSafeAppleMusicSlug(slug)) return null
    return {
      provider: 'apple-music',
      kind,
      id,
      country,
      ...(slug !== undefined ? { slug } : {}),
      canonicalUrl:
        slug !== undefined
          ? `https://${APPLE_MUSIC_HOST}/${country}/${kind}/${slug}/${id}`
          : `https://${APPLE_MUSIC_HOST}/${country}/${kind}/${id}`,
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// Zod schemas for the REST boundary
// ---------------------------------------------------------------------------

export const externalPlaylistParseRequestSchema = z.strictObject({
  url: z.string({ error: '请输入歌单链接' }).trim().min(1, '请输入歌单链接').max(2048, '歌单链接过长'),
})

const externalMusicSourceSchema = z.enum(['netease', 'tencent', 'kugou', 'bilibili', 'bandcamp', 'youtube'], {
  error: '不支持的音源',
})

const preferredSourcesSchema = z
  .array(externalMusicSourceSchema)
  .min(1, '至少保留一个搜索音源')
  .max(6, '搜索音源数量超出上限')
  .optional()
  .default(() => [...DEFAULT_EXTERNAL_PLAYLIST_SOURCES])

const externalMatchArtistSchema = z
  .union(
    [
      z.string().trim().max(300, '歌手名过长'),
      z.array(z.string().trim().max(200, '歌手名过长')).max(20, '歌手数量过多'),
    ],
    {
      error: '歌手格式无效',
    },
  )
  .nullish()
  .transform((value) => value ?? '')

export const externalTrackMatchInputSchema = z.strictObject({
  title: z.string({ error: '歌曲标题不能为空' }).trim().min(1, '歌曲标题不能为空').max(500, '歌曲标题过长'),
  artist: externalMatchArtistSchema,
  album: z
    .string()
    .trim()
    .max(500, '专辑名过长')
    .nullish()
    .transform((value) => value ?? ''),
  duration: z
    .number({ error: '时长必须是数字' })
    .finite('时长格式无效')
    .min(0, '时长不能为负数')
    .max(86400, '时长超出允许范围')
    .optional(),
})

export const externalPlaylistMatchSingleRequestSchema = z.strictObject({
  track: externalTrackMatchInputSchema,
  preferredSources: preferredSourcesSchema,
})

export const externalPlaylistMatchBatchRequestSchema = z.strictObject({
  tracks: z
    .array(externalTrackMatchInputSchema)
    .min(1, '至少提供一首歌曲')
    .max(EXTERNAL_PLAYLIST_MATCH_BATCH_MAX, `单次最多匹配 ${EXTERNAL_PLAYLIST_MATCH_BATCH_MAX} 首歌曲`),
  preferredSources: preferredSourcesSchema,
})

export const externalPlaylistMatchRequestSchema = z.union(
  [externalPlaylistMatchSingleRequestSchema, externalPlaylistMatchBatchRequestSchema],
  { error: '请提供单首歌曲 track 或批量歌曲 tracks' },
)

export type ExternalPlaylistParseRequest = z.infer<typeof externalPlaylistParseRequestSchema>
export type ExternalTrackMatchInputPayload = z.infer<typeof externalTrackMatchInputSchema>
export type ExternalPlaylistMatchSingleRequest = z.infer<typeof externalPlaylistMatchSingleRequestSchema>
export type ExternalPlaylistMatchBatchRequest = z.infer<typeof externalPlaylistMatchBatchRequestSchema>
export type ExternalPlaylistMatchRequest = z.infer<typeof externalPlaylistMatchRequestSchema>

export interface ExternalPlaylistMatchBatchResponse {
  matches: ExternalTrackMatchResult[]
}

/** Narrowing helper: true for the batch request shape. */
export function isExternalPlaylistMatchBatchRequest(
  request: ExternalPlaylistMatchRequest,
): request is ExternalPlaylistMatchBatchRequest {
  return 'tracks' in request
}
