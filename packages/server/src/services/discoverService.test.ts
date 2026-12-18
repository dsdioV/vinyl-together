import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  ncmMock,
  tencentApiRequestMock,
  tencentGetPlaylistTracksMock,
  kugouRequestMock,
  youtubeDiscoverMock,
  youtubeUpNextMock,
  searchMock,
} = vi.hoisted(() => ({
  ncmMock: {
    recommend_songs: vi.fn(),
    personal_fm: vi.fn(),
    personalized_newsong: vi.fn(),
    toplist: vi.fn(),
    personalized: vi.fn(),
    simi_song: vi.fn(),
    register_anonimous: vi.fn(),
  },
  tencentApiRequestMock: vi.fn(),
  tencentGetPlaylistTracksMock: vi.fn(),
  kugouRequestMock: vi.fn(),
  youtubeDiscoverMock: vi.fn(),
  youtubeUpNextMock: vi.fn(),
  searchMock: vi.fn(),
}))

vi.mock('@neteasecloudmusicapienhanced/api', () => ({
  default: ncmMock,
}))

vi.mock('./neteaseApiBootstrap.js', () => ({
  ensureNeteaseApiReady: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./tencentAuthService.js', () => ({
  tencentApiRequest: tencentApiRequestMock,
  getPlaylistTracks: tencentGetPlaylistTracksMock,
}))

vi.mock('./kugouAuthService.js', () => ({
  kugouRequest: kugouRequestMock,
}))

vi.mock('./youtubeService.js', () => ({
  getDiscoverFeed: youtubeDiscoverMock,
  getUpNextTracks: youtubeUpNextMock,
}))

vi.mock('./musicProvider.js', () => ({
  NETEASE_REAL_IP_FALLBACK: '116.25.146.177',
  tencentSongNeedsVip: (song: { pay?: { pay_play?: number }; action?: { icons?: number } }) => {
    if (typeof song.action?.icons === 'number' && (song.action.icons & 2) !== 0) return true
    return song.pay?.pay_play === 1
  },
  musicProvider: {
    search: searchMock,
  },
}))

import { getDiscoverFeed, getSimilarTracks } from './discoverService.js'

