import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { parseExternalPlaylistUrl } from '@music-together/shared'
import {
  ExternalPlaylistError,
  fetchExternalPlaylist,
  mapSpotifyApiAlbum,
  mapSpotifyApiPlaylist,
  mapSpotifyApiTrack,
  parseAppleMusicHtml,
  parseSpotifyEmbedHtml,
} from './externalPlaylistService.js'

const FIXTURE_DIR = new URL('./__fixtures__/externalPlaylist/', import.meta.url)

function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURE_DIR), 'utf8')
}

function fixtureJson<T = unknown>(name: string): T {
  return JSON.parse(fixture(name)) as T
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
}

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>

function createFetchMock(handler: FetchHandler) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    return handler(String(input), init ?? {})
  })
  return { mock, fetchImpl: mock as unknown as typeof fetch }
}

async function captureExternalError(promise: Promise<unknown>): Promise<ExternalPlaylistError> {
  let captured: unknown
  try {
    await promise
  } catch (error) {
    captured = error
  }
  expect(captured).toBeInstanceOf(ExternalPlaylistError)
  return captured as ExternalPlaylistError
}

const SPOTIFY_PLAYLIST_URL = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
const SPOTIFY_ENV = { SPOTIFY_CLIENT_ID: 'fixture-client-id', SPOTIFY_CLIENT_SECRET: 'fixture-secret' }
const SPOTIFY_API = 'https://api.spotify.com/v1'
const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const API_PLAYLIST_ID = 'plApiPlaylistFixture01'
const API_ALBUM_ID = '4aawyAB9vmqN3uQ7FjRGTy'

