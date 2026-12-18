import { Innertube } from 'youtubei.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { logger } from '../utils/logger.js'

const execFileAsync = promisify(execFile)

/**
 * YouTube 音源服务。
 *
 * ## 为什么是「两个工具」而不是一个
 *
 * - **搜索 / 元数据 → youtubei.js**（纯 Node 的 InnerTube 客户端）。
 *   yt-dlp 对 music.youtube.com 的 --flat-playlist 只返回 browseId 不带 title，
 *   非 flat 模式又要逐条走 player 请求（实测 3 条要 15s），完全不可用。
 *   youtubei.js 直接解析 InnerTube 的结构化 JSON：实测 343ms 拿到
 *   title/artist/album/duration/thumbnail，完整度好一个量级。
 *
 * - **播放链接 → yt-dlp 子进程**。
 *   yt-dlp 专职跟进 YouTube 的 nsig / PO Token / SABR 变化，解析直链的成功率
 *   远高于任何 JS 库。这是唯一需要 yt-dlp 的地方，边界清晰。
 *
 * ## 关键约束（勿删）
 *
 * 1. **播放链接绑定服务端出口 IP**：实测同一个 googlevideo URL，生成它的 IP
 *    拉取返回 206，换香港服务器 IP 返回 403。因此 URL 只能由服务端自己拉取，
 *    绝不下发客户端 —— 走 /api/music/youtube/stream 代理（同 bilibili 模式）。
 *
 * 2. **不携带账号 cookie**：实测香港服务器无 cookie 稳定可用（5/5 成功）；
 *    带 Premium cookie 反而触发 SABR/DRM 路径，只剩 storyboard 缩略图。
 *
 * 3. **音质上限约 130kbps**（format 140 m4a / 251 opus）。YouTube 的 256k
 *    不在 yt-dlp 可达路径上，产品侧需接受。
 */

/** 单次 yt-dlp 调用超时（毫秒）。解析直链通常 2-5s。 */
const YTDLP_TIMEOUT_MS = 20_000

/** 期望的音质档（房间 AudioQuality）→ yt-dlp 格式选择串。 */
function formatSelector(_bitrate: number): string {
  // YouTube 最高到 134k opus / 130k m4a，bitrate 参数无法提升；统一取最佳音频。
  return 'bestaudio[acodec=opus]/bestaudio/best'
}

type InnertubeInstance = Awaited<ReturnType<typeof Innertube.create>>

let innertubePromise: Promise<InnertubeInstance> | null = null

/**
 * 惰性创建并复用 Innertube 实例。
 * 创建过程包含一次 InnerTube 配置请求（约 200-500ms），复用可避免每次搜索都付。
 */
function getInnertube(): Promise<InnertubeInstance> {
  if (!innertubePromise) {
    innertubePromise = Innertube.create({
      generate_session_locally: true,
      retrieve_player: false,
    }).catch((err) => {
      // 创建失败后允许下次重试，不要把失败实例永久缓存
      innertubePromise = null
      throw err
    })
  }
  return innertubePromise
}

export interface YouTubeEntry {
  /** YouTube videoId，同时也是 Track.sourceId / urlId */
  videoId: string
  title: string
  artists: string[]
  album: string
  /** 秒；未知为 0 */
  duration: number
  cover: string
  /** music = YouTube Music 曲目；video = 普通视频 */
  kind: 'music' | 'video'
}

/**
 * 把 YouTube 缩略图 URL 的尺寸参数改写成指定尺寸。
 *
 * InnerTube 返回的尺寸档位很小（歌曲列表只有 120/60，专辑 header 最大 544），
 * 但 YouTube 的图片 CDN（googleusercontent / ggpht）**接受任意 =wN-hN 参数**并实时缩放
 * （实测 w1440-h1440 仍返回 200、267KB）。所以直接改参数就能拿到高清图。
 */
