import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * youtubeService 的单测。
 *
 * 该模块的真实行为依赖 yt-dlp 子进程与外网，不适合在单测里跑；
 * 因此这里用 vi.mock 拦截 child_process 与 youtubei.js，只验证：
 * 1. 搜索结果的字段映射（尤其 album/video 的 artist 兜底）
 * 2. yt-dlp 输出解析的健壮性（混杂警告行、空行）
 * 3. 播放解析失败的分类（login_required / vip_or_copyright / timeout / upstream_failed）
 * 4. 代理 URL 的关键不变量：直链必须原样返回给服务端自己用
 */

const execFileMock = vi.fn()

vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}))

const musicSearchMock = vi.fn()
const getAlbumMock = vi.fn()
const getPlaylistMock = vi.fn()

vi.mock('youtubei.js', () => ({
  Innertube: {
    create: async () => ({
      music: {
        search: musicSearchMock,
        getAlbum: getAlbumMock,
        getPlaylist: getPlaylistMock,
        getInfo: vi.fn(),
      },
    }),
  },
}))

/** 让 execFile 回调成功返回给定 stdout。 */
function stubYtDlpSuccess(stdout: string) {
  execFileMock.mockImplementation(
    (_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, out: { stdout: string }) => void) => {
      cb(null, { stdout })
    },
  )
}

/** 让 execFile 回调失败，错误信息包含给定文本。 */
function stubYtDlpError(message: string) {
  execFileMock.mockImplementation(
    (_bin: string, _args: string[], _opts: unknown, cb: (err: Error | null, out: { stdout: string }) => void) => {
      cb(new Error(message), { stdout: '' })
    },
  )
}