describe('discoverService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ncmMock.register_anonimous.mockResolvedValue({ body: { cookie: 'NMTID=anon' } })
  })

  it('requires login for netease daily when cookie is absent', async () => {
    const res = await getDiscoverFeed({ source: 'netease', kind: 'daily', cookie: null, refresh: true })
    expect(res.requiresLogin).toBe(true)
    expect(res.tracks).toEqual([])
    expect(ncmMock.recommend_songs).not.toHaveBeenCalled()
  })

  it('maps netease daily songs with https cover, duration in seconds, and vip flag', async () => {
    ncmMock.recommend_songs.mockResolvedValue({
      body: {
        code: 200,
        data: {
          dailySongs: [
            {
              id: 1001,
              name: '夜曲',
              ar: [{ name: '周杰伦' }],
              al: { name: '十一月的萧邦', picUrl: 'http://p1.music.126.net/abc.jpg', pic_str: '999' },
              dt: 226400,
              fee: 1,
            },
          ],
        },
      },
    })

    const res = await getDiscoverFeed({ source: 'netease', kind: 'daily', cookie: 'MUSIC_U=abc', refresh: true })
    expect(res.requiresLogin).toBeUndefined()
    expect(res.tracks).toHaveLength(1)
    expect(res.tracks[0]).toMatchObject({
      source: 'netease',
      sourceId: '1001',
      title: '夜曲',
      artist: ['周杰伦'],
      album: '十一月的萧邦',
      duration: 226,
      cover: 'https://p1.music.126.net/abc.jpg',
      vip: true,
    })
  })

  it('deduplicates multi-batch netease personal_fm tracks', async () => {
    ncmMock.personal_fm
      .mockResolvedValueOnce({
        body: { code: 200, data: [{ id: 1, name: 'Song 1', artists: [{ name: 'A' }], album: {}, duration: 180000 }] },
      })
      .mockResolvedValueOnce({
        body: {
          code: 200,
          data: [
            { id: 1, name: 'Song 1', artists: [{ name: 'A' }], album: {}, duration: 180000 },
            { id: 2, name: 'Song 2', artists: [{ name: 'B' }], album: {}, duration: 200000 },
          ],
        },
      })
      .mockResolvedValueOnce({
        body: { code: 200, data: [{ id: 3, name: 'Song 3', artists: [{ name: 'C' }], album: {}, duration: 210000 }] },
      })

    const res = await getDiscoverFeed({ source: 'netease', kind: 'fm', cookie: 'MUSIC_U=fm', refresh: true })
    expect(res.tracks.map((t) => t.sourceId)).toEqual(['1', '2', '3'])
    expect(res.refreshable).toBe(true)
  })

  it('loads QQ daily tracks from RecommendFeed daily card (subtype 510)', async () => {
    tencentApiRequestMock.mockResolvedValueOnce({
      v_shelf: [
        {
          v_niche: [
            {
              v_card: [{ id: '888888', title: '每日30首', subtype: 510 }],
            },
          ],
        },
      ],
    })
    tencentGetPlaylistTracksMock.mockResolvedValueOnce({
      songs: [
        {
          mid: '001mid',
          name: '晴天',
          singer: [{ name: '周杰伦' }],
          album: { name: '叶惠美', mid: '002alb' },
          interval: 269,
          file: { media_mid: '001media' },
          action: { icons: 2 },
        },
      ],
      total: 1,
    })

    const res = await getDiscoverFeed({ source: 'tencent', kind: 'daily', cookie: 'uin=1; qm_keyst=ok', refresh: true })
    expect(tencentGetPlaylistTracksMock).toHaveBeenCalledWith('888888', 1, 50, 'uin=1; qm_keyst=ok')
    expect(res.tracks).toHaveLength(1)
    expect(res.tracks[0]).toMatchObject({
      source: 'tencent',
      sourceId: '001mid',
      mediaMid: '001media',
      cover: 'https://y.gtimg.cn/music/photo_new/T002R300x300M000002alb.jpg',
      vip: true,
    })
  })

  it('marks QQ daily as requiresLogin when upstream throws CredentialExpiredError (1000)', async () => {
    tencentApiRequestMock.mockRejectedValueOnce(new Error('[CredentialExpiredError] API get_recommend_feed 会话过期 (1000)'))

    const res = await getDiscoverFeed({ source: 'tencent', kind: 'daily', cookie: 'uin=1; qm_keyst=bad', refresh: true })
    expect(res.requiresLogin).toBe(true)
    expect(res.tracks).toEqual([])
  })

  it('maps QQ charts with toplist: prefix and skips MV chart 201', async () => {
    tencentApiRequestMock.mockResolvedValueOnce({
      group: [
        {
          groupName: '巅峰榜',
          toplist: [
            { topId: 26, title: '热歌榜', frontPicUrl: 'http://y.gtimg.cn/top26.jpg', totalNum: 100 },
            { topId: 201, title: 'MV榜', frontPicUrl: 'http://y.gtimg.cn/mv.jpg', totalNum: 50 },
          ],
        },
      ],
    })

    const res = await getDiscoverFeed({ source: 'tencent', kind: 'charts', cookie: null, refresh: true })
    expect(res.playlists).toHaveLength(1)
    expect(res.playlists[0]).toMatchObject({
      id: 'toplist:26',
      name: '热歌榜',
      cover: 'https://y.gtimg.cn/top26.jpg',
      trackCount: 100,
    })
  })

  it('maps KuGou daily recommend songs with time_length and sizable_cover', async () => {
    kugouRequestMock.mockResolvedValueOnce({
      status: 1,
      data: {
        song_list: [
          {
            hash: 'ABC123HASH',
            songname: '空空如也',
            author_name: '任然',
            album_name: '空空如也',
            time_length: 212,
            sizable_cover: 'http://imge.kugou.com/stdmusic/{size}/cover.jpg',
            privilege: 8,
            pay_type: 3,
          },
        ],
      },
    })

    const res = await getDiscoverFeed({
      source: 'kugou',
      kind: 'daily',
      cookie: 'token=tok; userid=42',
      refresh: true,
    })
    expect(res.tracks).toHaveLength(1)
    expect(res.tracks[0]).toMatchObject({
      source: 'kugou',
      sourceId: 'ABC123HASH',
      title: '空空如也',
      artist: ['任然'],
      duration: 212,
      cover: 'https://imge.kugou.com/stdmusic/400/cover.jpg',
      vip: true,
    })
  })

  it('maps YouTube Music discover feed tracks and playlists', async () => {
    youtubeDiscoverMock.mockResolvedValue({
      tracks: [
        {
          videoId: 'ytVid123456',
          title: 'Starlight',
          artists: ['Muse'],
          album: 'Black Holes',
          duration: 240,
          cover: 'https://lh3.googleusercontent.com/test=w1080-h1080',
          kind: 'music',
        },
      ],
      playlists: [
        {
          id: 'RDCLAK5uy_abc',
          title: 'Indie Hits',
          cover: 'https://lh3.googleusercontent.com/pl=w1080-h1080',
          subtitle: 'YouTube Music',
          kind: 'playlist',
        },
      ],
    })

    const songs = await getDiscoverFeed({ source: 'youtube', kind: 'new', cookie: null, refresh: true })
    expect(songs.tracks).toHaveLength(1)
    expect(songs.tracks[0].sourceId).toBe('ytVid123456')

    const pls = await getDiscoverFeed({ source: 'youtube', kind: 'playlists', cookie: null, refresh: true })
    expect(pls.playlists).toHaveLength(1)
    expect(pls.playlists[0].id).toBe('RDCLAK5uy_abc')
  })

  it('aggregates multi-seed cross-platform similar tracks, interleaves sources, and deduplicates by title+artist', async () => {
    // 种子 1 在网易云，种子 2 在本地（需跨平台桥接）
    ncmMock.simi_song
      .mockResolvedValueOnce({
        body: {
          code: 200,
          songs: [
            { id: 201, name: '南山南', artists: [{ name: '马頔' }], album: { name: '孤岛' }, duration: 300000 },
            { id: 202, name: '理想', artists: [{ name: '赵雷' }], album: { name: '吉姆餐厅' }, duration: 290000 },
          ],
        },
      })
      .mockResolvedValueOnce({ body: { code: 200, songs: [] } })

    searchMock.mockResolvedValue([
      {
        id: 'x',
        title: '成都',
        artist: ['赵雷'],
        album: '无法长大',
        duration: 328,
        cover: '',
        source: 'tencent',
        sourceId: 'seedMid',
        urlId: 'seedMid',
      },
    ])
    tencentApiRequestMock
      .mockResolvedValueOnce({ track_info: { id: 97773 } })
      .mockResolvedValueOnce({
        vecSong: [
          // 种子曲本身应被过滤
          { track: { mid: 'seedMid', name: '成都', singer: [{ name: '赵雷' }], album: { mid: 'a1' }, interval: 328 } },
          // 与网易云结果同名同歌手，跨平台去重应只保留一份
          { track: { mid: 'dup1', name: '南山南', singer: [{ name: '马頔' }], album: { mid: 'a2' }, interval: 300 } },
          // 独有曲目应交错并入
          { track: { mid: 'qq1', name: '董小姐', singer: [{ name: '宋冬野' }], album: { mid: 'a3' }, interval: 310 } },
        ],
      })

    const res = await getSimilarTracks({
      seeds: [
        { source: 'netease', sourceId: '100', title: '成都', artist: '赵雷' },
      ],
      targets: ['netease', 'tencent'],
      refresh: true,
    })

    expect(res.sources).toEqual(['netease', 'tencent'])
    expect(res.crossSourceSeed).toBe(true)
    expect(res.seedTitles).toEqual(['成都'])
    expect(res.totalSeeds).toBe(1)
    // 两平台均产出结果，且跨平台重复的「南山南」只保留一份、种子曲「成都」被排除
    const titles = res.tracks.map((t) => t.title)
    expect(titles).not.toContain('成都')
    expect(titles.filter((t) => t === '南山南')).toHaveLength(1)
    expect(new Set(titles)).toEqual(new Set(['南山南', '董小姐', '理想']))
  })

  it('uses all history seeds (beyond 3), boosts co-occurring tracks, and invokes QQ multi-seed radar', async () => {
    searchMock.mockResolvedValue([])
    // 5 颗不同历史种子（3 网易云 + 2 QQ），验证不会截断成 3 首
    ncmMock.simi_song.mockImplementation(async ({ id }: { id: string }) => ({
      body: {
        code: 200,
        songs: [
          // 「共现神曲」被 3 颗网易云种子同时推到，应该靠协同共现分排到最前面
          { id: 9001, name: '共现神曲', artists: [{ name: '共同歌手' }], album: { name: 'A' }, duration: 240000 },
          { id: Number(id) + 500, name: `独享_${id}`, artists: [{ name: `歌手_${id}` }], album: {}, duration: 200000 },
        ],
      },
    }))

    tencentApiRequestMock.mockImplementation(async ({ method }: { method: string }) => {
      if (method === 'get_song_detail_yqq') return { track_info: { id: 12345 } }
      if (method === 'GetRadarSong') {
        return {
          VecSongs: [
            { Track: { mid: 'radar1', name: '雷达神曲', singer: [{ name: '雷达歌手' }], album: { mid: 'ra1' }, interval: 220 } },
          ],
        }
      }
      if (method === 'GetSimilarSongs') {
        return {
          vecSong: [
            { track: { mid: 'qqs1', name: '共现神曲', singer: [{ name: '共同歌手' }], album: { mid: 'qa1' }, interval: 240 } },
          ],
        }
      }
      return {}
    })

    const res = await getSimilarTracks({
      seeds: [
        { source: 'netease', sourceId: 'n1', title: '历史1', artist: 'A1' },
        { source: 'netease', sourceId: 'n2', title: '历史2', artist: 'A2' },
        { source: 'netease', sourceId: 'n3', title: '历史3', artist: 'A3' },
        { source: 'tencent', sourceId: '10001', title: '历史4', artist: 'A4' },
        { source: 'tencent', sourceId: '10002', title: '历史5', artist: 'A5' },
      ],
      targets: ['netease', 'tencent'],
      refresh: true,
    })

    expect(res.totalSeeds).toBe(5)
    expect(ncmMock.simi_song).toHaveBeenCalledTimes(3)
    expect(tencentApiRequestMock).toHaveBeenCalledWith(expect.objectContaining({ method: 'GetRadarSong' }))
    expect(res.tracks[0]?.title).toBe('共现神曲')
    expect(res.tracks.some((t) => t.title === '雷达神曲')).toBe(true)
  })
})