describe('Spotify embed parsing', () => {
  it('parses a playlist from props.pageProps.entity without touching credentials', async () => {
    const { mock, fetchImpl } = createFetchMock(() => htmlResponse(fixture('spotify-embed-playlist.html')))

    const result = await fetchExternalPlaylist(
      'https://open.spotify.com/intl-zh/playlist/37i9dQZF1DXcBWIGoYBM5M?si=tracking',
      { fetchImpl, env: {} },
    )

    expect(mock).toHaveBeenCalledTimes(1)
    const [url, init] = mock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M')
    expect(init.method).toBe('GET')
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(String((init.headers as Record<string, string>)['User-Agent'])).toContain('Mozilla/5.0')

    expect(result).toEqual({
      provider: 'spotify',
      kind: 'playlist',
      id: '37i9dQZF1DXcBWIGoYBM5M',
      name: 'Embed Road Trip',
      cover: 'https://i.scdn.co/image/embed-cover',
      creator: 'Embed Curator',
      description: 'A playlist parsed from the public embed page',
      trackCount: 3,
      truncated: false,
      tracks: [
        { title: 'First Song', artist: ['Artist One', 'Artist Two'], album: '', duration: 225 },
        { title: 'Second Song', artist: ['Band & Friends'], album: 'Second Album', duration: 185 },
        { title: 'Third Song', artist: ['Named Artist', 'Guest'], album: 'Third Album', duration: 241 },
      ],
    })
  })

  it('parses an album from state.data.entity and always uses the entity name as album', async () => {
    const { mock, fetchImpl } = createFetchMock(() => htmlResponse(fixture('spotify-embed-album.html')))

    const result = await fetchExternalPlaylist(`https://open.spotify.com/album/${API_ALBUM_ID}`, {
      fetchImpl,
      env: {},
    })

    expect((mock.mock.calls[0] as [string])[0]).toBe(`https://open.spotify.com/embed/album/${API_ALBUM_ID}`)
    expect(result).toEqual({
      provider: 'spotify',
      kind: 'album',
      id: API_ALBUM_ID,
      name: 'Embed Album',
      cover: 'https://i.scdn.co/image/embed-album-cover',
      creator: 'Album Artist',
      description: 'An album parsed from state.data.entity',
      trackCount: 2,
      truncated: false,
      tracks: [
        { title: 'Album Track A', artist: ['Album Artist'], album: 'Embed Album', duration: 210 },
        { title: 'Album Track B', artist: ['Album Artist'], album: 'Embed Album', duration: 180 },
      ],
    })
  })

  it('rejects an embed page without __NEXT_DATA__ as PARSE_FAILED', async () => {
    const { fetchImpl } = createFetchMock(() => htmlResponse(fixture('spotify-embed-unavailable.html')))

    const error = await captureExternalError(fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {} }))
    expect(error.code).toBe('PARSE_FAILED')
    expect(error.statusCode).toBe(422)
    expect(error.message).toBe('未能读取到歌单曲目，可能为私密内容或当前地区不可用')
  })

  it('rejects malformed __NEXT_DATA__ JSON as PARSE_FAILED', async () => {
    const html = '<script id="__NEXT_DATA__" type="application/json">{not json</script>'
    const { fetchImpl } = createFetchMock(() => htmlResponse(html))
    const error = await captureExternalError(fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {} }))
    expect(error.code).toBe('PARSE_FAILED')
    expect(error.statusCode).toBe(422)
  })

  it('rejects an embed playlist with no tracks as EMPTY_PLAYLIST', async () => {
    const { fetchImpl } = createFetchMock(() => htmlResponse(fixture('spotify-embed-empty.html')))

    const error = await captureExternalError(fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {} }))
    expect(error.code).toBe('EMPTY_PLAYLIST')
    expect(error.statusCode).toBe(422)
    expect(error.message).toBe('未能读取到歌单曲目，可能为私密内容或当前地区不可用')
  })

  it('caps embed playlists at 200 tracks and reports truncation', () => {
    const trackList = Array.from({ length: 205 }, (_, index) => ({
      title: `Bulk Embed ${index + 1}`,
      subtitle: 'Bulk Artist',
      duration: 200,
    }))
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { entity: { name: 'Bulk Embed', trackList } } },
    })}</script>`
    const url = parseExternalPlaylistUrl(SPOTIFY_PLAYLIST_URL)
    expect(url).not.toBeNull()

    const result = parseSpotifyEmbedHtml(html, url!)
    expect(result.tracks).toHaveLength(200)
    expect(result.tracks[0].title).toBe('Bulk Embed 1')
    expect(result.tracks[199].title).toBe('Bulk Embed 200')
    expect(result.trackCount).toBe(205)
    expect(result.truncated).toBe(true)
  })

  it('falls back to the embed when only one Spotify credential is configured', async () => {
    for (const env of [
      { SPOTIFY_CLIENT_ID: 'only-id' },
      { SPOTIFY_CLIENT_ID: 'only-id', SPOTIFY_CLIENT_SECRET: '   ' },
      { SPOTIFY_CLIENT_SECRET: 'only-secret' },
    ]) {
      const { mock, fetchImpl } = createFetchMock(() => htmlResponse(fixture('spotify-embed-playlist.html')))
      const result = await fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env })
      expect(result.name).toBe('Embed Road Trip')
      expect(mock).toHaveBeenCalledTimes(1)
      expect((mock.mock.calls[0] as [string])[0]).toBe('https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M')
    }
  })
})

describe('Spotify Web API (Client Credentials)', () => {
  it('uses the token, follows only whitelisted next URLs, falls back to offsets and truncates at 200', async () => {
    const token = fixtureJson('spotify-api-token.json')
    const meta = fixtureJson('spotify-api-playlist-meta.json')
    const page1 = fixtureJson('spotify-api-playlist-tracks-page1.json')
    const page2 = fixtureJson('spotify-api-playlist-tracks-page2.json')
    const page3 = fixtureJson('spotify-api-playlist-tracks-page3.json')
    const base = `${SPOTIFY_API}/playlists/${API_PLAYLIST_ID}/tracks`

    const { mock, fetchImpl } = createFetchMock((url) => {
      if (url === TOKEN_URL) return jsonResponse(token)
      if (url === `${SPOTIFY_API}/playlists/${API_PLAYLIST_ID}`) return jsonResponse(meta)
      const parsed = new URL(url)
      if (`${parsed.origin}${parsed.pathname}` === base) {
        const offset = parsed.searchParams.get('offset')
        if (offset === '0') return jsonResponse(page1)
        if (offset === '100') return jsonResponse(page2)
        if (offset === '200') return jsonResponse(page3)
      }
      throw new Error(`unexpected upstream fetch: ${url}`)
    })

    const result = await fetchExternalPlaylist(`https://open.spotify.com/playlist/${API_PLAYLIST_ID}?si=abc`, {
      fetchImpl,
      env: SPOTIFY_ENV,
    })

    // Token request: Basic auth + client_credentials form body.
    const calls = mock.mock.calls as Array<[string, RequestInit]>
    expect(calls.map(([url]) => url)).toEqual([
      TOKEN_URL,
      `${SPOTIFY_API}/playlists/${API_PLAYLIST_ID}`,
      `${base}?limit=100&offset=0`,
      `${base}?offset=100&limit=100`,
      `${base}?limit=100&offset=200`,
    ])
    const [tokenUrl, tokenInit] = calls[0]
    expect(tokenUrl).toBe(TOKEN_URL)
    expect(tokenInit.method).toBe('POST')
    expect(tokenInit.redirect).toBe('manual')
    expect(tokenInit.body).toBe('grant_type=client_credentials')
    expect(tokenInit.headers).toMatchObject({
      Authorization: `Basic ${Buffer.from('fixture-client-id:fixture-secret').toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    })

    // Data requests carry the bearer token.
    for (const [, init] of calls.slice(1)) {
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('manual')
      expect(init.headers).toMatchObject({ Authorization: 'Bearer fixture-access-token' })
    }

    // The hostile `next` from page 2 was never requested.
    expect(calls.some(([url]) => url.includes('evil.example'))).toBe(false)
    for (const [url] of calls) {
      expect(['accounts.spotify.com', 'api.spotify.com']).toContain(new URL(url).hostname)
    }

    expect(result.provider).toBe('spotify')
    expect(result.kind).toBe('playlist')
    expect(result.id).toBe(API_PLAYLIST_ID)
    expect(result.name).toBe('API Road Trip')
    expect(result.cover).toBe('https://i.scdn.co/image/api-playlist-cover')
    expect(result.creator).toBe('API Curator')
    expect(result.description).toBe('Made for testing the Web API path')
    expect(result.trackCount).toBe(230)
    expect(result.truncated).toBe(true)
    expect(result.tracks).toHaveLength(200)

    // Track mapping: metadata, multi-artist, ms rounding.
    expect(result.tracks[0]).toEqual({
      title: 'API Track 001',
      artist: ['API Artist'],
      album: 'API Album',
      duration: 180,
    })
    expect(result.tracks[1]).toEqual({
      title: 'API Track 002',
      artist: ['API Artist', 'Guest Star'],
      album: 'API Album',
      duration: 200,
    })

    // Null entries and local files (#4 and #8) are skipped, not counted as tracks.
    const titles = result.tracks.map((track) => track.title)
    expect(titles).not.toContain('Local File')
    expect(titles).not.toContain('API Track 004')
    expect(titles).not.toContain('API Track 008')
    expect(titles).not.toContain('API Track 203')
    expect(result.tracks[2].title).toBe('API Track 003')
    expect(result.tracks[3].title).toBe('API Track 005')
    expect(result.tracks[97].title).toBe('API Track 100')
    expect(result.tracks[98].title).toBe('API Track 101')
    expect(result.tracks[197].title).toBe('API Track 200')
    expect(result.tracks[198].title).toBe('API Track 201')
    expect(result.tracks[199].title).toBe('API Track 202')
    expect(result.tracks[199].duration).toBe(381)
  })

  it('maps an album with album-name and album-artist fallbacks', async () => {
    const token = fixtureJson('spotify-api-token.json')
    const meta = fixtureJson('spotify-api-album-meta.json')
    const tracks = fixtureJson('spotify-api-album-tracks.json')
    const { mock, fetchImpl } = createFetchMock((url) => {
      if (url === TOKEN_URL) return jsonResponse(token)
      if (url === `${SPOTIFY_API}/albums/${API_ALBUM_ID}`) return jsonResponse(meta)
      if (url === `${SPOTIFY_API}/albums/${API_ALBUM_ID}/tracks?limit=50&offset=0`) return jsonResponse(tracks)
      throw new Error(`unexpected upstream fetch: ${url}`)
    })

    const result = await fetchExternalPlaylist(`https://open.spotify.com/album/${API_ALBUM_ID}?si=xyz`, {
      fetchImpl,
      env: SPOTIFY_ENV,
    })

    expect((mock.mock.calls as Array<[string]>).map(([url]) => url)).toEqual([
      TOKEN_URL,
      `${SPOTIFY_API}/albums/${API_ALBUM_ID}`,
      `${SPOTIFY_API}/albums/${API_ALBUM_ID}/tracks?limit=50&offset=0`,
    ])
    expect(result).toEqual({
      provider: 'spotify',
      kind: 'album',
      id: API_ALBUM_ID,
      name: 'API Album',
      cover: 'https://i.scdn.co/image/api-album-cover',
      creator: 'Main Artist, Feature Guest',
      description: '',
      trackCount: 3,
      truncated: false,
      tracks: [
        { title: 'Album Song One', artist: ['Main Artist'], album: 'API Album', duration: 215 },
        { title: 'Album Song Two', artist: ['Main Artist', 'Feature Guest'], album: 'API Album', duration: 241 },
        { title: 'Album Song Three', artist: ['Main Artist', 'Feature Guest'], album: 'API Album', duration: 200 },
      ],
    })
  })

  it('reports token failures clearly and never falls back to the embed page', async () => {
    for (const [status, expectedMessage] of [
      [500, '外部歌单服务暂时不可用，请稍后重试'],
      [400, 'Spotify API 凭证无效，请检查 SPOTIFY_CLIENT_ID 与 SPOTIFY_CLIENT_SECRET'],
      [401, 'Spotify API 凭证无效，请检查 SPOTIFY_CLIENT_ID 与 SPOTIFY_CLIENT_SECRET'],
    ] as const) {
      const { mock, fetchImpl } = createFetchMock(() => jsonResponse({ error: 'nope' }, status))
      const error = await captureExternalError(
        fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: SPOTIFY_ENV }),
      )
      expect(error.code).toBe('UPSTREAM_UNAVAILABLE')
      expect(error.statusCode).toBe(502)
      expect(error.message).toBe(expectedMessage)
      expect(mock).toHaveBeenCalledTimes(1)
      expect((mock.mock.calls[0] as [string])[0]).toBe(TOKEN_URL)
    }
  })

  it('reports a missing access token as UPSTREAM_UNAVAILABLE without calling embed', async () => {
    const { mock, fetchImpl } = createFetchMock(() => jsonResponse({ token_type: 'Bearer' }))
    const error = await captureExternalError(
      fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: SPOTIFY_ENV }),
    )
    expect(error.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(error.statusCode).toBe(502)
    expect(error.message).toBe('Spotify API 未返回有效的访问令牌')
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('maps an API metadata 404 to NOT_FOUND_OR_PRIVATE without calling embed', async () => {
    const token = fixtureJson('spotify-api-token.json')
    const { mock, fetchImpl } = createFetchMock((url) => {
      if (url === TOKEN_URL) return jsonResponse(token)
      return jsonResponse({ error: { status: 404, message: 'Not found' } }, 404)
    })
    const error = await captureExternalError(
      fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: SPOTIFY_ENV }),
    )
    expect(error.code).toBe('NOT_FOUND_OR_PRIVATE')
    expect(error.statusCode).toBe(404)
    expect(error.message).toBe('歌单或专辑不存在、为私密内容或当前地区不可用')
    expect((mock.mock.calls as Array<[string]>).map(([url]) => url)).toEqual([
      TOKEN_URL,
      `${SPOTIFY_API}/playlists/37i9dQZF1DXcBWIGoYBM5M`,
    ])
  })

  it('maps rate limiting during pagination', async () => {
    const token = fixtureJson('spotify-api-token.json')
    const meta = fixtureJson('spotify-api-playlist-meta.json')
    const { fetchImpl } = createFetchMock((url) => {
      if (url === TOKEN_URL) return jsonResponse(token)
      if (url === `${SPOTIFY_API}/playlists/${API_PLAYLIST_ID}`) return jsonResponse(meta)
      return jsonResponse({ error: { status: 429 } }, 429)
    })
    const error = await captureExternalError(
      fetchExternalPlaylist(`https://open.spotify.com/playlist/${API_PLAYLIST_ID}`, { fetchImpl, env: SPOTIFY_ENV }),
    )
    expect(error.code).toBe('UPSTREAM_RATE_LIMITED')
    expect(error.statusCode).toBe(429)
  })

  it('maps a 403 API response to REGION_UNAVAILABLE', async () => {
    const token = fixtureJson('spotify-api-token.json')
    const { fetchImpl } = createFetchMock((url) => {
      if (url === TOKEN_URL) return jsonResponse(token)
      return jsonResponse({ error: { status: 403 } }, 403)
    })
    const error = await captureExternalError(
      fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: SPOTIFY_ENV }),
    )
    expect(error.code).toBe('REGION_UNAVAILABLE')
    expect(error.statusCode).toBe(403)
  })
})