describe('youtubeService', () => {
  beforeEach(() => {
    vi.resetModules()
    execFileMock.mockReset()
    musicSearchMock.mockReset()
    getAlbumMock.mockReset()
    getPlaylistMock.mockReset()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('searchVideos', () => {
    it('maps flat-playlist JSON lines and tolerates warning lines', async () => {
      const { searchVideos } = await import('./youtubeService.js')
      stubYtDlpSuccess(
        [
          'WARNING: some yt-dlp noise that is not JSON',
          JSON.stringify({ id: 'abc12345678', title: 'Bike repair', duration: 322, channel: 'GCN Tech' }),
          '',
          JSON.stringify({ id: 'def12345678', title: 'Second video', duration: 61, channel: 'Some Channel' }),
        ].join('\n'),
      )

      const result = await searchVideos('bike', 2)

      expect(result).toHaveLength(2)
      expect(result[0]).toMatchObject({
        videoId: 'abc12345678',
        title: 'Bike repair',
        duration: 322,
        artists: ['GCN Tech'],
        kind: 'video',
      })
      expect(result[1]?.videoId).toBe('def12345678')
    })

    it('skips entries without id or title', async () => {
      const { searchVideos } = await import('./youtubeService.js')
      stubYtDlpSuccess(
        [
          JSON.stringify({ title: 'no id here' }),
          JSON.stringify({ id: 'onlyid12345' }),
          JSON.stringify({ id: 'ok123456789', title: 'valid' }),
        ].join('\n'),
      )

      const result = await searchVideos('x', 3)

      expect(result).toHaveLength(1)
      expect(result[0]?.videoId).toBe('ok123456789')
    })

    it('ignores malformed JSON lines instead of throwing', async () => {
      const { searchVideos } = await import('./youtubeService.js')
      stubYtDlpSuccess(['{ not valid json', JSON.stringify({ id: 'good1234567', title: 'ok' })].join('\n'))

      const result = await searchVideos('x', 1)

      expect(result).toHaveLength(1)
      expect(result[0]?.videoId).toBe('good1234567')
    })
  })

  describe('searchMusic', () => {
    it('maps song results including album and duration seconds', async () => {
      const { searchMusic } = await import('./youtubeService.js')
      musicSearchMock.mockResolvedValue({
        songs: {
          contents: [
            {
              id: 'song1234567',
              title: '童年',
              artists: [{ name: '羅大佑' }],
              album: { name: '之乎者也' },
              duration: { seconds: 235, text: '3:55' },
              thumbnail: { contents: [{ url: 'https://yt3.googleusercontent.com/a' }] },
            },
          ],
        },
      })

      const result = await searchMusic('罗大佑', 1, 'song')

      expect(result).toHaveLength(1)
      expect(result[0]).toMatchObject({
        videoId: 'song1234567',
        title: '童年',
        artists: ['羅大佑'],
        album: '之乎者也',
        duration: 235,
        kind: 'music',
      })
    })

    it('falls back to author.name for albums (artists field is absent there)', async () => {
      const { searchMusic } = await import('./youtubeService.js')
      musicSearchMock.mockResolvedValue({
        albums: {
          contents: [
            {
              id: 'MPREb_CJkcPhvFxbX',
              title: '之乎者也',
              author: { name: '羅大佑' },
              thumbnail: { contents: [{ url: 'https://yt3.googleusercontent.com/b' }] },
            },
          ],
        },
      })

      const result = await searchMusic('罗大佑', 1, 'album')

      expect(result).toHaveLength(1)
      expect(result[0]?.artists).toEqual(['羅大佑'])
    })

    it('parses duration from text when seconds is missing', async () => {
      const { searchMusic } = await import('./youtubeService.js')
      musicSearchMock.mockResolvedValue({
        songs: {
          contents: [
            {
              id: 'song1234567',
              title: 'x',
              artists: [{ name: 'a' }],
              duration: { text: '4:05' },
            },
          ],
        },
      })

      const result = await searchMusic('x', 1, 'song')
      expect(result[0]?.duration).toBe(245)
    })

    it('returns empty array when the result type is absent', async () => {
      const { searchMusic } = await import('./youtubeService.js')
      musicSearchMock.mockResolvedValue({})

      await expect(searchMusic('x', 5, 'playlist')).resolves.toEqual([])
    })
  })

  describe('resolveCollectionTracks', () => {
    it('expands album tracks and tags them with the album name', async () => {
      const { resolveCollectionTracks } = await import('./youtubeService.js')
      getAlbumMock.mockResolvedValue({
        header: { title: { text: '之乎者也' } },
        contents: [
          { id: 'vid00000001', title: '鹿港小鎮', artists: [{ name: '羅大佑' }], duration: { seconds: 284 } },
          { id: 'vid00000002', title: '戀曲1980', artists: [{ name: '羅大佑' }], duration: { seconds: 201 } },
        ],
      })

      const result = await resolveCollectionTracks('MPREb_CJkcPhvFxbX', 'album')

      expect(result).toHaveLength(2)
      expect(result[0]).toMatchObject({ videoId: 'vid00000001', album: '之乎者也', duration: 284 })
    })

    it('returns [] when the upstream call throws (degrade instead of failing the play flow)', async () => {
      const { resolveCollectionTracks } = await import('./youtubeService.js')
      getAlbumMock.mockRejectedValue(new Error('boom'))

      await expect(resolveCollectionTracks('MPREb_x', 'album')).resolves.toEqual([])
    })
  })

  describe('resolveAudioStream', () => {
    it('returns the googlevideo URL for server-side proxying', async () => {
      const { resolveAudioStream } = await import('./youtubeService.js')
      const url = 'https://rr2---sn-x.googlevideo.com/videoplayback?itag=251'
      stubYtDlpSuccess(url + '\n')

      const result = await resolveAudioStream('G6LuR2h4o-Y', 320)

      expect(result.url).toBe(url)
      expect(result.reason).toBeUndefined()
    })

    it('classifies the bot-check failure as login_required', async () => {
      const { resolveAudioStream } = await import('./youtubeService.js')
      stubYtDlpError("ERROR: Sign in to confirm you're not a bot")

      const result = await resolveAudioStream('G6LuR2h4o-Y', 320)

      expect(result.url).toBeNull()
      expect(result.reason).toBe('login_required')
    })

    it('classifies unavailable videos as vip_or_copyright', async () => {
      const { resolveAudioStream } = await import('./youtubeService.js')
      stubYtDlpError('ERROR: Video unavailable')

      const result = await resolveAudioStream('G6LuR2h4o-Y', 320)

      expect(result.reason).toBe('vip_or_copyright')
    })

    it('classifies timeouts', async () => {
      const { resolveAudioStream } = await import('./youtubeService.js')
      stubYtDlpError('Command failed: ETIMEDOUT')

      const result = await resolveAudioStream('G6LuR2h4o-Y', 320)

      expect(result.reason).toBe('timeout')
    })

    it('treats missing URL output as upstream_failed', async () => {
      const { resolveAudioStream } = await import('./youtubeService.js')
      stubYtDlpSuccess('WARNING: nothing useful\n')

      const result = await resolveAudioStream('G6LuR2h4o-Y', 320)

      expect(result.url).toBeNull()
      expect(result.reason).toBe('upstream_failed')
    })
  })

  describe('resolveCollectionTracks header inheritance', () => {
    it('inherits artist and cover from album header when tracks lack them', async () => {
      const { resolveCollectionTracks } = await import('./youtubeService.js')
      getAlbumMock.mockResolvedValue({
        header: {
          title: { text: '之乎者也' },
          strapline_text_one: { text: '羅大佑, 袁鳳瑛 & 梅艷芳' },
          thumbnail: { contents: [{ url: 'https://yt3.googleusercontent.com/cover' }] },
        },
        contents: [
          // 专辑页的曲目行不含 artists / thumbnail（真实结构）
          { id: 'vid00000001', title: '鹿港小鎮', duration: { seconds: 284 } },
        ],
      })

      const result = await resolveCollectionTracks('MPREb_x', 'album')

      expect(result[0]?.artists).toEqual(['羅大佑', '袁鳳瑛', '梅艷芳'])
      expect(result[0]?.cover).toBe('https://yt3.googleusercontent.com/cover')
      expect(result[0]?.album).toBe('之乎者也')
    })

    it('prefers the track own artist when present', async () => {
      const { resolveCollectionTracks } = await import('./youtubeService.js')
      getPlaylistMock.mockResolvedValue({
        header: { title: { text: 'PL' }, strapline_text_one: { text: '合集作者' } },
        contents: [{ id: 'vid1', title: 'song', artists: [{ name: '真实歌手' }] }],
      })

      const result = await resolveCollectionTracks('VLPLx', 'playlist')

      expect(result[0]?.artists).toEqual(['真实歌手'])
    })
  })

  describe('thumbnail 选择（封面清晰度）', () => {
    it('picks the LARGEST thumbnail and upscales it, not the smallest', async () => {
      const { searchMusic } = await import('./youtubeService.js')
      musicSearchMock.mockResolvedValue({
        songs: {
          contents: [
            {
              id: 'vid00000001',
              title: 'x',
              artists: [{ name: 'a' }],
              // InnerTube 的 contents 是「大到小」排列；旧实现取最后一项=60x60，导致封面糊
              thumbnail: {
                contents: [
                  { url: 'https://yt3.googleusercontent.com/abc=w544-h544-l90-rj', width: 544, height: 544 },
                  { url: 'https://yt3.googleusercontent.com/abc=w120-h120-l90-rj', width: 120, height: 120 },
                  { url: 'https://yt3.googleusercontent.com/abc=w60-h60-l90-rj', width: 60, height: 60 },
                ],
              },
            },
          ],
        },
      })

      const result = await searchMusic('x', 1, 'song')

      // 必须升到 1080，且不能是 60
      expect(result[0]?.cover).toContain('w1080-h1080')
      expect(result[0]?.cover).not.toContain('w60-h60')
    })

    it('inherits and upscales the album header cover', async () => {
      const { resolveCollectionTracks } = await import('./youtubeService.js')
      getAlbumMock.mockResolvedValue({
        header: {
          title: { text: '之乎者也' },
          strapline_text_one: { text: '羅大佑' },
          thumbnail: {
            contents: [
              { url: 'https://yt3.googleusercontent.com/h=w544-h544-l90-rj', width: 544 },
              { url: 'https://yt3.googleusercontent.com/h=w60-h60-l90-rj', width: 60 },
            ],
          },
        },
        contents: [{ id: 'v1', title: 's', duration: { seconds: 100 } }],
      })

      const result = await resolveCollectionTracks('MPREb_x', 'album')

      expect(result[0]?.cover).toContain('w1080-h1080')
    })
  })
  describe('fetchLyrics', () => {
    it('synthesizes LRC timestamps spread across the track duration', async () => {
      const { fetchLyrics } = await import('./youtubeService.js')
      const getLyricsMock = vi.fn().mockResolvedValue({
        description: { toString: () => '第一行\n第二行\n第三行' },
      })
      // 用同一个 Innertube mock，替换 music.getLyrics
      vi.doMock('youtubei.js', () => ({
        Innertube: { create: async () => ({ music: { getLyrics: getLyricsMock } }) },
      }))

      const mod = await import('./youtubeService.js?lyrics')
      const result = await mod.fetchLyrics('vid12345678', 300)

      expect(result?.synthesized).toBe(true)
      expect(result?.lyric).toContain('[00:')
      expect(result?.lyric.split('\n')).toHaveLength(3)
    })

    it('returns plain text when duration is unknown', async () => {
      const { fetchLyrics } = await import('./youtubeService.js')
      const getLyricsMock = vi.fn().mockResolvedValue({
        description: { toString: () => 'a\nb' },
      })
      vi.doMock('youtubei.js', () => ({
        Innertube: { create: async () => ({ music: { getLyrics: getLyricsMock } }) },
      }))

      const mod = await import('./youtubeService.js?plain')
      const result = await mod.fetchLyrics('vid12345678', 0)

      expect(result?.synthesized).toBe(false)
      expect(result?.lyric).toBe('a\nb')
    })
  })


})