import { LRUCache } from 'lru-cache'
import { logger } from '../utils/logger.js'

const LRCLIB_BASE_URL = 'https://lrclib.net/api'
const LRCLIB_TIMEOUT_MS = 5_000
const LRCLIB_USER_AGENT = 'VinylTogether/1.0 (https://github.com/dsdioV/vinyl-together)'

export interface LrclibRecord {
  id: number
  trackName: string
  artistName: string
  albumName: string
  /** Duration in seconds */
  duration: number
  instrumental: boolean
  plainLyrics: string
  syncedLyrics: string
}

const recordCache = new LRUCache<string, { value: LrclibRecord | null }>({
  max: 500,
  ttl: 60 * 60 * 1000, // 1 hour
})

function normalizeRecord(raw: unknown): LrclibRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'number' && Number.isInteger(r.id) && r.id > 0 ? r.id : 0
  if (!id) return null
  return {
    id,
    trackName: typeof r.trackName === 'string' ? r.trackName : typeof r.name === 'string' ? r.name : '',
    artistName: typeof r.artistName === 'string' ? r.artistName : '',
    albumName: typeof r.albumName === 'string' ? r.albumName : '',
    duration: typeof r.duration === 'number' && Number.isFinite(r.duration) ? Math.round(r.duration) : 0,
    instrumental: r.instrumental === true,
    plainLyrics: typeof r.plainLyrics === 'string' ? r.plainLyrics : '',
    syncedLyrics: typeof r.syncedLyrics === 'string' ? r.syncedLyrics : '',
  }
}

async function fetchLrclibJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': LRCLIB_USER_AGENT,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(LRCLIB_TIMEOUT_MS),
    })
    if (res.status === 404) return null
    if (!res.ok) {
      logger.warn(`LRCLIB HTTP ${res.status}: ${url}`)
      return null
    }
    return await res.json()
  } catch (err) {
    logger.warn('LRCLIB request failed', { url, error: String(err).slice(0, 200) })
    return null
  }
}

export async function getLrclibById(id: string): Promise<LrclibRecord | null> {
  if (!/^\d+$/.test(id)) return null
  const cached = recordCache.get(id)
  if (cached !== undefined) return cached.value

  const raw = await fetchLrclibJson(`${LRCLIB_BASE_URL}/get/${id}`)
  const record = normalizeRecord(raw)
  recordCache.set(id, { value: record })
  return record
}

export async function getLrclibExact(params: {
  title: string
  artist: string
  album?: string
  duration?: number
}): Promise<LrclibRecord | null> {
  const title = params.title.trim()
  const artist = params.artist.trim()
  if (!title || !artist) return null

  const qs = new URLSearchParams({
    track_name: title,
    artist_name: artist,
  })
  if (params.album?.trim()) qs.set('album_name', params.album.trim())
  if (params.duration && params.duration > 0) qs.set('duration', String(Math.round(params.duration)))

  const raw = await fetchLrclibJson(`${LRCLIB_BASE_URL}/get?${qs.toString()}`)
  const record = normalizeRecord(raw)
  if (record) {
    recordCache.set(String(record.id), { value: record })
  }
  return record
}

export async function searchLrclib(query: string, limit = 10): Promise<LrclibRecord[]> {
  const q = query.trim()
  if (!q) return []

  const qs = new URLSearchParams({ q })
  const raw = await fetchLrclibJson(`${LRCLIB_BASE_URL}/search?${qs.toString()}`)
  if (!Array.isArray(raw)) return []

  const out: LrclibRecord[] = []
  for (const item of raw) {
    const record = normalizeRecord(item)
    if (!record) continue
    recordCache.set(String(record.id), { value: record })
    out.push(record)
    if (out.length >= limit) break
  }
  return out
}

/** 仅用于测试重置内存缓存 */
export function clearLrclibCache(): void {
  recordCache.clear()
}