describe('Spotify API pure mappers', () => {
  const playlistUrl = parseExternalPlaylistUrl(SPOTIFY_PLAYLIST_URL)!
  const albumUrl = parseExternalPlaylistUrl(`https://open.spotify.com/album/${API_ALBUM_ID}`)!

  it('mapSpotifyApiTrack skips null wrappers, local files and empty names', () => {
    expect(mapSpotifyApiTrack(null)).toBeNull()
    expect(mapSpotifyApiTrack({ added_at: 'x', track: null })).toBeNull()
    expect(mapSpotifyApiTrack({ track: { is_local: true, name: 'Local File' } })).toBeNull()
    expect(mapSpotifyApiTrack({ is_local: true, name: 'Local File' })).toBeNull()
    expect(mapSpotifyApiTrack({ name: '   ' })).toBeNull()
    expect(
      mapSpotifyApiTrack({
        track: {
          name: 'Rounded Song',
          artists: [{ name: 'A' }, { name: 'B' }],
          album: { name: 'Some Album' },
          duration_ms: 225500,
        },
      }),
    ).toEqual({ title: 'Rounded Song', artist: ['A', 'B'], album: 'Some Album', duration: 226 })
  })

  it('mapSpotifyApiPlaylist rejects metadata without a name', () => {
    expect(() => mapSpotifyApiPlaylist({ images: [] }, [], playlistUrl)).toThrowError(ExternalPlaylistError)
    try {
      mapSpotifyApiPlaylist({ images: [] }, [], playlistUrl)
    } catch (error) {
      expect((error as ExternalPlaylistError).code).toBe('PARSE_FAILED')
      expect((error as ExternalPlaylistError).statusCode).toBe(422)
    }
  })

  it('mapSpotifyApiPlaylist uses upstream total, truncates raw overflow and throws EMPTY_PLAYLIST', () => {
    const meta = { name: 'Tiny', owner: { display_name: 'Owner' }, images: [], description: null }
    const rawTracks = Array.from({ length: 205 }, (_, index) => ({
      track: { name: `Song ${index + 1}`, artists: [{ name: 'A' }], album: { name: 'B' }, duration_ms: 1000 },
    }))
    const result = mapSpotifyApiPlaylist(meta, rawTracks, playlistUrl)
    expect(result.tracks).toHaveLength(200)
    expect(result.trackCount).toBe(205)
    expect(result.truncated).toBe(true)
    expect(result.creator).toBe('Owner')
    expect(result.description).toBe('')

    const withTotal = mapSpotifyApiPlaylist(meta, rawTracks.slice(0, 2), playlistUrl, { total: 250 })
    expect(withTotal.trackCount).toBe(250)
    expect(withTotal.truncated).toBe(true)
    expect(withTotal.tracks).toHaveLength(2)

    expect(() => mapSpotifyApiPlaylist(meta, [{ track: null }], playlistUrl)).toThrowError(
      expect.objectContaining({ code: 'EMPTY_PLAYLIST', statusCode: 422 }),
    )
  })

  it('mapSpotifyApiAlbum falls back to album metadata for name and artists', () => {
    const album = { name: 'Only Album', artists: [{ name: 'Album Artist' }], images: [{ url: 'https://img/x' }] }
    const result = mapSpotifyApiAlbum(album, [{ name: 'Track', duration_ms: 199999 }], albumUrl, { total: 1 })
    expect(result).toMatchObject({
      provider: 'spotify',
      kind: 'album',
      id: API_ALBUM_ID,
      name: 'Only Album',
      cover: 'https://img/x',
      creator: 'Album Artist',
      description: '',
      trackCount: 1,
      truncated: false,
      tracks: [{ title: 'Track', artist: ['Album Artist'], album: 'Only Album', duration: 200 }],
    })
  })
})

