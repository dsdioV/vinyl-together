import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalPlaylistResult, ExternalTrackMatchResult } from '@music-together/shared'

vi.mock('@/lib/config', () => ({ SERVER_URL: 'http://server.test' }))

import {
  mapWithConcurrency,
  matchExternalPlaylistTrack,
  matchExternalPlaylistTracksBatch,
  parseExternalPlaylist,
} from './externalPlaylist'

const sampleTrack = {
  title: '晴天',
  artist: ['周杰伦'],
  album: '叶惠美',
  duration: 269,
}

const playlistResult: ExternalPlaylistResult = {
  provider: 'spotify',
  kind: 'playlist',
  id: '37i9dQZF1DXcBWIGoYBM5M',
  name: 'Test Playlist',
  cover: 'https://i.scdn.co/image/abc',
  creator: 'Tester',
  description: '',
  trackCount: 1,
  tracks: [sampleTrack],
  truncated: false,
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

describe('external playlist API helpers', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts the playlist URL to /parse with credentials and forwards the signal', async () => {
    fetchMock.mockResolvedValue(jsonResponse(playlistResult))
    const controller = new AbortController()

    await expect(
      parseExternalPlaylist(' https://open.spotify.com/playlist/abc123 ', controller.signal),
    ).resolves.toEqual(playlistResult)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://server.test/api/music/external-playlist/parse')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(JSON.parse(String(init.body))).toEqual({ url: ' https://open.spotify.com/playlist/abc123 ' })
    expect(init.signal).toBe(controller.signal)
  })

  it('posts one track with preferred sources to /match', async () => {
    const match: ExternalTrackMatchResult = { track: null, confidence: 'unmatched', score: 0, candidates: [] }
    fetchMock.mockResolvedValue(jsonResponse(match))

    await expect(matchExternalPlaylistTrack(sampleTrack, ['netease', 'youtube'])).resolves.toEqual(match)

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://server.test/api/music/external-playlist/match')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(JSON.parse(String(init.body))).toEqual({
      track: sampleTrack,
      preferredSources: ['netease', 'youtube'],
    })
  })

  it('posts a batch of tracks to /match and returns the matches array', async () => {
    const secondTrack = { title: '稻香', artist: ['周杰伦'], album: '魔杰座', duration: 223 }
    const matches: ExternalTrackMatchResult[] = [
      { track: null, confidence: 'unmatched', score: 0, candidates: [] },
      { track: null, confidence: 'unmatched', score: 0, candidates: [] },
    ]
    fetchMock.mockResolvedValue(jsonResponse({ matches }))

    await expect(matchExternalPlaylistTracksBatch([sampleTrack, secondTrack], ['netease', 'youtube'])).resolves.toEqual(
      matches,
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('http://server.test/api/music/external-playlist/match')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')
    expect(JSON.parse(String(init.body))).toEqual({
      tracks: [sampleTrack, secondTrack],
      preferredSources: ['netease', 'youtube'],
    })
  })

  it('returns an empty array without calling fetch for an empty batch', async () => {
    await expect(matchExternalPlaylistTracksBatch([], ['netease'])).resolves.toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('throws the server error message for a non-2xx JSON response', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: '歌单或专辑不存在、为私密内容或当前地区不可用', code: 'NOT_FOUND_OR_PRIVATE' }, 404),
    )

    await expect(parseExternalPlaylist('https://open.spotify.com/playlist/abc123')).rejects.toThrow(
      '歌单或专辑不存在、为私密内容或当前地区不可用',
    )
  })

  it('falls back to a status message when the error body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }))

    await expect(parseExternalPlaylist('https://open.spotify.com/playlist/abc123')).rejects.toThrow('请求失败（502）')
  })

  it('rethrows network errors unchanged', async () => {
    const networkError = new TypeError('fetch failed')
    fetchMock.mockRejectedValue(networkError)

    await expect(matchExternalPlaylistTrack(sampleTrack, ['netease'])).rejects.toBe(networkError)
  })

  it('rethrows AbortError unchanged so callers can detect cancellation', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError')
    fetchMock.mockRejectedValue(abortError)
    const controller = new AbortController()
    controller.abort()

    const failure = await parseExternalPlaylist('https://open.spotify.com/playlist/abc123', controller.signal).catch(
      (error: unknown) => error,
    )
    expect(failure).toBe(abortError)
    expect((failure as DOMException).name).toBe('AbortError')
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('mapWithConcurrency', () => {
  it('preserves input order while limiting in-flight work', async () => {
    let active = 0
    let peak = 0
    const gates = [deferred<string>(), deferred<string>(), deferred<string>(), deferred<string>(), deferred<string>()]

    const promise = mapWithConcurrency(
      [0, 1, 2, 3, 4],
      async (item) => {
        active += 1
        peak = Math.max(peak, active)
        const value = await gates[item].promise
        active -= 1
        return value
      },
      { concurrency: 2 },
    )

    // Let the first two workers pick up items 0 and 1.
    await Promise.resolve()
    await Promise.resolve()
    expect(active).toBe(2)
    expect(peak).toBe(2)

    // Resolve item 1 first; item 0 stays pending, so order must still be [a0, a1, ...].
    gates[1].resolve('a1')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    gates[0].resolve('a0')
    gates[2].resolve('a2')
    gates[3].resolve('a3')
    gates[4].resolve('a4')

    await expect(promise).resolves.toEqual(['a0', 'a1', 'a2', 'a3', 'a4'])
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('returns an empty array without calling the mapper', async () => {
    const mapper = vi.fn()
    await expect(mapWithConcurrency([], mapper)).resolves.toEqual([])
    expect(mapper).not.toHaveBeenCalled()
  })

  it('stops launching new work and rejects with the signal reason when aborted', async () => {
    const controller = new AbortController()
    const started: number[] = []
    const pending = [deferred<string>(), deferred<string>(), deferred<string>()]
    const reason = new DOMException('cancelled by user', 'AbortError')

    const promise = mapWithConcurrency(
      [0, 1, 2],
      async (item, _index, signal) => {
        started.push(item)
        void signal
        return pending[item].promise
      },
      { concurrency: 1, signal: controller.signal },
    )

    await Promise.resolve()
    await Promise.resolve()
    expect(started).toEqual([0])

    controller.abort(reason)
    await expect(promise).rejects.toBe(reason)

    // The in-flight mapper settling later must not start item 1.
    pending[0].resolve('late')
    await Promise.resolve()
    await Promise.resolve()
    expect(started).toEqual([0])
  })

  it('rejects immediately when given an already aborted signal', async () => {
    const controller = new AbortController()
    const reason = new DOMException('already cancelled', 'AbortError')
    controller.abort(reason)
    const mapper = vi.fn()

    await expect(mapWithConcurrency([1, 2], mapper, { signal: controller.signal })).rejects.toBe(reason)
    expect(mapper).not.toHaveBeenCalled()
  })

  it('propagates the first mapper failure and stops pulling more items', async () => {
    const started: number[] = []
    const boom = new Error('boom')

    await expect(
      mapWithConcurrency(
        [0, 1, 2, 3],
        async (item) => {
          started.push(item)
          if (item === 1) throw boom
          return item
        },
        { concurrency: 2 },
      ),
    ).rejects.toBe(boom)
    expect(started).toEqual(expect.arrayContaining([0, 1]))
    expect(started).not.toContain(3)
  })

  it('passes the abort signal to the mapper', async () => {
    const controller = new AbortController()
    const seen: Array<AbortSignal | undefined> = []
    await mapWithConcurrency(
      [1],
      async (_item, _index, signal) => {
        seen.push(signal)
        return 'ok'
      },
      { signal: controller.signal },
    )
    expect(seen).toEqual([controller.signal])
  })
})
