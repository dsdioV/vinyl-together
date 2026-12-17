import express from 'express'
import type { Server } from 'node:http'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExternalPlaylistResult, ExternalTrackMatchResult, Track } from '@music-together/shared'

const mocks = vi.hoisted(() => ({
  fetchExternalPlaylist: vi.fn(),
  matchExternalTrack: vi.fn(),
}))

vi.mock('../services/externalPlaylistService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/externalPlaylistService.js')>()
  return { ...actual, fetchExternalPlaylist: mocks.fetchExternalPlaylist }
})

vi.mock('../services/externalTrackMatchService.js', () => ({
  matchExternalTrack: mocks.matchExternalTrack,
}))

vi.mock('../utils/logger.js', () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}))

import externalPlaylistRouter, {
  externalPlaylistRouter as namedRouter,
  resetExternalPlaylistRateLimits,
} from './externalPlaylist.js'
import { ExternalPlaylistError } from '../services/externalPlaylistService.js'

let server: Server
let baseUrl = ''

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.identityUserId = req.header('x-test-user-id') ?? undefined
    next()
  })
  app.use('/api/music/external-playlist', externalPlaylistRouter)
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Test server did not bind a TCP port')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
})

beforeEach(() => {
  mocks.fetchExternalPlaylist.mockReset()
  mocks.matchExternalTrack.mockReset()
  resetExternalPlaylistRateLimits()
})

const PARSE_PATH = '/api/music/external-playlist/parse'
const MATCH_PATH = '/api/music/external-playlist/match'

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const samplePlaylist: ExternalPlaylistResult = {
  provider: 'spotify',
  kind: 'playlist',
  id: '37i9dQZF1DXcBWIGoYBM5M',
  name: 'Road Trip',
  cover: 'https://i.scdn.co/image/cover',
  creator: 'Tester',
  description: 'A playlist',
  trackCount: 1,
  tracks: [{ title: 'Hello', artist: ['Adele'], album: '25', duration: 295 }],
  truncated: false,
}

const matchedTrack: Track = {
  id: 'track-1',
  title: 'Hello',
  artist: ['Adele'],
  album: '25',
  duration: 295,
  cover: '',
  source: 'netease',
  sourceId: 'source-1',
  urlId: 'url-1',
}

const sampleMatch: ExternalTrackMatchResult = {
  track: matchedTrack,
  confidence: 'exact',
  score: 1,
  candidates: [matchedTrack],
}

function matchResultFor(title: string): ExternalTrackMatchResult {
  const track: Track = { ...matchedTrack, id: `id-${title}`, title, sourceId: `source-${title}` }
  return { track, confidence: 'exact', score: 1, candidates: [track] }
}

describe('router export', () => {
  it('exposes the router as both default and named export', () => {
    expect(externalPlaylistRouter).toBe(namedRouter)
    expect(typeof resetExternalPlaylistRateLimits).toBe('function')
  })
})