describe('Apple Music page parsing', () => {
  it('parses a playlist from serialized-server-data sections[].items with data wrappers', async () => {
    const { mock, fetchImpl } = createFetchMock(() => htmlResponse(fixture('apple-playlist.html')))

    const result = await fetchExternalPlaylist(
      'https://music.apple.com/us/playlist/apple-road-playlist/pl.u-applePlaylist01?l=en-GB&ls=1',
      { fetchImpl, env: {} },
    )

    expect(mock).toHaveBeenCalledTimes(1)
    const [url, init] = mock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://music.apple.com/us/playlist/apple-road-playlist/pl.u-applePlaylist01')
    expect(init.redirect).toBe('manual')
    expect(init.signal).toBeInstanceOf(AbortSignal)

    expect(result).toEqual({
      provider: 'apple-music',
      kind: 'playlist',
      id: 'pl.u-applePlaylist01',
      name: 'Apple Road Playlist',
      cover: 'https://is1-ssl.mzstatic.com/image/thumb/playlistcover/1000x1000bb.jpg',
      creator: 'Apple Curator',
      description: 'Chill songs for the road',
      trackCount: 4,
      truncated: false,
      tracks: [
        { title: '苹果第一首', artist: ['歌手甲', '歌手乙'], album: 'Apple Album', duration: 225 },
        { title: 'Second Apple Track', artist: ['Artist A', 'Artist B'], album: 'Apple Album', duration: 198 },
        { title: 'Third Apple Track', artist: ['Solo Artist'], album: 'Apple Album', duration: 241 },
        { title: 'Fourth Apple Track', artist: ['Solo Artist'], album: 'Apple Album', duration: 225 },
      ],
    })
  })

  it('parses an album from MusicKit resources attributes', async () => {
    const { mock, fetchImpl } = createFetchMock(() => htmlResponse(fixture('apple-album.html')))

    const result = await fetchExternalPlaylist('https://music.apple.com/us/album/apple-test-album/1441164420', {
      fetchImpl,
      env: {},
    })

    expect((mock.mock.calls[0] as [string])[0]).toBe('https://music.apple.com/us/album/apple-test-album/1441164420')
    expect(result).toEqual({
      provider: 'apple-music',
      kind: 'album',
      id: '1441164420',
      name: 'Apple Test Album',
      cover: 'https://is1-ssl.mzstatic.com/image/thumb/albumcover/1000x1000bb.jpg',
      creator: 'Album Artist',
      description: 'An editorial album note.',
      trackCount: 3,
      truncated: false,
      tracks: [
        { title: 'Resource Song One', artist: ['Album Artist'], album: 'Apple Test Album', duration: 214 },
        {
          title: 'Resource Song Two',
          artist: ['Album Artist', 'Guest Singer'],
          album: 'Apple Test Album',
          duration: 261,
        },
        { title: 'Resource Song Three', artist: ['Album Artist'], album: 'Apple Test Album', duration: 150 },
      ],
    })
  })

  it('falls back to JSON-LD MusicPlaylist when serialized data is opaque', () => {
    const url = parseExternalPlaylistUrl('https://music.apple.com/us/playlist/jsonld-chill-mix/pl.u-jsonldFixture01')
    expect(url).not.toBeNull()

    const result = parseAppleMusicHtml(fixture('apple-jsonld-playlist.html'), url!)
    expect(result).toEqual({
      provider: 'apple-music',
      kind: 'playlist',
      id: 'pl.u-jsonldFixture01',
      name: 'JSON-LD Chill Mix',
      cover: 'https://example.mzstatic.com/ld-cover/1000x1000bb.jpg',
      creator: 'LD Curator',
      description: 'Fallback playlist description',
      trackCount: 4,
      truncated: false,
      tracks: [
        { title: 'LD Song One', artist: ['LD Artist'], album: 'LD Album', duration: 225 },
        { title: 'LD Song Two', artist: ['LD Artist'], album: 'LD Album', duration: 240 },
        { title: 'LD Song Three', artist: ['LD Artist'], album: 'LD Album', duration: 0 },
        { title: 'LD Song Four', artist: ['LD Artist', 'Featured Voice'], album: 'LD Album', duration: 200 },
      ],
    })
  })

  it('falls back to JSON-LD MusicAlbum and applies the album name fallback', () => {
    const url = parseExternalPlaylistUrl('https://music.apple.com/us/album/jsonld-album/987654321')
    expect(url).not.toBeNull()

    const result = parseAppleMusicHtml(fixture('apple-jsonld-album.html'), url!)
    expect(result).toEqual({
      provider: 'apple-music',
      kind: 'album',
      id: '987654321',
      name: 'JSON-LD Album',
      cover: 'https://example.mzstatic.com/ld-album-cover/1000x1000bb.jpg',
      creator: 'JSON-LD Band',
      description: 'Album fallback description',
      trackCount: 2,
      truncated: false,
      tracks: [
        { title: 'LD Album Track 1', artist: ['JSON-LD Band'], album: 'JSON-LD Album', duration: 180 },
        { title: 'LD Album Track 2', artist: ['JSON-LD Band'], album: 'JSON-LD Album', duration: 270 },
      ],
    })
  })

  it('reports unavailable Apple HTML as PARSE_FAILED', async () => {
    const { fetchImpl } = createFetchMock(() => htmlResponse(fixture('apple-unavailable.html')))
    const error = await captureExternalError(
      fetchExternalPlaylist('https://music.apple.com/us/album/missing/000000', { fetchImpl, env: {} }),
    )
    expect(error.code).toBe('PARSE_FAILED')
    expect(error.statusCode).toBe(422)
    expect(error.message).toBe('未能读取到歌单曲目，可能为私密内容或当前地区不可用')
  })

  it('reports an Apple album without tracks as EMPTY_PLAYLIST', async () => {
    const { fetchImpl } = createFetchMock(() => htmlResponse(fixture('apple-empty-album.html')))
    const error = await captureExternalError(
      fetchExternalPlaylist('https://music.apple.com/us/album/empty-album/1441164420', { fetchImpl, env: {} }),
    )
    expect(error.code).toBe('EMPTY_PLAYLIST')
    expect(error.statusCode).toBe(422)
    expect(error.message).toBe('未能读取到歌单曲目，可能为私密内容或当前地区不可用')
  })

  it('parses data.trackList with artwork.sources choosing the smallest source of at least 1000px', () => {
    const payload = [
      {
        data: {
          name: 'Sources Playlist',
          description: 'From trackList',
          artwork: {
            sources: [
              { url: 'https://example.mzstatic.com/img/300x300bb.jpg', width: 300 },
              { url: 'https://example.mzstatic.com/img/1500x1500bb.jpg', width: 1500 },
              { url: 'https://example.mzstatic.com/img/2000x2000bb.jpg', width: 2000 },
            ],
          },
          trackList: [
            {
              name: 'Source Track',
              artistName: 'Source Artist',
              albumName: 'Source Album',
              duration: 195,
            },
          ],
        },
      },
    ]
    const html = `<script id="serialized-server-data" type="application/json">${JSON.stringify(payload)}</script>`
    const url = parseExternalPlaylistUrl('https://music.apple.com/us/playlist/sources/pl.u-sources01')!
    const result = parseAppleMusicHtml(html, url)
    expect(result.name).toBe('Sources Playlist')
    expect(result.cover).toBe('https://example.mzstatic.com/img/1500x1500bb.jpg')
    expect(result.creator).toBe('')
    expect(result.description).toBe('From trackList')
    expect(result.trackCount).toBe(1)
    expect(result.truncated).toBe(false)
    expect(result.tracks).toEqual([
      { title: 'Source Track', artist: ['Source Artist'], album: 'Source Album', duration: 195 },
    ])
  })

  it('caps Apple tracks at 200 while keeping the upstream total, and falls back to largest artwork', () => {
    const tracks = Array.from({ length: 205 }, (_, index) => ({
      id: `s${index}`,
      type: 'songs',
      attributes: {
        name: `Apple Bulk ${index + 1}`,
        artistName: 'Bulk Artist',
        albumName: 'Bulk Album',
        durationInMillis: 200000,
      },
    }))
    const payload = [
      {
        data: {
          id: 'pl.u-bulk',
          type: 'playlists',
          attributes: {
            name: 'Apple Bulk Playlist',
            artwork: {
              sources: [
                { url: 'https://example.mzstatic.com/img/300x300bb.jpg', width: 300 },
                { url: 'https://example.mzstatic.com/img/640x640bb.jpg', width: 640 },
              ],
            },
            trackCount: 260,
          },
          tracks,
        },
      },
    ]
    const html = `<script id="serialized-server-data" type="application/json">${JSON.stringify(payload)}</script>`
    const url = parseExternalPlaylistUrl('https://music.apple.com/us/playlist/bulk/pl.u-bulk')!
    const result = parseAppleMusicHtml(html, url)
    expect(result.tracks).toHaveLength(200)
    expect(result.tracks[0].title).toBe('Apple Bulk 1')
    expect(result.tracks[199].title).toBe('Apple Bulk 200')
    expect(result.trackCount).toBe(260)
    expect(result.truncated).toBe(true)
    expect(result.cover).toBe('https://example.mzstatic.com/img/640x640bb.jpg')
  })

  it('reports JSON-LD collection with an empty track list as EMPTY_PLAYLIST', () => {
    const html =
      '<script type="application/ld+json">' +
      JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'MusicAlbum',
        name: 'Empty LD Album',
        numTracks: 0,
      }) +
      '</script>'
    const url = parseExternalPlaylistUrl('https://music.apple.com/us/album/empty-ld/123456789')!
    let captured: unknown
    try {
      parseAppleMusicHtml(html, url)
    } catch (error) {
      captured = error
    }
    expect(captured).toBeInstanceOf(ExternalPlaylistError)
    expect((captured as ExternalPlaylistError).code).toBe('EMPTY_PLAYLIST')
  })
})