function upscaleThumb(url: string, size = 1080): string {
  if (!url) return ''
  // 形如 ...=w120-h120-l90-rj 或 ...=s192；只替换最后一组尺寸参数
  return url.replace(/=(?:w\d+-h\d+|s\d+)([^/?#]*)$/, `=w${size}-h${size}$1`)
}

/**
 * InnerTube 的 thumbnail 结构 → 可直接取用的 URL。
 *
 * ⚠️ 必须取**最大**尺寸：`contents` 是「大到小」排列，之前取 `[length-1]` 拿到的是
 * 60×60 的最小图，导致列表中专辑封面糊成马赛克（生产已复现）。
 * 取到最大档后再 upscale 到高清尺寸。
 */
function pickThumb(item: unknown): string {
  const t = item as {
    thumbnail?: { contents?: Array<{ url?: string; width?: number; height?: number }>; url?: string }
  } | null
  const list = t?.thumbnail?.contents
  if (Array.isArray(list) && list.length > 0) {
    // 按 width 取最大（缺 width 时退回第一项——列表本来就是从大到小）
    let best = list[0]
    for (const cand of list) {
      if ((cand?.width ?? 0) > (best?.width ?? 0)) best = cand
    }
    const url = best?.url
    if (url) return upscaleThumb(url)
  }
  return upscaleThumb(t?.thumbnail?.url ?? '')
}

function toSeconds(text: unknown): number {
  const t = text as { seconds?: number; text?: string } | null | undefined
  if (t && typeof t.seconds === 'number' && t.seconds > 0) return Math.round(t.seconds)
  const raw = typeof t?.text === 'string' ? t.text : ''
  const parts = raw.split(':').map((p) => Number.parseInt(p, 10))
  if (parts.some((n) => Number.isNaN(n))) return 0
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

function toArtists(item: unknown, fallbackName?: string): string[] {
  const i = item as {
    artists?: Array<{ name?: string }>
    authors?: Array<{ name?: string }>
    author?: { name?: string }
  } | null
  const names = (i?.artists ?? i?.authors ?? [])
    .map((a) => a?.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
  if (names.length > 0) return names
  // 专辑/歌单的歌手在 author 上（artists 不存在），这是 YouTube Music 的结构差异
  const authorName = i?.author?.name
  if (typeof authorName === 'string' && authorName.length > 0) return [authorName]
  return fallbackName ? [fallbackName] : ['未知艺术家']
}

/**
 * 搜索 YouTube Music（song / album / playlist 三类）。
 *
 * 注意：album / playlist 返回的是**集合**（有 browseId），不是可直接播放的曲目。
 * 调用方需要按 Track/Playlist 各自的语义处理；这里统一转成 YouTubeEntry，
 * 用 videoId 承载 browseId，由 resolveCollectionTracks 展开。
 */
export async function searchMusic(
  keyword: string,
  limit: number,
  type: 'song' | 'album' | 'playlist',
): Promise<YouTubeEntry[]> {
  const yt = await getInnertube()
  const results = await yt.music.search(keyword, { type })

  const items: unknown[] =
    type === 'song'
      ? (results.songs?.contents ?? [])
      : type === 'album'
        ? (results.albums?.contents ?? [])
        : (results.playlists?.contents ?? [])

  const entries: YouTubeEntry[] = []
  for (const raw of items.slice(0, limit)) {
    const item = raw as Record<string, unknown>
    const videoId = typeof item.id === 'string' ? item.id : ''
    const title = typeof item.title === 'string' ? item.title : ''
    if (!videoId || !title) continue

    if (type === 'song') {
      entries.push({
        videoId,
        title,
        artists: toArtists(item),
        album: (item.album as { name?: string } | undefined)?.name ?? '',
        duration: toSeconds(item.duration),
        cover: pickThumb(item),
        kind: 'music',
      })
      continue
    }

    // album / playlist：以集合形式返回，时长留 0，由调用方决定是否展开
    entries.push({
      videoId,
      title,
      artists: toArtists(item),
      album: '',
      duration: 0,
      cover: pickThumb(item),
      kind: 'music',
    })
  }
  return entries
}

/**
 * 搜索普通 YouTube 视频（ytsearch 走主站检索索引）。
 *
 * 用 yt-dlp 而不是 youtubei.js 的原因：ytsearch 是 yt-dlp 成熟的封装，
 * 返回结构稳定；youtubei.js 的 yt.search 对非音乐 query 的排序较差
 * （实测搜 "python tutorial" 会混入大量歌曲）。
 */
export async function searchVideos(keyword: string, limit: number): Promise<YouTubeEntry[]> {
  const stdout = await runYtDlp(['--flat-playlist', '--dump-json', `ytsearch${limit}:${keyword}`])
  const out: YouTubeEntry[] = []
  for (const info of parseJsonLines(stdout)) {
    const videoId = typeof info.id === 'string' ? info.id : ''
    const title = typeof info.title === 'string' ? info.title : ''
    if (!videoId || !title) continue
    out.push({
      videoId,
      title,
      artists: info.channel ? [String(info.channel)] : ['未知频道'],
      album: '',
      duration: typeof info.duration === 'number' && info.duration > 0 ? Math.round(info.duration) : 0,
      cover: normalizeThumb(String(info.thumbnail ?? '')),
      kind: 'video',
    })
  }
  return out
}

/**
 * 从专辑/歌单的 header 里提取「合集级」元数据。
 *
 * 背景：专辑页的曲目行不重复显示歌手和封面（这些信息由页面 header 统一呈现），
 * 所以曲目项的 artists / thumbnail 都是 undefined。若不从 header 继承，
 * 曲目会退化成「未知艺术家 + 空封面」——这就是专辑展开后播放时信息丢失的原因。
 */
function readCollectionHeader(header: unknown): { title: string; artists: string[]; cover: string } {
  const h = header as
    | {
        title?: { text?: string }
        strapline_text_one?: { text?: string }
        subtitle?: { text?: string }
        thumbnail?: { contents?: Array<{ url?: string; width?: number }> }
      }
    | undefined

  const title = typeof h?.title?.text === 'string' ? h.title.text : ''

  // 歌手位置：专辑用 strapline_text_one（形如 "羅大佑, 袁鳳瑛 & 梅艷芳"）；
  // 部分歌单没有该字段，退回到 subtitle（形如 "Playlist • 罗大佑"）。
  let artistText = typeof h?.strapline_text_one?.text === 'string' ? h.strapline_text_one.text : ''
  if (!artistText) {
    const subtitle = typeof h?.subtitle?.text === 'string' ? h.subtitle.text : ''
    artistText = subtitle
      .split('•')
      .map((s) => s.trim())
      .filter((s) => s && !/^(Album|Playlist|Single|EP|\d{4}|\d+\s*(songs?|minutes?))$/i.test(s))
      .join(', ')
  }
  const artists = artistText
    .split(/\s*(?:,|&|、|，|和)\s*/)
    .map((s) => s.trim())
    .filter(Boolean)

  const contents = h?.thumbnail?.contents
  // 与 pickThumb 一致：header 的 contents 也是「大到小」，必须取最大再 upscale
  let best: { url?: string; width?: number } | undefined
  if (Array.isArray(contents)) {
    best = contents[0]
    for (const cand of contents) {
      if ((cand?.width ?? 0) > (best?.width ?? 0)) best = cand
    }
  }
  const cover = upscaleThumb(best?.url ?? '')

  return { title, artists, cover }
}

/**
 * 展开专辑 / 播放列表，拿到其中的曲目。
 *
 * 关键：曲目行本身通常没有 artists / thumbnail（见 readCollectionHeader 说明），
 * 因此这里从合集 header 继承歌手与封面作为缺省值。
 * @param browseId MPREb_...（专辑）或 VLPL...（播放列表）
 */
export async function resolveCollectionTracks(
  browseId: string,
  kind: 'album' | 'playlist',
): Promise<YouTubeEntry[]> {
  const yt = await getInnertube()
  try {
    const collection = kind === 'album' ? await yt.music.getAlbum(browseId) : await yt.music.getPlaylist(browseId)
    const head = readCollectionHeader(collection.header)

    return (collection.contents ?? []).flatMap((t: unknown) => {
      const item = t as Record<string, unknown>
      const videoId = typeof item.id === 'string' ? item.id : ''
      const title = typeof item.title === 'string' ? item.title : ''
      if (!videoId || !title) return []

      const ownArtists = toArtists(item)
      const hasOwnArtists = !(ownArtists.length === 1 && ownArtists[0] === '未知艺术家')
      const ownCover = pickThumb(item)

      return [{
        videoId,
        title,
        artists: hasOwnArtists ? ownArtists : head.artists.length > 0 ? head.artists : ownArtists,
        album: kind === 'album' ? head.title : '',
        duration: toSeconds(item.duration),
        cover: ownCover || head.cover,
        kind: 'music' as const,
      }]
    })
  } catch (err) {
    logger.warn('YouTube resolveCollectionTracks failed', { browseId, kind, error: String(err).slice(0, 200) })
    return []
  }
}

export interface YouTubeCollectionEntry {
  id: string
  title: string
  cover: string
  subtitle: string
  kind: 'playlist' | 'album'
}

function readNodeText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object') {
    const obj = value as { text?: unknown; toString?: () => string }
    if (typeof obj.text === 'string') return obj.text.trim()
    if (typeof obj.toString === 'function') {
      const s = obj.toString()
      if (s && s !== '[object Object]') return s.trim()
    }
  }
  return ''
}

function pickThumbFromAny(item: unknown): string {
  const obj = item as {
    thumbnail?:
      | Array<{ url?: string; width?: number }>
      | { contents?: Array<{ url?: string; width?: number }>; url?: string }
  } | null
  if (Array.isArray(obj?.thumbnail) && obj.thumbnail.length > 0) {
    let best = obj.thumbnail[0]
    for (const cand of obj.thumbnail) {
      if ((cand?.width ?? 0) > (best?.width ?? 0)) best = cand
    }
    if (best?.url) return upscaleThumb(best.url)
  }
  return pickThumb(item)
}

/**
 * 抓取 YouTube Music 首页与探索页的精选曲目与歌单（完全匿名，无需 Cookie）。
 */
export async function getDiscoverFeed(): Promise<{
  tracks: YouTubeEntry[]
  playlists: YouTubeCollectionEntry[]
}> {
  const yt = await getInnertube()
  const [homeRes, exploreRes] = await Promise.allSettled([yt.music.getHomeFeed(), yt.music.getExplore()])

  const sections: unknown[] = []
  if (homeRes.status === 'fulfilled' && Array.isArray(homeRes.value?.sections)) {
    sections.push(...homeRes.value.sections)
  }
  if (exploreRes.status === 'fulfilled' && Array.isArray(exploreRes.value?.sections)) {
    sections.push(...exploreRes.value.sections)
  }

  const tracks: YouTubeEntry[] = []
  const playlists: YouTubeCollectionEntry[] = []
  const seenTracks = new Set<string>()
  const seenPlaylists = new Set<string>()

  for (const rawSection of sections) {
    const section = rawSection as { contents?: unknown[] } | null
    if (!Array.isArray(section?.contents)) continue

    for (const rawItem of section.contents) {
      const item = rawItem as Record<string, unknown> | null
      if (!item) continue

      const itemType = typeof item.item_type === 'string' ? item.item_type : ''
      const title = readNodeText(item.title)
      const id = typeof item.id === 'string' ? item.id : ''
      if (!id || !title) continue

      if (itemType === 'song' || itemType === 'video') {
        if (seenTracks.has(id) || tracks.length >= 40) continue
        seenTracks.add(id)
        const subtitle = readNodeText(item.subtitle)
        const artists = toArtists(item, subtitle ? subtitle.split('•')[0]?.trim() : undefined)
        tracks.push({
          videoId: id,
          title,
          artists,
          album: (item.album as { name?: string } | undefined)?.name ?? '',
          duration: toSeconds(item.duration),
          cover: pickThumbFromAny(item),
          kind: 'music',
        })
      } else if (itemType === 'playlist' || itemType === 'album') {
        // MusicTwoRowItem 歌单 ID 可能是 PL... / RDCLAK... / VL...，getPlaylist 支持去 VL 前缀或原样传
        const browseId =
          typeof (item.endpoint as { payload?: { browseId?: string } } | undefined)?.payload?.browseId === 'string'
            ? (item.endpoint as { payload: { browseId: string } }).payload.browseId
            : id
        const normalizedId = browseId || id
        if (!normalizedId || seenPlaylists.has(normalizedId) || playlists.length >= 24) continue
        seenPlaylists.add(normalizedId)
        playlists.push({
          id: normalizedId,
          title,
          cover: pickThumbFromAny(item),
          subtitle: readNodeText(item.subtitle),
          kind: itemType === 'album' ? 'album' : 'playlist',
        })
      }
    }
  }

  return { tracks, playlists }
}

/**
 * 基于单曲 videoId 获取 YouTube Music 自动电台 / 接下来播放（Up Next）推荐列表。
 */
export async function getUpNextTracks(videoId: string, limit = 15): Promise<YouTubeEntry[]> {
  const yt = await getInnertube()
  const panel = await yt.music.getUpNext(videoId, true)
  const rawItems = Array.isArray(panel?.contents) ? panel.contents : []
  const out: YouTubeEntry[] = []
  const seen = new Set<string>([videoId])

  for (const raw of rawItems) {
    if (out.length >= limit) break
    const node = raw as unknown as Record<string, unknown> | null
    if (!node) continue
    // PlaylistPanelVideoWrapper 把实际曲目包在 primary 下
    const video = (node.primary && typeof node.primary === 'object' ? node.primary : node) as Record<string, unknown>
    const id = typeof video.video_id === 'string' ? video.video_id : ''
    const title = readNodeText(video.title)
    if (!id || !title || seen.has(id)) continue
    seen.add(id)

    const authorStr = typeof video.author === 'string' ? video.author.trim() : ''
    const artists = toArtists(video, authorStr || undefined)
    out.push({
      videoId: id,
      title,
      artists,
      album: (video.album as { name?: string } | undefined)?.name ?? '',
      duration: toSeconds(video.duration),
      cover: pickThumbFromAny(video),
      kind: 'music',
    })
  }

  return out
}

/**
 * 取单条视频的完整元数据（补全搜索结果里缺失的专辑/歌手/时长）。
 * 失败返回 null，调用方应降级为已有的基础信息而不是报错。
 */
export async function fetchVideoInfo(videoId: string): Promise<YouTubeEntry | null> {
  try {
    const yt = await getInnertube()
    const info = await yt.music.getInfo(videoId)
    const details = info.basic_info
    const title = details.title ?? ''
    if (!title) return null
    return {
      videoId,
      title,
      artists: details.author ? [details.author] : ['未知艺术家'],
      album: '',
      duration: typeof details.duration === 'number' ? details.duration : 0,
      cover: '',
      kind: 'music',
    }
  } catch {
    return null
  }
}

export interface YouTubeLyricResult {
  /** LRC 格式（带时间轴）；YouTube 只提供纯文本，这里按曲目时长合成为 LRC */
  lyric: string
  /** 是否为合成时间轴（true 表示原文本无时间轴，时间戳是按行均分推算的） */
  synthesized: boolean
}

/**
 * 取 YouTube Music 歌词。
 *
 * 现实约束：YouTube Music 的歌词接口（InnerTube lyrics browse）只返回**纯文本**，
 * 没有任何时间轴。而本项目的歌词渲染（LyricDisplay）只认 LRC 的 [mm:ss] 标记。
 *
 * 因此这里做「合成 LRC」：把歌词按行均分到曲目时长上。
 * 效果是歌词能滚动、能高亮，但行时间不是真实的逐句时间（会有偏差）。
 * 对于没有时间轴的数据，这是唯一能让现有渲染链路工作的方案。
 *
 * @param videoId YouTube videoId
 * @param durationSeconds 曲目时长（秒），用于均分时间轴；0 或缺失时退化为无时间轴
 */
export async function fetchLyrics(videoId: string, durationSeconds = 0): Promise<YouTubeLyricResult | null> {
  try {
    const yt = await getInnertube()
    const lyrics = await yt.music.getLyrics(videoId)
    const text = typeof lyrics?.description?.toString === 'function'
      ? lyrics.description.toString()
      : String(lyrics?.description ?? '')
    if (!text.trim()) return null

    const rawLines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
    if (rawLines.length === 0) return null

    // 无时长信息：返回纯文本（前端 parseLRC 会解析为空，显示「暂无歌词」）
    if (!durationSeconds || durationSeconds <= 0) {
      return { lyric: rawLines.join('\n'), synthesized: false }
    }

    // 合成时间轴：预留首尾各 2% 作为前奏/尾奏，其余均分
    const lead = Math.min(3, durationSeconds * 0.02)
    const tail = Math.min(3, durationSeconds * 0.02)
    const span = Math.max(1, durationSeconds - lead - tail)
    const step = span / rawLines.length
    const lrc = rawLines
      .map((lineText, i) => {
        const t = lead + step * i
        const mm = String(Math.floor(t / 60)).padStart(2, '0')
        const ss = String(Math.floor(t % 60)).padStart(2, '0')
        const cs = String(Math.floor((t % 1) * 100)).padStart(2, '0')
        return `[${mm}:${ss}.${cs}]${lineText}`
      })
      .join('\n')

    return { lyric: lrc, synthesized: true }
  } catch (err) {
    logger.warn('YouTube fetchLyrics failed', { videoId, error: String(err).slice(0, 200) })
    return null
  }
}

export interface YouTubeStreamResult {
  url: string | null
  reason?: 'login_required' | 'vip_or_copyright' | 'upstream_failed' | 'timeout'
  detail?: string
}

/**
 * 解析可播放的音频直链。
 *
 * ⚠️ 返回的 URL 绑定**本机出口 IP**，只能由服务端自己拉取，绝不能下发客户端。
 */
export async function resolveAudioStream(videoId: string, bitrate: number): Promise<YouTubeStreamResult> {
  try {
    const stdout = await runYtDlp([
      '-f',
      formatSelector(bitrate),
      '-g',
      '--no-playlist',
      `https://www.youtube.com/watch?v=${videoId}`,
    ])
    const url = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('http'))
    if (!url) {
      return { url: null, reason: 'upstream_failed', detail: 'yt-dlp 未返回音频直链' }
    }
    return { url }
  } catch (err) {
    const message = String(err)
    if (message.includes('Sign in to confirm') || message.includes('not a bot')) {
      return { url: null, reason: 'login_required', detail: 'YouTube 要求登录验证（服务器出口 IP 被风控）' }
    }
    if (message.includes('Video unavailable') || message.includes('not available')) {
      return { url: null, reason: 'vip_or_copyright', detail: '视频不可用或存在地区限制' }
    }
    if (/timeout|ETIMEDOUT|killed/i.test(message)) {
      return { url: null, reason: 'timeout', detail: '获取 YouTube 音频超时' }
    }
    logger.error('YouTube resolveAudioStream failed', { videoId, error: message.slice(0, 300) })
    return { url: null, reason: 'upstream_failed', detail: '获取 YouTube 音频失败' }
  }
}

// ---------------------------------------------------------------------------
// yt-dlp helpers
// ---------------------------------------------------------------------------

function getBinary(): string {
  return process.env.YOUTUBE_YTDLP_PATH?.trim() || 'yt-dlp'
}

interface YtDlpFlatInfo {
  id?: string
  title?: string
  duration?: number | null
  channel?: string | null
  thumbnail?: string | null
}

async function runYtDlp(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(getBinary(), ['--no-warnings', '--no-progress', ...args], {
    timeout: YTDLP_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  })
  return stdout
}

function parseJsonLines(stdout: string): YtDlpFlatInfo[] {
  const out: YtDlpFlatInfo[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      out.push(JSON.parse(trimmed) as YtDlpFlatInfo)
    } catch {
      // 单行失败不影响其他结果
    }
  }
  return out
}

/** ytimg 的 maxresdefault 有时 404，统一降级到一定存在的 hqdefault。 */
function normalizeThumb(url: string): string {
  if (!url) return ''
  return url.replace(/\/(maxresdefault|sddefault|hq720)(\.(webp|jpg))?(\?.*)?$/, '/hqdefault.jpg')
}