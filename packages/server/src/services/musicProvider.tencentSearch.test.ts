import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@neteasecloudmusicapienhanced/api', () => ({ default: {} }))

vi.mock('./neteaseApiBootstrap.js', () => ({
  ensureNeteaseApiReady: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./kugouShortCodeService.js', async () => {
  const actual = await vi.importActual<typeof import('./kugouShortCodeService.js')>('./kugouShortCodeService.js')
  return { ...actual, resolveKugouShortCode: vi.fn() }
})

vi.mock('./kugouAuthService.js', async () => {
  const actual = await vi.importActual<typeof import('./kugouAuthService.js')>('./kugouAuthService.js')
  return { ...actual, getPlayUrl: vi.fn(), getCover: vi.fn() }
})

vi.mock('./tencentAuthService.js', async () => {
  const actual = await vi.importActual<typeof import('./tencentAuthService.js')>('./tencentAuthService.js')
  return actual
})

import { MusicProvider, SearchUpstreamError } from './musicProvider.js'

function okResponse(data: unknown) {
  return { ok: true, json: async () => data }
}

function tencentDesktopBlocked(code = 500001) {
  return okResponse({
    code: 0,
    'music.search.SearchCgiService.DoSearchForQQMusicDesktop': { code },
  })
}

function tencentSignedBlocked(code = 500001) {
  return okResponse({ code: 0, req: { code } })
}

function tencentLegacyBlocked(code = -1) {
  return okResponse({ code })
}

function tencentSong(mid: string, name = 'Still Alive') {
  return {
    id: 1,
    mid,
    name,
    title: name,
    interval: 274,
    singer: [{ id: 1, mid: 'singer-1', name: 'Lisa Miskovsky' }],
    album: { id: 1, mid: 'album-1', name: 'Mirror Edge', title: 'Mirror Edge', pmid: 'album-pmid' },
    file: { media_mid: `${mid}-media` },
    pay: { pay_play: 0, pay_month: 0, pay_down: 0, price_track: 0 },
    action: { icons: 135752, msgpay: 0 },
  }
}

describe('MusicProvider Tencent search relay fallback & upstream error distinction', () => {
  let provider: MusicProvider
  const fetchMock = vi.fn()

  beforeEach(() => {
    provider = new MusicProvider()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('falls back to QQ browser relay when all 3 direct song search endpoints fail', async () => {
    fetchMock
      .mockResolvedValueOnce(tencentDesktopBlocked(500001))
      .mockResolvedValueOnce(tencentSignedBlocked(500001))
      .mockResolvedValueOnce(tencentLegacyBlocked(-1))

    const relayMock = vi.fn().mockResolvedValue({
      code: 0,
      req_0: {
        code: 0,
        data: { body: { song: { list: [tencentSong('relay-mid-1')] } } },
      },
    })
    provider.setQqRelayRequester(relayMock)

    const tracks = await provider.search('tencent', 'still alive', 20, 1, { throwOnUpstreamFailure: true })

    expect(relayMock).toHaveBeenCalledTimes(1)
    const relayUrl = String(relayMock.mock.calls[0]?.[0] ?? '')
    expect(relayUrl).toMatch(/^https:\/\/u\.y\.qq\.com\/cgi-bin\/musicu\.fcg\?format=json&callback=__vinylQqRelay_/)
    expect(decodeURIComponent(relayUrl)).toContain('DoSearchForQQMusicDesktop')
    expect(tracks).toHaveLength(1)
    expect(tracks[0]?.sourceId).toBe('relay-mid-1')
    expect(tracks[0]?.title).toBe('Still Alive')
  })

  it('throws SearchUpstreamError when all direct paths and relay fail with throwOnUpstreamFailure=true', async () => {
    fetchMock
      .mockResolvedValueOnce(tencentDesktopBlocked(2001))
      .mockResolvedValueOnce(tencentSignedBlocked(500001))
      .mockResolvedValueOnce(tencentLegacyBlocked(-1))

    const relayMock = vi.fn().mockResolvedValue(null)
    provider.setQqRelayRequester(relayMock)

    await expect(
      provider.search('tencent', 'still alive', 20, 1, { throwOnUpstreamFailure: true }),
    ).rejects.toThrow(SearchUpstreamError)
    expect(relayMock).toHaveBeenCalledTimes(1)
  })

  it('still tries relay and throws SearchUpstreamError when desktop is blocked (2001) and fallbacks soft-return empty lists', async () => {
    fetchMock
      .mockResolvedValueOnce(tencentDesktopBlocked(2001))
      .mockResolvedValueOnce(okResponse({ code: 0, req: { code: 0, data: { body: { song: { list: [] } } } } }))
      .mockResolvedValueOnce(okResponse({ code: 0, data: { song: { list: [] } } }))

    const relayMock = vi.fn().mockResolvedValueOnce({
      code: 0,
      req_0: {
        code: 0,
        data: { body: { song: { list: [tencentSong('relay-soft-1')] } } },
      },
    })
    provider.setQqRelayRequester(relayMock)

    const tracks = await provider.search('tencent', 'still alive', 20, 1, { throwOnUpstreamFailure: true })
    expect(relayMock).toHaveBeenCalledTimes(1)
    expect(tracks[0]?.sourceId).toBe('relay-soft-1')
  })

  it('keeps returning [] for internal callers when throwOnUpstreamFailure is not set', async () => {
    fetchMock
      .mockResolvedValueOnce(tencentDesktopBlocked(2001))
      .mockResolvedValueOnce(tencentSignedBlocked(500001))
      .mockResolvedValueOnce(tencentLegacyBlocked(-1))

    const tracks = await provider.search('tencent', 'still alive', 20, 1)
    expect(tracks).toEqual([])
  })

  it('returns [] without invoking relay or throwing when a direct endpoint cleanly reports 0 results', async () => {
    fetchMock
      .mockResolvedValueOnce(
        okResponse({
          code: 0,
          'music.search.SearchCgiService.DoSearchForQQMusicDesktop': {
            code: 0,
            data: { body: { song: { list: [] } } },
          },
        }),
      )
      .mockResolvedValueOnce(tencentSignedBlocked(500001))
      .mockResolvedValueOnce(tencentLegacyBlocked(-1))

    const relayMock = vi.fn()
    provider.setQqRelayRequester(relayMock)

    const tracks = await provider.search('tencent', 'nonexistent-xyz', 20, 1, { throwOnUpstreamFailure: true })
    expect(tracks).toEqual([])
    expect(relayMock).not.toHaveBeenCalled()
  })

  it('falls back to QQ browser relay for album and playlist searches and throws SearchUpstreamError when exhausted', async () => {
    fetchMock
      .mockResolvedValueOnce(tencentDesktopBlocked(500001))
      .mockResolvedValueOnce(okResponse({ code: 0, 'music.adaptor.SearchAdaptor': { code: 500001 } }))

    const relayMock = vi.fn().mockResolvedValueOnce({
      code: 0,
      req_0: {
        code: 0,
        data: {
          body: {
            album: {
              list: [
                {
                  albumMID: 'alb-1',
                  albumName: 'Still Alive OST',
                  albumPic: 'https://img.example.com/alb.jpg',
                  song_count: 10,
                  singerName: 'Lisa Miskovsky',
                },
              ],
            },
          },
        },
      },
    })
    provider.setQqRelayRequester(relayMock)

    const albums = await provider.searchAlbum('tencent', 'still alive', 20, 1, { throwOnUpstreamFailure: true })
    expect(albums).toHaveLength(1)
    expect(albums[0]).toMatchObject({ id: 'alb-1', name: 'Still Alive OST', source: 'tencent' })

    // Playlist search: both direct paths fail and relay returns null -> throws SearchUpstreamError
    fetchMock
      .mockResolvedValueOnce(tencentDesktopBlocked(500001))
      .mockResolvedValueOnce(okResponse({ code: 0, 'music.adaptor.SearchAdaptor': { code: 500001 } }))
    relayMock.mockResolvedValueOnce(null)

    await expect(
      provider.searchPlaylist('tencent', 'still alive', 20, 1, { throwOnUpstreamFailure: true }),
    ).rejects.toThrow(SearchUpstreamError)
  })
})