describe('POST /api/music/external-playlist/parse', () => {
  it('trims the URL, calls the service and returns its result', async () => {
    mocks.fetchExternalPlaylist.mockResolvedValue(samplePlaylist)

    const response = await post(PARSE_PATH, {
      url: '  https://open.spotify.com/intl-zh/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x  ',
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(samplePlaylist)
    expect(mocks.fetchExternalPlaylist).toHaveBeenCalledTimes(1)
    expect(mocks.fetchExternalPlaylist).toHaveBeenCalledWith(
      'https://open.spotify.com/intl-zh/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x',
    )
  })

  it.each([
    ['empty url', { url: '' }, '请输入歌单链接'],
    ['blank url', { url: '   ' }, '请输入歌单链接'],
    ['missing url', {}, '请输入歌单链接'],
    ['non-string url', { url: 123 }, '请输入歌单链接'],
    ['overlong url', { url: `https://open.spotify.com/playlist/${'a'.repeat(2048)}` }, '歌单链接过长'],
    [
      'extra field',
      { url: 'https://open.spotify.com/playlist/abc123', redirect: 'https://evil.example' },
      '请求参数无效',
    ],
  ])('rejects %s with 400 and a Chinese message', async (_label, body, expectedMessage) => {
    const response = await post(PARSE_PATH, body)
    expect(response.status).toBe(400)
    const payload = (await response.json()) as { error: string }
    expect(payload.error).toBe(expectedMessage)
    expect(mocks.fetchExternalPlaylist).not.toHaveBeenCalled()
  })

  it.each([
    ['INVALID_URL', '无效或不支持的歌单链接', 400],
    ['UPSTREAM_TIMEOUT', '外部歌单解析超时，请检查网络或稍后重试', 504],
    ['UPSTREAM_UNAVAILABLE', '外部歌单服务暂时不可用，请稍后重试', 502],
    ['NOT_FOUND_OR_PRIVATE', '歌单或专辑不存在、为私密内容或当前地区不可用', 404],
    ['REGION_UNAVAILABLE', '歌单或专辑不存在、为私密内容或当前地区不可用', 403],
    ['REGION_UNAVAILABLE', '歌单或专辑不存在、为私密内容或当前地区不可用', 451],
    ['UPSTREAM_RATE_LIMITED', '外部歌单服务请求过于频繁，请稍后重试', 429],
    ['PARSE_FAILED', '未能读取到歌单曲目，可能为私密内容或当前地区不可用', 422],
    ['EMPTY_PLAYLIST', '未能读取到歌单曲目，可能为私密内容或当前地区不可用', 422],
  ])('maps ExternalPlaylistError %s (%i) to its status and JSON body', async (code, message, statusCode) => {
    mocks.fetchExternalPlaylist.mockRejectedValue(new ExternalPlaylistError(code, message, statusCode))

    const response = await post(PARSE_PATH, { url: 'https://open.spotify.com/playlist/abc123' })

    expect(response.status).toBe(statusCode)
    await expect(response.json()).resolves.toEqual({ error: message, code })
  })

  it('maps unexpected service failures to a generic 500 without leaking details', async () => {
    mocks.fetchExternalPlaylist.mockRejectedValue(new Error('secret internal stack detail'))

    const response = await post(PARSE_PATH, { url: 'https://open.spotify.com/playlist/abc123' })

    expect(response.status).toBe(500)
    const payload = (await response.json()) as { error: string }
    expect(payload.error).toBe('外部歌单解析失败，请稍后重试')
    expect(JSON.stringify(payload)).not.toContain('secret internal stack detail')
  })

  it('rate limits /parse at 20 requests per minute per identity, reports Retry-After and honours reset', async () => {
    mocks.fetchExternalPlaylist.mockResolvedValue(samplePlaylist)
    const headers = { 'x-test-user-id': 'parse-limit-user' }
    const body = { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }

    for (let index = 0; index < 20; index++) {
      const response = await post(PARSE_PATH, body, headers)
      expect(response.status).toBe(200)
    }
    expect(mocks.fetchExternalPlaylist).toHaveBeenCalledTimes(20)

    const limited = await post(PARSE_PATH, body, headers)
    expect(limited.status).toBe(429)
    await expect(limited.json()).resolves.toEqual({ error: '请求过于频繁，请稍后重试', code: 'RATE_LIMITED' })
    const retryAfter = limited.headers.get('retry-after')
    expect(retryAfter).toMatch(/^\d+$/)
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1)
    expect(Number(retryAfter)).toBeLessThanOrEqual(60)
    // The rate-limited request never reaches the handler.
    expect(mocks.fetchExternalPlaylist).toHaveBeenCalledTimes(20)

    // Another identity has its own bucket.
    const otherUser = await post(PARSE_PATH, body, { 'x-test-user-id': 'parse-limit-other' })
    expect(otherUser.status).toBe(200)

    // A rate-limited caller also cannot bypass the limiter with an invalid body.
    const limitedInvalid = await post(PARSE_PATH, { url: '' }, headers)
    expect(limitedInvalid.status).toBe(429)

    resetExternalPlaylistRateLimits()
    const afterReset = await post(PARSE_PATH, body, headers)
    expect(afterReset.status).toBe(200)
    expect(mocks.fetchExternalPlaylist).toHaveBeenCalledTimes(22)
  })

  it('falls back to the client IP bucket for anonymous callers', async () => {
    mocks.fetchExternalPlaylist.mockResolvedValue(samplePlaylist)
    const body = { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }
    for (let index = 0; index < 20; index++) {
      expect((await post(PARSE_PATH, body)).status).toBe(200)
    }
    const limited = await post(PARSE_PATH, body)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBeTruthy()
  })
})

describe('POST /api/music/external-playlist/match — single track', () => {
  it('normalizes the track, passes preferred sources and returns the result directly', async () => {
    mocks.matchExternalTrack.mockResolvedValue(sampleMatch)

    const response = await post(MATCH_PATH, {
      track: { title: '  Hello  ', artist: 'Adele', duration: 295 },
      preferredSources: ['netease', 'youtube'],
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(sampleMatch)
    expect(mocks.matchExternalTrack).toHaveBeenCalledTimes(1)
    expect(mocks.matchExternalTrack).toHaveBeenCalledWith(
      { title: 'Hello', artist: 'Adele', album: '', duration: 295 },
      { preferredSources: ['netease', 'youtube'] },
    )
  })

  it('applies defaults for omitted artist/album/duration/preferredSources', async () => {
    mocks.matchExternalTrack.mockResolvedValue(sampleMatch)

    const response = await post(MATCH_PATH, { track: { title: 'Hello' } })

    expect(response.status).toBe(200)
    expect(mocks.matchExternalTrack).toHaveBeenCalledWith(
      { title: 'Hello', artist: '', album: '' },
      { preferredSources: ['netease', 'tencent', 'kugou', 'youtube'] },
    )
  })

  it('returns unmatched results as-is', async () => {
    const unmatched: ExternalTrackMatchResult = { track: null, confidence: 'unmatched', score: 0, candidates: [] }
    mocks.matchExternalTrack.mockResolvedValue(unmatched)

    const response = await post(MATCH_PATH, { track: { title: 'Unknown', artist: ['Nobody'] } })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual(unmatched)
  })

  it('maps unexpected service failures to a generic 500', async () => {
    mocks.matchExternalTrack.mockRejectedValue(new Error('search stack exploded'))

    const response = await post(MATCH_PATH, { track: { title: 'Hello' } })

    expect(response.status).toBe(500)
    const payload = (await response.json()) as { error: string }
    expect(payload.error).toBe('歌曲匹配失败，请稍后重试')
    expect(JSON.stringify(payload)).not.toContain('search stack exploded')
  })
})

describe('POST /api/music/external-playlist/match — batch', () => {
  it('matches each track concurrently and returns results in input order', async () => {
    mocks.matchExternalTrack.mockImplementation(async (track: { title: string }) => {
      if (track.title === 'First') await new Promise((resolve) => setTimeout(resolve, 20))
      return matchResultFor(track.title)
    })

    const response = await post(MATCH_PATH, {
      tracks: [
        { title: 'First', artist: 'A' },
        { title: 'Second', artist: 'B' },
        { title: 'Third', artist: 'C' },
      ],
      preferredSources: ['tencent', 'netease'],
    })

    expect(response.status).toBe(200)
    const payload = (await response.json()) as { matches: ExternalTrackMatchResult[] }
    expect(payload.matches.map((match) => match.track?.title)).toEqual(['First', 'Second', 'Third'])
    expect(payload.matches).toHaveLength(3)
    expect(mocks.matchExternalTrack).toHaveBeenCalledTimes(3)
    for (const call of mocks.matchExternalTrack.mock.calls) {
      expect(call[1]).toEqual({ preferredSources: ['tencent', 'netease'] })
    }
    expect(mocks.matchExternalTrack.mock.calls.map((call) => call[0].title)).toEqual(['First', 'Second', 'Third'])
  })

  it('accepts exactly 10 tracks in one batch', async () => {
    mocks.matchExternalTrack.mockImplementation(async (track: { title: string }) => matchResultFor(track.title))
    const tracks = Array.from({ length: 10 }, (_, index) => ({ title: `Batch ${index + 1}` }))

    const response = await post(MATCH_PATH, { tracks })

    expect(response.status).toBe(200)
    const payload = (await response.json()) as { matches: ExternalTrackMatchResult[] }
    expect(payload.matches.map((match) => match.track?.title)).toEqual(tracks.map((track) => track.title))
  })

  it('returns 500 when a batch match throws', async () => {
    mocks.matchExternalTrack.mockRejectedValue(new Error('boom'))

    const response = await post(MATCH_PATH, { tracks: [{ title: 'First' }, { title: 'Second' }] })

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: '歌曲匹配失败，请稍后重试' })
  })
})

describe('POST /api/music/external-playlist/match — validation', () => {
  it.each([
    ['empty preferredSources', { track: { title: 'A' }, preferredSources: [] }, '至少保留一个搜索音源'],
    ['unknown preferred source', { track: { title: 'A' }, preferredSources: ['spotify'] }, '不支持的音源'],
    [
      'unknown source in batch',
      { tracks: [{ title: 'A' }], preferredSources: ['netease', 'apple-music'] },
      '不支持的音源',
    ],
    [
      'too many preferred sources',
      {
        tracks: [{ title: 'A' }],
        preferredSources: ['netease', 'tencent', 'kugou', 'youtube', 'netease', 'tencent', 'kugou'],
      },
      '搜索音源数量超出上限',
    ],
    ['empty tracks array', { tracks: [] }, '至少提供一首歌曲'],
    [
      'more than 10 tracks',
      { tracks: Array.from({ length: 11 }, (_, index) => ({ title: `Song ${index}` })) },
      '单次最多匹配 10 首歌曲',
    ],
    ['missing title (single)', { track: { artist: 'Adele' } }, '歌曲标题不能为空'],
    ['blank title (single)', { track: { title: '   ' } }, '歌曲标题不能为空'],
    ['missing title (batch)', { tracks: [{ title: 'A' }, { artist: 'Adele' }] }, '歌曲标题不能为空'],
    ['overlong title', { track: { title: 'x'.repeat(501) } }, '歌曲标题过长'],
    ['negative duration', { track: { title: 'A', duration: -1 } }, '时长不能为负数'],
    ['duration beyond a day', { track: { title: 'A', duration: 86401 } }, '时长超出允许范围'],
    ['wrong artist type', { track: { title: 'A', artist: 42 } }, '歌手格式无效'],
    [
      'both single and batch shapes',
      { track: { title: 'A' }, tracks: [{ title: 'A' }] },
      '请提供单首歌曲 track 或批量歌曲 tracks',
    ],
    ['neither shape', {}, '请提供单首歌曲 track 或批量歌曲 tracks'],
  ])('rejects %s with 400 and a Chinese message', async (_label, body, expectedMessage) => {
    const response = await post(MATCH_PATH, body)

    expect(response.status).toBe(400)
    const payload = (await response.json()) as { error: string }
    expect(payload.error).toBe(expectedMessage)
    expect(mocks.matchExternalTrack).not.toHaveBeenCalled()
  })

  it('rejects a batch with one valid and one invalid track before searching anything', async () => {
    const response = await post(MATCH_PATH, {
      tracks: [{ title: 'Valid', artist: 'A' }, { title: 'Valid Too', artist: 'B' }, { title: '' }],
    })

    expect(response.status).toBe(400)
    expect(mocks.matchExternalTrack).not.toHaveBeenCalled()
  })
})

describe('POST /api/music/external-playlist/match — rate limiting', () => {
  it('rate limits /match at 300 requests per minute and resets on demand', async () => {
    mocks.matchExternalTrack.mockResolvedValue(sampleMatch)
    const headers = { 'x-test-user-id': 'match-limit-user' }
    const body = { track: { title: 'Hello', artist: 'Adele' } }

    for (let index = 0; index < 300; index++) {
      const response = await post(MATCH_PATH, body, headers)
      expect(response.status).toBe(200)
    }
    expect(mocks.matchExternalTrack).toHaveBeenCalledTimes(300)

    const limited = await post(MATCH_PATH, body, headers)
    expect(limited.status).toBe(429)
    await expect(limited.json()).resolves.toEqual({ error: '请求过于频繁，请稍后重试', code: 'RATE_LIMITED' })
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/)
    expect(mocks.matchExternalTrack).toHaveBeenCalledTimes(300)

    // The parse limiter and other identities are unaffected.
    mocks.fetchExternalPlaylist.mockResolvedValue(samplePlaylist)
    const parse = await post(PARSE_PATH, { url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' }, headers)
    expect(parse.status).toBe(200)
    const otherIdentity = await post(MATCH_PATH, body, { 'x-test-user-id': 'match-limit-other' })
    expect(otherIdentity.status).toBe(200)

    resetExternalPlaylistRateLimits()
    const afterReset = await post(MATCH_PATH, body, headers)
    expect(afterReset.status).toBe(200)
    expect(mocks.matchExternalTrack).toHaveBeenCalledTimes(302)
  }, 30_000)
})
