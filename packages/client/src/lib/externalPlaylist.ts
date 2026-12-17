import type {
  ExternalPlaylistMatchBatchResponse,
  ExternalPlaylistResult,
  ExternalPlaylistTrack,
  ExternalTrackMatchResult,
  MusicSource,
} from '@music-together/shared'
import { SERVER_URL } from '@/lib/config'

const EXTERNAL_PLAYLIST_API = `${SERVER_URL}/api/music/external-playlist`

async function postJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${EXTERNAL_PLAYLIST_API}${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    signal,
  })

  if (!response.ok) {
    let message = `请求失败（${response.status}）`
    try {
      const payload: unknown = await response.json()
      if (payload && typeof payload === 'object') {
        const error = (payload as { error?: unknown }).error
        if (typeof error === 'string' && error.trim()) message = error.trim()
      }
    } catch (parseError) {
      // A cancelled request must surface as the original abort error, not a fallback message.
      if (signal?.aborted) throw parseError
    }
    throw new Error(message)
  }

  return (await response.json()) as T
}

/** Parse a public Spotify / Apple Music playlist or album link via the backend. */
export function parseExternalPlaylist(url: string, signal?: AbortSignal): Promise<ExternalPlaylistResult> {
  return postJson<ExternalPlaylistResult>('/parse', { url }, signal)
}

/**
 * Find the best playable track on the preferred sources for one external
 * playlist entry. Network and abort errors are thrown unchanged so callers can
 * distinguish cancellation (`AbortError`) from a failed request.
 */
export function matchExternalPlaylistTrack(
  track: ExternalPlaylistTrack,
  preferredSources: readonly MusicSource[],
  signal?: AbortSignal,
): Promise<ExternalTrackMatchResult> {
  return postJson<ExternalTrackMatchResult>('/match', { track, preferredSources }, signal)
}

/**
 * Batch-match up to EXTERNAL_PLAYLIST_MATCH_BATCH_MAX external tracks in a
 * single HTTP request to avoid tripping the per-caller match rate limit on
 * large playlists or priority switches.
 */
export async function matchExternalPlaylistTracksBatch(
  tracks: readonly ExternalPlaylistTrack[],
  preferredSources: readonly MusicSource[],
  signal?: AbortSignal,
): Promise<ExternalTrackMatchResult[]> {
  if (tracks.length === 0) return []
  const payload = await postJson<ExternalPlaylistMatchBatchResponse>(
    '/match',
    { tracks, preferredSources },
    signal,
  )
  return Array.isArray(payload.matches) ? payload.matches : []
}

export interface MapWithConcurrencyOptions {
  /** Maximum number of mapper calls in flight. Defaults to 3. */
  concurrency?: number
  signal?: AbortSignal
}

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason
  return new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * Map items with bounded concurrency while preserving input order. No new
 * mapper calls start once the signal aborts; the returned promise then rejects
 * with the signal's reason. In-flight mappers should observe the signal
 * themselves (it is passed as the third argument) to stop promptly.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  mapper: (item: T, index: number, signal?: AbortSignal) => Promise<R>,
  options: MapWithConcurrencyOptions = {},
): Promise<R[]> {
  const { signal } = options
  if (signal?.aborted) throw abortReason(signal)
  const total = items.length
  if (total === 0) return []

  const requested = options.concurrency ?? 3
  const concurrency = Math.max(1, Math.min(total, Number.isFinite(requested) ? Math.floor(requested) : 3))
  const results = new Array<R>(total)
  let nextIndex = 0
  let stopped = false

  const work = (async () => {
    const workers = Array.from({ length: concurrency }, async () => {
      while (!stopped) {
        if (signal?.aborted) throw abortReason(signal)
        const index = nextIndex
        nextIndex += 1
        if (index >= total) return
        try {
          results[index] = await mapper(items[index], index, signal)
        } catch (error) {
          stopped = true
          throw error
        }
      }
    })
    await Promise.all(workers)
    return results
  })()

  if (!signal) return work

  let rejectOnAbort: ((reason: unknown) => void) | undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject
  })
  const onAbort = (): void => {
    stopped = true
    rejectOnAbort?.(abortReason(signal))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([work, abortPromise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