describe('Upstream errors, redirects and timeouts', () => {
  it.each([
    [404, 'NOT_FOUND_OR_PRIVATE', 404, '歌单或专辑不存在、为私密内容或当前地区不可用'],
    [403, 'REGION_UNAVAILABLE', 403, '歌单或专辑不存在、为私密内容或当前地区不可用'],
    [451, 'REGION_UNAVAILABLE', 451, '歌单或专辑不存在、为私密内容或当前地区不可用'],
    [500, 'UPSTREAM_UNAVAILABLE', 502, '外部歌单服务暂时不可用，请稍后重试'],
    [503, 'UPSTREAM_UNAVAILABLE', 502, '外部歌单服务暂时不可用，请稍后重试'],
    [429, 'UPSTREAM_RATE_LIMITED', 429, '外部歌单服务请求过于频繁，请稍后重试'],
  ])('maps upstream HTTP %i to %s', async (status, code, statusCode, message) => {
    const { fetchImpl } = createFetchMock(() => new Response('upstream error', { status }))
    const error = await captureExternalError(fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {} }))
    expect(error.code).toBe(code)
    expect(error.statusCode).toBe(statusCode)
    expect(error.message).toBe(message)
  })

  it('maps Apple upstream 404 to NOT_FOUND_OR_PRIVATE', async () => {
    const { fetchImpl } = createFetchMock(() => new Response('missing', { status: 404 }))
    const error = await captureExternalError(
      fetchExternalPlaylist('https://music.apple.com/us/album/missing/000000', { fetchImpl, env: {} }),
    )
    expect(error.code).toBe('NOT_FOUND_OR_PRIVATE')
    expect(error.statusCode).toBe(404)
  })

  it.each([301, 302, 303, 307, 308])('rejects upstream redirect %i without following it', async (status) => {
    const { mock, fetchImpl } = createFetchMock(
      () => new Response(null, { status, headers: { Location: 'https://evil.example/steal' } }),
    )
    const error = await captureExternalError(fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {} }))
    expect(error.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(error.statusCode).toBe(502)
    expect(mock).toHaveBeenCalledTimes(1)
    expect((mock.mock.calls[0] as [string, RequestInit])[1].redirect).toBe('manual')
    expect((mock.mock.calls as Array<[string]>).some(([url]) => url.includes('evil.example'))).toBe(false)
  })

  it('follows a single same-item Apple Music canonical slug redirect and rejects cross-host redirects', async () => {
    const appleOrigin = ['https:', '', 'music.apple.com'].join('/')
    const slugless = `${appleOrigin}/us/album/1441164420`
    const canonical = `${appleOrigin}/us/album/apple-test-album/1441164420`
    const { mock, fetchImpl } = createFetchMock((url) => {
      if (url === slugless) {
        return new Response(null, { status: 301, headers: { Location: '/us/album/apple-test-album/1441164420' } })
      }
      if (url === canonical) {
        return htmlResponse(fixture('apple-album.html'))
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const result = await fetchExternalPlaylist(slugless, { fetchImpl, env: {} })
    expect(mock).toHaveBeenCalledTimes(2)
    expect((mock.mock.calls[0] as [string])[0]).toBe(slugless)
    expect((mock.mock.calls[1] as [string])[0]).toBe(canonical)
    expect(result.name).toBe('Apple Test Album')

    const evilRedirect = createFetchMock(
      () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/us/album/1441164420' } }),
    )
    const err = await captureExternalError(fetchExternalPlaylist(slugless, { fetchImpl: evilRedirect.fetchImpl, env: {} }))
    expect(err.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(evilRedirect.mock).toHaveBeenCalledTimes(1)
  })

  it('maps TimeoutError and AbortError to UPSTREAM_TIMEOUT (504)', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      const { fetchImpl } = createFetchMock(() => {
        throw new DOMException('The operation was aborted.', name)
      })
      const error = await captureExternalError(fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {} }))
      expect(error.code).toBe('UPSTREAM_TIMEOUT')
      expect(error.statusCode).toBe(504)
      expect(error.message).toBe('外部歌单解析超时，请检查网络或稍后重试')
    }
  })

  it('maps wrapped abort causes and arbitrary network failures', async () => {
    const timeoutCause = new TypeError('fetch failed', { cause: new DOMException('timeout', 'TimeoutError') })
    const first = createFetchMock(() => {
      throw timeoutCause
    })
    const timeoutError = await captureExternalError(
      fetchExternalPlaylist('https://music.apple.com/us/album/foo/1234567890', { fetchImpl: first.fetchImpl, env: {} }),
    )
    expect(timeoutError.code).toBe('UPSTREAM_TIMEOUT')
    expect(timeoutError.statusCode).toBe(504)

    const second = createFetchMock(() => {
      throw new TypeError('fetch failed')
    })
    const networkError = await captureExternalError(
      fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl: second.fetchImpl, env: {} }),
    )
    expect(networkError.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(networkError.statusCode).toBe(502)
  })

  it('maps a timeout while reading the response body to UPSTREAM_TIMEOUT', async () => {
    const stalled = {
      ok: true,
      status: 200,
      text: () => Promise.reject(new DOMException('The operation was aborted.', 'AbortError')),
    } as unknown as Response
    const { fetchImpl } = createFetchMock(() => stalled)
    const error = await captureExternalError(fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {} }))
    expect(error.code).toBe('UPSTREAM_TIMEOUT')
    expect(error.statusCode).toBe(504)
  })

  it('passes the configured timeout to AbortSignal.timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    const { fetchImpl } = createFetchMock(() => htmlResponse(fixture('spotify-embed-playlist.html')))
    await fetchExternalPlaylist(SPOTIFY_PLAYLIST_URL, { fetchImpl, env: {}, timeoutMs: 1234 })
    expect(timeoutSpy).toHaveBeenCalledWith(1234)
    timeoutSpy.mockRestore()
  })

  it.each([
    '',
    '   ',
    'not a url',
    'http://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    `https://open.spotify.com:8443/playlist/37i9dQZF1DXcBWIGoYBM5M`,
    `https://user:pass@open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M`,
    'https://open.spotify.com.evil.example/playlist/37i9dQZF1DXcBWIGoYBM5M',
    'https://evil.example/playlist/37i9dQZF1DXcBWIGoYBM5M',
    'https://api.spotify.com/v1/playlists/37i9dQZF1DXcBWIGoYBM5M',
    'https://music.apple.com/us/song/some-song/1234567890',
    'https://music.apple.com.evil.example/us/album/foo/1234567890',
    'file:///etc/passwd',
    'javascript:alert(1)',
  ])('rejects invalid URL %j with INVALID_URL before any fetch', async (input) => {
    const { mock, fetchImpl } = createFetchMock(() => {
      throw new Error('fetch must not be called for invalid URLs')
    })
    const error = await captureExternalError(fetchExternalPlaylist(input, { fetchImpl, env: SPOTIFY_ENV }))
    expect(error.code).toBe('INVALID_URL')
    expect(error.statusCode).toBe(400)
    expect(error.message).toBe('无效或不支持的歌单链接')
    expect(mock).not.toHaveBeenCalled()
  })

  it('never requests a non-whitelisted host even when an API next URL points elsewhere', async () => {
    const token = fixtureJson('spotify-api-token.json')
    const meta = fixtureJson('spotify-api-playlist-meta.json')
    const hostileNext = 'https://evil.example/v1/playlists/x/tracks'
    const page1 = fixtureJson<{ items: unknown[]; total: number }>('spotify-api-playlist-tracks-page1.json')
    const { mock, fetchImpl } = createFetchMock((url) => {
      if (url === TOKEN_URL) return jsonResponse(token)
      if (url === `${SPOTIFY_API}/playlists/${API_PLAYLIST_ID}`) return jsonResponse(meta)
      const offset = new URL(url).searchParams.get('offset')
      if (offset === '0') return jsonResponse({ ...page1, next: hostileNext })
      return jsonResponse({ items: [], total: 230, limit: 100, offset: 100, next: null })
    })
    const result = await fetchExternalPlaylist(`https://open.spotify.com/playlist/${API_PLAYLIST_ID}`, {
      fetchImpl,
      env: SPOTIFY_ENV,
    })
    // Widgets: the hostile next is ignored, local offset pagination gets nothing more.
    expect(result.tracks).toHaveLength(98)
    expect(result.trackCount).toBe(230)
    expect(result.truncated).toBe(true)
    const urls = (mock.mock.calls as Array<[string]>).map(([url]) => url)
    expect(urls.some((url) => url.includes('evil.example'))).toBe(false)
    expect(urls[3]).toBe(`${SPOTIFY_API}/playlists/${API_PLAYLIST_ID}/tracks?limit=100&offset=100`)
  })
})
