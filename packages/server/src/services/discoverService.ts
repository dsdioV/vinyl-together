import { createHash } from 'node:crypto'
import { LRUCache } from 'lru-cache'
import { nanoid } from 'nanoid'
import pLimit from 'p-limit'
import ncmApi from '@neteasecloudmusicapienhanced/api'
import type {
  DiscoverFeedKind,
  DiscoverFeedResult,
  DiscoverSource,
  Playlist,
  SimilarTracksResult,
  Track,
  TrackSource,
} from '@music-together/shared'
import { musicProvider, NETEASE_REAL_IP_FALLBACK, tencentSongNeedsVip } from './musicProvider.js'
import * as tencentAuth from './tencentAuthService.js'
import * as kugouAuth from './kugouAuthService.js'
import * as youtube from './youtubeService.js'
import { ensureNeteaseApiReady } from './neteaseApiBootstrap.js'
import { parseCookieString } from '../utils/cookieUtils.js'
import { logger } from '../utils/logger.js'

const MINUTE = 60_000
const UPSTREAM_TIMEOUT_MS = 12_000

const publicFeedCache = new LRUCache<string, DiscoverFeedResult>({ max: 60, ttl: 15 * MINUTE })
const personalDailyCache = new LRUCache<string, DiscoverFeedResult>({ max: 60, ttl: 5 * MINUTE })
const similarCache = new LRUCache<string, SimilarTracksResult>({ max: 120, ttl: 10 * MINUTE })
/** 单曲种子在指定平台上的相似曲目缓存（30 分钟），让全历史聚合时已查过的历史曲目 0ms 复用 */
const seedSimilarCache = new LRUCache<string, { tracks: Track[]; bridged: boolean }>({ max: 1000, ttl: 30 * MINUTE })
/** QQ 音乐 songMid → 数字 songId 映射缓存 */
const qqNumericIdCache = new LRUCache<string, number>({ max: 1000, ttl: 24 * 60 * MINUTE })

let cachedNeteaseAnonCookie: string | null = null
let neteaseAnonPromise: Promise<string | null> | null = null

async function withTimeout<T>(promise: Promise<T>, ms = UPSTREAM_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Discover upstream timeout after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function toHttpsUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const trimmed = raw.trim()
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  return trimmed.replace(/^http:\/\//i, 'https://')
}

function cookieHash(cookie: string): string {
  return createHash('sha256').update(cookie).digest('hex').slice(0, 16)
}

async function getNeteaseAnonCookie(): Promise<string> {
  if (cachedNeteaseAnonCookie) return cachedNeteaseAnonCookie
  if (!neteaseAnonPromise) {
    neteaseAnonPromise = (async () => {
      try {
        await ensureNeteaseApiReady()
        const res = await withTimeout(ncmApi.register_anonimous({ realIP: NETEASE_REAL_IP_FALLBACK }), 4_000)
        const c =
          typeof res?.body?.cookie === 'string'
            ? res.body.cookie
            : Array.isArray(res?.cookie)
              ? res.cookie.join('; ')
              : typeof res?.cookie === 'string'
                ? res.cookie
                : ''
        if (c) cachedNeteaseAnonCookie = c
        return c || null
      } catch {
        return null
      } finally {
        neteaseAnonPromise = null
      }
    })()
  }
  return (await neteaseAnonPromise) ?? ''
}

// ---------------------------------------------------------------------------
// Track / Playlist Mappers
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic upstream payloads
function mapNeteaseTrack(raw: Record<string, any>): Track | null {
  const id = raw?.id
  if (id === undefined || id === null) return null
  const arList = Array.isArray(raw.ar) ? raw.ar : Array.isArray(raw.artists) ? raw.artists : []
  const artists = arList
    .map((a: Record<string, unknown>) => (typeof a?.name === 'string' ? a.name.trim() : ''))
    .filter(Boolean)
  const albumObj = (raw.al ?? raw.album ?? {}) as Record<string, unknown>
  const durationMs = Number(raw.dt ?? raw.duration ?? 0)
  const fee = Number(raw.fee ?? raw.privilege?.fee ?? 0)
  const cover = toHttpsUrl(albumObj.picUrl ?? raw.picUrl ?? '')

  return {
    id: nanoid(),
    title: String(raw.name || 'Unknown'),
    artist: artists.length > 0 ? artists : ['Unknown'],
    album: String(albumObj.name || ''),
    duration: durationMs > 1000 ? Math.round(durationMs / 1000) : Math.max(0, Math.round(durationMs)),
    cover,
    source: 'netease',
    sourceId: String(id),
    urlId: String(id),
    lyricId: String(id),
    picId: String(albumObj.pic_str ?? albumObj.pic ?? ''),
    vip: fee === 1 || fee === 4,
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic QQ payloads
function mapTencentTrack(raw: Record<string, any>): Track | null {
  const t = (raw?.Track ?? raw?.track ?? raw?.musicData ?? raw) as Record<string, any>
  const mid = typeof t?.mid === 'string' ? t.mid : typeof t?.songmid === 'string' ? t.songmid : ''
  if (!mid) return null

  const singerArr = Array.isArray(t.singer) ? t.singer : []
  const artists = singerArr
    .map((s: Record<string, unknown>) => (typeof s?.name === 'string' ? s.name.trim() : ''))
    .filter(Boolean)
  const albumObj = (t.album ?? {}) as Record<string, unknown>
  const albumMid = String(albumObj.mid || t.albummid || '')
  const cover = albumMid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg` : ''
  const mediaMid = String(t.file?.media_mid || t.strMediaMid || '')

  return {
    id: nanoid(),
    title: String(t.name || t.title || t.songname || 'Unknown'),
    artist: artists.length > 0 ? artists : ['Unknown'],
    album: String(albumObj.title || albumObj.name || t.albumname || '').trim(),
    duration: Math.max(0, Math.round(Number(t.interval || 0))),
    cover,
    source: 'tencent',
    sourceId: mid,
    urlId: mid,
    lyricId: mid,
    picId: albumMid,
    ...(mediaMid ? { mediaMid } : {}),
    vip: tencentSongNeedsVip({ pay: t.pay, action: t.action }),
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic KuGou payloads
function mapKugouTrack(raw: Record<string, any>): Track | null {
  const hash = String(raw?.hash || raw?.audio_info?.hash || '').trim()
  if (!hash) return null

  const filename = String(raw.filename || raw.name || '')
  const parts = filename.split(' - ')
  const fallbackArtist = parts.length > 1 ? parts[0].trim() : ''
  const fallbackTitle = parts.length > 1 ? parts.slice(1).join(' - ').trim() : filename

  let artists: string[] = []
  if (typeof raw.author_name === 'string' && raw.author_name.trim()) {
    artists = raw.author_name
      .split(/[、,，&]/)
      .map((a: string) => a.trim())
      .filter(Boolean)
  } else if (Array.isArray(raw.authors) && raw.authors.length > 0) {
    artists = raw.authors
      .map((a: Record<string, unknown>) => (typeof a?.author_name === 'string' ? a.author_name.trim() : ''))
      .filter(Boolean)
  } else if (fallbackArtist) {
    artists = fallbackArtist
      .split(/[、,，&]/)
      .map((a: string) => a.trim())
      .filter(Boolean)
  }

  const title = String(raw.songname || raw.ori_audio_name || fallbackTitle || 'Unknown').trim()
  let duration = Number(raw.time_length ?? raw.duration ?? raw.timelen ?? 0)
  if (duration > 100_000) duration = Math.floor(duration / 1000)

  const rawCover = String(raw.sizable_cover || raw.album_sizable_cover || raw.trans_param?.union_cover || '')
  const cover = rawCover ? toHttpsUrl(rawCover.replace(/\{size\}/g, '400')) : ''
  const privilege = Number(raw.privilege ?? 0)
  const payType = Number(raw.pay_type ?? 0)

  return {
    id: nanoid(),
    title,
    artist: artists.length > 0 ? artists : ['Unknown'],
    album: String(raw.album_name || raw.remark || '').trim(),
    duration: Math.max(0, Math.round(duration)),
    cover,
    source: 'kugou',
    sourceId: hash,
    urlId: hash,
    lyricId: hash,
    picId: hash,
    vip: (privilege & 8) !== 0 || payType > 0,
  }
}

function mapYouTubeTrack(e: youtube.YouTubeEntry): Track {
  return {
    id: nanoid(),
    title: e.title,
    artist: e.artists,
    album: e.album,
    duration: e.duration,
    cover: e.cover,
    source: 'youtube',
    sourceId: e.videoId,
    urlId: e.videoId,
    lyricId: e.videoId,
    ytKind: e.kind,
  }
}

function dedupeTracks(tracks: Track[]): Track[] {
  const seen = new Set<string>()
  const out: Track[] = []
  for (const t of tracks) {
    const key = `${t.source}:${t.sourceId}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out
}

// ---------------------------------------------------------------------------
// Netease Feeds
// ---------------------------------------------------------------------------

async function fetchNeteaseFeed(kind: DiscoverFeedKind, cookie: string | null): Promise<DiscoverFeedResult> {
  await ensureNeteaseApiReady()

  if (kind === 'daily') {
    if (!cookie) {
      return {
        source: 'netease',
        kind,
        requiresLogin: true,
        tracks: [],
        playlists: [],
        subtitle: '登录网易云音乐账号后查看你的专属每日推荐',
      }
    }
    const res = await withTimeout(
      ncmApi.recommend_songs({ cookie, realIP: NETEASE_REAL_IP_FALLBACK, timestamp: Date.now() }),
    )
    if (res?.body?.code === 301) {
      return {
        source: 'netease',
        kind,
        requiresLogin: true,
        tracks: [],
        playlists: [],
        subtitle: '网易云登录态已失效，请重新登录',
      }
    }
    const rawSongs = res?.body?.data?.dailySongs ?? []
    const tracks = dedupeTracks(rawSongs.map(mapNeteaseTrack).filter((t): t is Track => t !== null))
    return {
      source: 'netease',
      kind,
      tracks,
      playlists: [],
      subtitle: '根据你的听歌口味每日 6:00 更新',
      refreshable: true,
    }
  }

  if (kind === 'fm') {
    if (!cookie) {
      return {
        source: 'netease',
        kind,
        requiresLogin: true,
        tracks: [],
        playlists: [],
        subtitle: '登录网易云音乐账号后开启私人漫游推荐',
      }
    }
    // 网易云 personal_fm 单次仅返回 3 首，连续拉 3 次拼成一批（去重后约 8-9 首）体验更好
    const collected: Track[] = []
    for (let i = 0; i < 3; i++) {
      const res = await withTimeout(
        ncmApi.personal_fm({ cookie, realIP: NETEASE_REAL_IP_FALLBACK, timestamp: Date.now() + i }),
      )
      if (res?.body?.code === 301) {
        return {
          source: 'netease',
          kind,
          requiresLogin: true,
          tracks: [],
          playlists: [],
          subtitle: '网易云登录态已失效，请重新登录',
        }
      }
      const list = Array.isArray(res?.body?.data) ? res.body.data : []
      for (const item of list) {
        const mapped = mapNeteaseTrack(item)
        if (mapped) collected.push(mapped)
      }
      if (list.length === 0) break
    }
    return {
      source: 'netease',
      kind,
      tracks: dedupeTracks(collected),
      playlists: [],
      subtitle: '每次点击「换一批」获取新的私人漫游推荐',
      refreshable: true,
    }
  }

  if (kind === 'new') {
    const res = await withTimeout(ncmApi.personalized_newsong({ limit: 30, realIP: NETEASE_REAL_IP_FALLBACK }))
    const items = Array.isArray(res?.body?.result) ? res.body.result : []
    const tracks = dedupeTracks(
      items
        .map((item) => {
          const song = (item.song ?? item) as Record<string, unknown>
          return mapNeteaseTrack({ ...song, picUrl: item.picUrl ?? (song.album as Record<string, unknown>)?.picUrl })
        })
        .filter((t): t is Track => t !== null),
    )
    return {
      source: 'netease',
      kind,
      tracks,
      playlists: [],
      subtitle: '精选近期新歌推荐（无需登录）',
      refreshable: true,
    }
  }

  if (kind === 'charts') {
    const res = await withTimeout(ncmApi.toplist({ realIP: NETEASE_REAL_IP_FALLBACK }))
    const list = Array.isArray(res?.body?.list) ? res.body.list : []
    const playlists: Playlist[] = list.slice(0, 24).map((item) => ({
      id: String(item.id),
      name: String(item.name || ''),
      cover: toHttpsUrl(item.coverImgUrl),
      trackCount: Number(item.trackCount ?? 0),
      source: 'netease',
      creator: String(item.updateFrequency || ''),
      description: String(item.description || ''),
    }))
    return {
      source: 'netease',
      kind,
      tracks: [],
      playlists,
      subtitle: '网易云官方热门榜单',
    }
  }

  // playlists
  const res = await withTimeout(ncmApi.personalized({ limit: 24, realIP: NETEASE_REAL_IP_FALLBACK }))
  const items = Array.isArray(res?.body?.result) ? res.body.result : []
  const playlists: Playlist[] = items.map((item) => ({
    id: String(item.id),
    name: String(item.name || ''),
    cover: toHttpsUrl(item.picUrl),
    trackCount: Number(item.trackCount ?? 0),
    source: 'netease',
    description: String(item.copywriter || ''),
  }))
  return {
    source: 'netease',
    kind: 'playlists',
    tracks: [],
    playlists,
    subtitle: '精选推荐歌单',
    refreshable: true,
  }
}

// ---------------------------------------------------------------------------
// Tencent (QQ Music) Feeds
// ---------------------------------------------------------------------------

interface QqFeedCard {
  id?: string | number
  title?: string
  type?: number
  subtype?: number
  cover?: string
}

interface QqFeedData {
  v_shelf?: Array<{
    title_template?: string
    v_niche?: Array<{
      v_card?: QqFeedCard[]
    }>
  }>
}

interface QqRadioData {
  tracks?: Record<string, unknown>[]
}

interface QqToplistGroup {
  groupName?: string
  toplist?: Array<{
    topId?: number
    title?: string
    headPicUrl?: string
    frontPicUrl?: string
    mbFrontLogoUrl?: string
    totalNum?: number
    updateTips?: string
    period?: string
  }>
}

interface QqHotRecommendData {
  grids?: Array<{
    id?: string | number
    title?: string
    picurl?: string
    rcmdtemplate?: string
    creator?: { nick?: string }
  }>
}

function isQqAuthExpiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('CredentialExpiredError') || msg.includes('(1000)')
}

async function fetchQqRadioTracks(cookie: string, num = 15): Promise<Track[]> {
  const data = await withTimeout(
    tencentAuth.tencentApiRequest<QqRadioData>({
      module: 'music.radioProxy.MbTrackRadioSvr',
      method: 'get_radio_track',
      cookie,
      param: {
        id: 99,
        num,
        from: 0,
        scene: 0,
        song_ids: [],
      },
    }),
  )
  const rawTracks = Array.isArray(data?.tracks) ? data.tracks : []
  return dedupeTracks(rawTracks.map(mapTencentTrack).filter((t): t is Track => t !== null))
}

async function fetchTencentFeed(kind: DiscoverFeedKind, cookie: string | null): Promise<DiscoverFeedResult> {
  if (kind === 'daily') {
    if (!cookie) {
      return {
        source: 'tencent',
        kind,
        requiresLogin: true,
        tracks: [],
        playlists: [],
        subtitle: '登录 QQ 音乐账号后查看你的每日 30 首',
      }
    }
    try {
      const feedData = await withTimeout(
        tencentAuth.tencentApiRequest<QqFeedData>({
          module: 'music.recommend.RecommendFeed',
          method: 'get_recommend_feed',
          cookie,
          param: { direction: 0, page: 1, v_cache: [], v_uniq: [], s_num: 0 },
        }),
      )
      const cards: QqFeedCard[] = []
      for (const shelf of feedData?.v_shelf ?? []) {
        for (const niche of shelf.v_niche ?? []) {
          for (const card of niche.v_card ?? []) cards.push(card)
        }
      }
      const dailyCard = cards.find(
        (c) =>
          (c.subtype === 510 || /每日\s*30\s*首|每日推荐/i.test(String(c.title ?? ''))) &&
          /^\d+$/.test(String(c.id ?? '')),
      )

      let tracks: Track[] = []
      if (dailyCard?.id) {
        const { songs } = await withTimeout(tencentAuth.getPlaylistTracks(String(dailyCard.id), 1, 50, cookie))
        tracks = dedupeTracks(songs.map(mapTencentTrack).filter((t): t is Track => t !== null))
      }

      // 部分新号或未命中每日 30 首卡片时，平滑兜底到同账号猜你喜欢电台
      if (tracks.length === 0) {
        tracks = await fetchQqRadioTracks(cookie, 20)
      }

      return {
        source: 'tencent',
        kind,
        tracks,
        playlists: [],
        subtitle: dailyCard?.title ? `${dailyCard.title} · 根据你的口味推荐` : '根据你的 QQ 音乐口味推荐',
        refreshable: true,
      }
    } catch (err) {
      if (isQqAuthExpiredError(err)) {
        return {
          source: 'tencent',
          kind,
          requiresLogin: true,
          tracks: [],
          playlists: [],
          subtitle: 'QQ 音乐登录态已失效，请重新登录',
        }
      }
      throw err
    }
  }

  if (kind === 'fm') {
    if (!cookie) {
      return {
        source: 'tencent',
        kind,
        requiresLogin: true,
        tracks: [],
        playlists: [],
        subtitle: '登录 QQ 音乐账号后开启「猜你喜欢」电台',
      }
    }
    try {
      const tracks = await fetchQqRadioTracks(cookie, 15)
      return {
        source: 'tencent',
        kind,
        tracks,
        playlists: [],
        subtitle: 'QQ 音乐「猜你喜欢」· 点击换一批刷新',
        refreshable: true,
      }
    } catch (err) {
      if (isQqAuthExpiredError(err)) {
        return {
          source: 'tencent',
          kind,
          requiresLogin: true,
          tracks: [],
          playlists: [],
          subtitle: 'QQ 音乐登录态已失效，请重新登录',
        }
      }
      throw err
    }
  }

  if (kind === 'charts') {
    const data = await withTimeout(
      tencentAuth.tencentApiRequest<{ group?: QqToplistGroup[] }>({
        module: 'musicToplist.ToplistInfoServer',
        method: 'GetAll',
        param: {},
      }),
    )
    const playlists: Playlist[] = []
    for (const group of data?.group ?? []) {
      for (const item of group.toplist ?? []) {
        if (!item.topId || item.topId === 201) continue // 201 是 MV 榜，非音频
        playlists.push({
          id: `toplist:${item.topId}`,
          name: String(item.title || `榜单 ${item.topId}`),
          cover: toHttpsUrl(item.frontPicUrl || item.headPicUrl || item.mbFrontLogoUrl),
          trackCount: Number(item.totalNum ?? 0),
          source: 'tencent',
          creator: String(group.groupName || ''),
          description: String(item.updateTips || item.period || ''),
        })
      }
    }
    return {
      source: 'tencent',
      kind,
      tracks: [],
      playlists: playlists.slice(0, 24),
      subtitle: 'QQ 音乐巅峰榜 / 地区榜 / 特色榜',
    }
  }

  // playlists (also fallback for 'new')
  const data = await withTimeout(
    tencentAuth.tencentApiRequest<QqHotRecommendData>({
      module: 'playlist.HotRecommendServer',
      method: 'get_new_hot_recommend',
      param: { cmd: 0, page: 0, size: 24 },
    }),
  )
  const grids = Array.isArray(data?.grids) ? data.grids : []
  const playlists: Playlist[] = grids
    .filter((g) => g.id && /^\d+$/.test(String(g.id)))
    .map((g) => ({
      id: String(g.id),
      name: String(g.title || '推荐歌单'),
      cover: toHttpsUrl(g.picurl),
      trackCount: 0,
      source: 'tencent',
      creator: String(g.creator?.nick || g.rcmdtemplate || ''),
    }))
  return {
    source: 'tencent',
    kind: 'playlists',
    tracks: [],
    playlists,
    subtitle: 'QQ 音乐编辑精选与热门歌单',
    refreshable: true,
  }
}

// ---------------------------------------------------------------------------
// KuGou Feeds
// ---------------------------------------------------------------------------

async function fetchKugouEverydaySongs(cookie: string | null): Promise<Track[]> {
  const cookieObj = cookie ? parseCookieString(cookie) : {}
  const userid = cookieObj.userid || cookieObj.KugooID || '0'
  const res = await withTimeout(
    kugouAuth.kugouRequest({
      baseURL: 'https://gateway.kugou.com',
      url: '/everyday_song_recommend',
      method: 'POST',
      params: {},
      data: { platform: 'android', userid },
      encryptType: 'android',
      cookie: cookieObj,
      headers: { 'x-router': 'everydayrec.service.kugou.com' },
    }),
  )
  const data = res?.data as { song_list?: Record<string, unknown>[] } | undefined
  const list = Array.isArray(data?.song_list) ? data.song_list : []
  return dedupeTracks(list.map(mapKugouTrack).filter((t): t is Track => t !== null))
}

async function fetchKugouFeed(kind: DiscoverFeedKind, cookie: string | null): Promise<DiscoverFeedResult> {
  if (kind === 'daily') {
    if (!cookie) {
      return {
        source: 'kugou',
        kind,
        requiresLogin: true,
        tracks: [],
        playlists: [],
        subtitle: '登录酷狗音乐账号后查看你的专属每日推荐',
      }
    }
    const tracks = await fetchKugouEverydaySongs(cookie)
    return {
      source: 'kugou',
      kind,
      tracks,
      playlists: [],
      subtitle: '酷狗专属每日推荐 30 首',
      refreshable: true,
    }
  }

  if (kind === 'new') {
    const tracks = await fetchKugouEverydaySongs(null)
    return {
      source: 'kugou',
      kind,
      tracks,
      playlists: [],
      subtitle: '酷狗人气精选推荐（无需登录）',
      refreshable: true,
    }
  }

  // charts
  const res = await withTimeout(
    fetch(
      'http://mobilecdnbj.kugou.com/api/v3/rank/list?version=9108&plat=0&showtype=2&parentid=0&apiver=6&area_code=1&withsong=0',
      {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      },
    ),
  )
  if (!res.ok) throw new Error(`Kugou rank list HTTP ${res.status}`)
  const body = (await res.json()) as {
    data?: {
      info?: Array<{
        rankid?: number
        rankname?: string
        imgurl?: string
        banner7url?: string
        update_frequency?: string
        intro?: string
      }>
    }
  }
  const list = Array.isArray(body?.data?.info) ? body.data.info : []
  const playlists: Playlist[] = list
    .filter((item) => Boolean(item.rankid))
    .slice(0, 24)
    .map((item) => ({
      id: `rank:${item.rankid}`,
      name: String(item.rankname || `榜单 ${item.rankid}`),
      cover: toHttpsUrl(String(item.imgurl || item.banner7url || '').replace(/\{size\}/g, '400')),
      trackCount: 0,
      source: 'kugou',
      creator: String(item.update_frequency || ''),
      description: String(item.intro || ''),
    }))
  return {
    source: 'kugou',
    kind: 'charts',
    tracks: [],
    playlists,
    subtitle: '酷狗 TOP500 / 飙升榜 / 新歌榜等官方榜单',
  }
}

// ---------------------------------------------------------------------------
// YouTube Music Feeds
// ---------------------------------------------------------------------------

async function fetchYouTubeFeed(kind: DiscoverFeedKind): Promise<DiscoverFeedResult> {
  const { tracks: rawTracks, playlists: rawPlaylists } = await withTimeout(youtube.getDiscoverFeed(), 15_000)

  if (kind === 'playlists' || kind === 'charts') {
    const playlists: Playlist[] = rawPlaylists.map((p) => ({
      id: p.id,
      name: p.title,
      cover: p.cover,
      trackCount: 0,
      source: 'youtube',
      creator: p.subtitle,
    }))
    return {
      source: 'youtube',
      kind: 'playlists',
      tracks: [],
      playlists,
      subtitle: 'YouTube Music 精选歌单、专辑与流派推荐（无需登录）',
      refreshable: true,
    }
  }

  return {
    source: 'youtube',
    kind: 'new',
    tracks: dedupeTracks(rawTracks.map(mapYouTubeTrack)),
    playlists: [],
    subtitle: 'YouTube Music 首页精选单曲（无需登录）',
    refreshable: true,
  }
}

// ---------------------------------------------------------------------------
// Public API: Discover Feed
// ---------------------------------------------------------------------------

export async function getDiscoverFeed(params: {
  source: DiscoverSource
  kind: DiscoverFeedKind
  cookie: string | null
  refresh?: boolean
}): Promise<DiscoverFeedResult> {
  const { source, kind, cookie, refresh = false } = params
  const isPersonal = kind === 'daily' || kind === 'fm'

  // 缓存策略：FM 每次都拉新的；个人日推按 cookie 哈希缓存 5 分钟；公共榜单/歌单/新歌缓存 15 分钟
  if (!refresh && kind !== 'fm') {
    if (isPersonal && cookie) {
      const key = `${source}:${kind}:${cookieHash(cookie)}`
      const cached = personalDailyCache.get(key)
      if (cached) return cached
    } else if (!isPersonal) {
      const key = `${source}:${kind}`
      const cached = publicFeedCache.get(key)
      if (cached) return cached
    }
  }

  let result: DiscoverFeedResult
  switch (source) {
    case 'netease':
      result = await fetchNeteaseFeed(kind, cookie)
      break
    case 'tencent':
      result = await fetchTencentFeed(kind, cookie)
      break
    case 'kugou':
      result = await fetchKugouFeed(kind, cookie)
      break
    case 'youtube':
      result = await fetchYouTubeFeed(kind)
      break
  }

  // 只缓存有实质数据的成功结果
  const hasContent = result.tracks.length > 0 || result.playlists.length > 0
  if (hasContent && !result.requiresLogin && kind !== 'fm') {
    if (isPersonal && cookie) {
      personalDailyCache.set(`${source}:${kind}:${cookieHash(cookie)}`, result)
    } else if (!isPersonal) {
      publicFeedCache.set(`${source}:${kind}`, result)
    }
  }

  return result
}

// ---------------------------------------------------------------------------
// Public API: Similar Tracks（「听点类似的」：全历史多种子 + 跨平台协同聚合）
// ---------------------------------------------------------------------------

export interface SimilarSeedTrack {
  source: TrackSource
  sourceId: string
  title: string
  artist?: string
}

type SimilarTargetSource = 'netease' | 'tencent' | 'youtube'
const DEFAULT_SIMILAR_TARGETS: readonly SimilarTargetSource[] = ['netease', 'tencent', 'youtube']
const YOUTUBE_SIMILAR_TIMEOUT_MS = 3_500
/** 单次请求最多向外部发起的新增（未命中缓存）种子查询数，防止 200 首历史瞬间打爆上游 */
const MAX_UNCACHED_NATIVE_SEEDS_PER_REQ = 12
/** 单次请求最多执行跨平台搜索桥接的未缓存种子数 */
const MAX_UNCACHED_BRIDGED_SEEDS_PER_REQ = 6
/** 同一歌手在最终推荐列表中的最大占比，保持多样性 */
const MAX_TRACKS_PER_ARTIST = 2

async function fetchNeteaseSimilar(songId: string, cookie: string | null): Promise<Track[]> {
  await ensureNeteaseApiReady()
  const activeCookie = cookie || (await getNeteaseAnonCookie())
  const res = await withTimeout(
    ncmApi.simi_song({
      id: songId,
      realIP: NETEASE_REAL_IP_FALLBACK,
      ...(activeCookie ? { cookie: activeCookie } : {}),
    }),
    8_000,
  )
  const songs = Array.isArray(res?.body?.songs) ? res.body.songs : []
  return dedupeTracks(songs.map(mapNeteaseTrack).filter((t): t is Track => t !== null))
}

async function resolveTencentNumericSongId(songMid: string): Promise<number | null> {
  if (/^\d+$/.test(songMid)) return Number(songMid)
  const cached = qqNumericIdCache.get(songMid)
  if (cached) return cached
  try {
    const data = await withTimeout(
      tencentAuth.tencentApiRequest<{ track_info?: { id?: number } }>({
        module: 'music.pf_song_detail_svr',
        method: 'get_song_detail_yqq',
        param: { song_mid: songMid, song_type: 0 },
      }),
      6_000,
    )
    const id = data?.track_info?.id
    if (typeof id === 'number' && id > 0) {
      qqNumericIdCache.set(songMid, id)
      return id
    }
    return null
  } catch {
    return null
  }
}

async function fetchTencentSimilar(songMid: string): Promise<Track[]> {
  const numericId = await resolveTencentNumericSongId(songMid)
  if (!numericId) return []
  const data = await withTimeout(
    tencentAuth.tencentApiRequest<{ vecSong?: Array<{ track?: Record<string, unknown> }> }>({
      module: 'music.recommend.TrackRelationServer',
      method: 'GetSimilarSongs',
      param: { songid: numericId },
    }),
    8_000,
  )
  const list = Array.isArray(data?.vecSong) ? data.vecSong : []
  return dedupeTracks(list.map((item) => mapTencentTrack(item)).filter((t): t is Track => t !== null))
}

/** QQ 音乐原生多种子雷达推荐：一次请求喂入房间历史里最多 30 首 QQ 歌曲 ID */
async function fetchTencentMultiSeedRadar(songIds: number[], page = 1): Promise<Track[]> {
  const ids = [...new Set(songIds.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 30)
  if (ids.length === 0) return []
  const data = await withTimeout(
    tencentAuth.tencentApiRequest<{ VecSongs?: Array<Record<string, unknown>> }>({
      module: 'music.recommend.TrackRelationServer',
      method: 'GetRadarSong',
      param: {
        Page: page,
        ReqType: 0,
        FavSongs: ids,
        EntranceSongs: ids.slice(0, 10),
      },
    }),
    8_000,
  )
  const list = Array.isArray(data?.VecSongs) ? data.VecSongs : []
  return dedupeTracks(list.map((item) => mapTencentTrack(item)).filter((t): t is Track => t !== null))
}

async function fetchYouTubeSimilar(videoId: string): Promise<Track[]> {
  const entries = await withTimeout(youtube.getUpNextTracks(videoId, 12), YOUTUBE_SIMILAR_TIMEOUT_MS)
  return dedupeTracks(entries.map(mapYouTubeTrack))
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\-_·•()（）[\]【】《》「」"'’`.,!?，。！？]/g, '')
    .trim()
}

function normalizeTrackSignature(title: string, artist?: string): string {
  const t = normalizeTitleKey(title)
  const a = artist ? normalizeTitleKey(artist) : ''
  return a ? `${t}::${a}` : t
}

/**
 * 从长历史中均匀抽样最多 `limit` 个未缓存种子，兼顾首尾跨度与歌手多样性
 * （不会只盯着最后 3 首，也不会被单一歌手刷屏）。
 */
function pickSpreadSeeds(seeds: SimilarSeedTrack[], limit: number): SimilarSeedTrack[] {
  if (seeds.length <= limit) return seeds
  const picked: SimilarSeedTrack[] = []
  const usedIdx = new Set<number>()
  const artistCount = new Map<string, number>()

  // 先按均匀步长遍历，优先挑不同歌手
  const step = seeds.length / limit
  for (let slot = 0; slot < limit; slot++) {
    const idx = Math.min(seeds.length - 1, Math.floor(slot * step))
    const seed = seeds[idx]!
    const artistKey = seed.artist ? normalizeTitleKey(seed.artist) : ''
    if (!usedIdx.has(idx) && (!artistKey || (artistCount.get(artistKey) ?? 0) < 2)) {
      usedIdx.add(idx)
      picked.push(seed)
      if (artistKey) artistCount.set(artistKey, (artistCount.get(artistKey) ?? 0) + 1)
    }
  }
  // 还有空位则按顺序补齐
  for (let i = 0; i < seeds.length && picked.length < limit; i++) {
    if (usedIdx.has(i)) continue
    usedIdx.add(i)
    picked.push(seeds[i]!)
  }
  return picked
}

interface ScoredCandidate {
  track: Track
  score: number
  hitSeeds: number
  bestSeedRank: number
}

/**
 * 基于协同共现（多首历史曲目同时指向同一首歌）+ 歌手画像亲和度 + 平台均衡 + 歌手多样性封顶进行排序合并。
 */
function rankAndMergeSimilarCandidates(params: {
  batches: Array<{ target: SimilarTargetSource; seedIndex: number; totalSeeds: number; tracks: Track[] }>
  excludedSourceKeys: Set<string>
  excludedTitleKeys: Set<string>
  historyArtistCounts: Map<string, number>
  jitter: boolean
  maxTotal?: number
}): Track[] {
  const { batches, excludedSourceKeys, excludedTitleKeys, historyArtistCounts, jitter, maxTotal = 36 } = params
  const bySignature = new Map<string, ScoredCandidate>()

  for (const batch of batches) {
    // 越靠前（越新）的种子权重略高，但老历史曲目同样保持 0.7 以上权重，确保“全部听过”真正生效
    const recencyWeight = 0.7 + 0.3 * (1 - batch.seedIndex / Math.max(1, batch.totalSeeds))

    batch.tracks.forEach((track, pos) => {
      const srcKey = `${track.source}:${track.sourceId}`
      if (excludedSourceKeys.has(srcKey)) return
      const titleKey = normalizeTitleKey(track.title)
      if (titleKey && excludedTitleKeys.has(titleKey)) return

      const sig = normalizeTrackSignature(track.title, track.artist[0]) || srcKey
      const positionBonus = Math.max(0.1, 1 - pos * 0.06)
      const deltaScore = recencyWeight * (0.85 + 0.35 * positionBonus)

      const existing = bySignature.get(sig)
      if (existing) {
        existing.score += deltaScore
        existing.hitSeeds += 1
        existing.bestSeedRank = Math.min(existing.bestSeedRank, pos)
        // 跨平台同曲去重时，优先保留非 VIP 版本
        if (existing.track.vip && !track.vip) {
          existing.track = track
        }
      } else {
        const primaryArtistKey = track.artist[0] ? normalizeTitleKey(track.artist[0]) : ''
        const artistFreq = primaryArtistKey ? (historyArtistCounts.get(primaryArtistKey) ?? 0) : 0
        // 房间完整听歌历史中反复出现过的歌手给予温和画像加权（封顶 +0.45，避免垄断）
        const artistAffinity = Math.min(0.45, artistFreq * 0.15)
        const noise = jitter ? Math.random() * 0.45 : 0
        bySignature.set(sig, {
          track,
          score: deltaScore + artistAffinity + noise,
          hitSeeds: 1,
          bestSeedRank: pos,
        })
      }
    })
  }

  // 按平台分组各自按综合分降序，再做平台轮转 + 单歌手数量上限（防止单一平台或单一歌手占满列表）
  const perSourceQueues = new Map<TrackSource, ScoredCandidate[]>()
  for (const cand of bySignature.values()) {
    // 共现命中多颗种子额外加权，使符合整体听歌氛围的歌自然排到前面
    cand.score += Math.max(0, cand.hitSeeds - 1) * 0.6
    const list = perSourceQueues.get(cand.track.source) ?? []
    list.push(cand)
    perSourceQueues.set(cand.track.source, list)
  }
  for (const list of perSourceQueues.values()) {
    list.sort((a, b) => b.score - a.score || a.bestSeedRank - b.bestSeedRank)
  }

  const orderedSources = Array.from(perSourceQueues.keys()).sort((a, b) => {
    const topA = perSourceQueues.get(a)?.[0]?.score ?? 0
    const topB = perSourceQueues.get(b)?.[0]?.score ?? 0
    return topB - topA
  })
  const cursors = new Map<TrackSource, number>(orderedSources.map((s) => [s, 0]))
  const artistUsed = new Map<string, number>()
  const picked: Track[] = []
  const overflow: ScoredCandidate[] = []

  let progressed = true
  while (picked.length < maxTotal && progressed) {
    progressed = false
    for (const src of orderedSources) {
      if (picked.length >= maxTotal) break
      const queue = perSourceQueues.get(src)!
      let cur = cursors.get(src) ?? 0
      while (cur < queue.length) {
        const cand = queue[cur++]!
        const artistKey = cand.track.artist[0] ? normalizeTitleKey(cand.track.artist[0]) : ''
        if (artistKey && (artistUsed.get(artistKey) ?? 0) >= MAX_TRACKS_PER_ARTIST) {
          overflow.push(cand)
          continue
        }
        if (artistKey) artistUsed.set(artistKey, (artistUsed.get(artistKey) ?? 0) + 1)
        picked.push(cand.track)
        progressed = true
        break
      }
      cursors.set(src, cur)
    }
  }

  // 若过滤多样性后总首数还很少，从 overflow 补足一些
  if (picked.length < Math.min(12, maxTotal) && overflow.length > 0) {
    overflow.sort((a, b) => b.score - a.score)
    for (const cand of overflow) {
      if (picked.length >= maxTotal) break
      picked.push(cand.track)
    }
  }

  return picked
}

async function fetchSimilarForSeedOnTarget(
  seed: SimilarSeedTrack,
  target: SimilarTargetSource,
  neteaseCookie: string | null,
): Promise<{ tracks: Track[]; bridged: boolean }> {
  const seedCacheKey = `${seed.source}:${seed.sourceId}->${target}`
  const cached = seedSimilarCache.get(seedCacheKey)
  if (cached) return cached

  let res: { tracks: Track[]; bridged: boolean }

  // 1. 种子就在目标平台：直接原生查询
  if (seed.source === target) {
    if (target === 'netease') {
      res = { tracks: await fetchNeteaseSimilar(seed.sourceId, neteaseCookie), bridged: false }
    } else if (target === 'tencent') {
      res = { tracks: await fetchTencentSimilar(seed.sourceId), bridged: false }
    } else {
      res = { tracks: await fetchYouTubeSimilar(seed.sourceId), bridged: false }
    }
  } else {
    // 2. 跨平台桥接：按「歌名 歌手」轻搜目标平台取首位作为种子
    const keyword = [seed.title.trim(), seed.artist?.trim()].filter(Boolean).join(' ').trim()
    if (!keyword) return { tracks: [], bridged: false }

    const searchTimeout = target === 'youtube' ? YOUTUBE_SIMILAR_TIMEOUT_MS : 6_000
    const matches = await withTimeout(musicProvider.search(target, keyword, 3, 1), searchTimeout)
    const matched = matches[0]
    if (!matched) return { tracks: [], bridged: false }

    if (target === 'netease') {
      res = { tracks: await fetchNeteaseSimilar(matched.sourceId, neteaseCookie), bridged: true }
    } else if (target === 'tencent') {
      res = { tracks: await fetchTencentSimilar(matched.sourceId), bridged: true }
    } else {
      res = { tracks: await fetchYouTubeSimilar(matched.sourceId), bridged: true }
    }
  }

  if (res.tracks.length > 0) {
    seedSimilarCache.set(seedCacheKey, res)
  }
  return res
}

export async function getSimilarTracks(params: {
  seeds: SimilarSeedTrack[]
  targets?: SimilarTargetSource[]
  excludeTracks?: Array<{ source: TrackSource; sourceId: string; title?: string }>
  neteaseCookie?: string | null
  refresh?: boolean
}): Promise<SimilarTracksResult> {
  // 去重保留所有历史种子（不强行截断为 3 首）
  const dedupedSeeds: SimilarSeedTrack[] = []
  const seenSeedKeys = new Set<string>()
  for (const s of params.seeds) {
    if (!s.sourceId || (!s.title && !s.sourceId)) continue
    const key = `${s.source}:${s.sourceId}`
    if (seenSeedKeys.has(key)) continue
    seenSeedKeys.add(key)
    dedupedSeeds.push(s)
  }

  const targets: SimilarTargetSource[] =
    params.targets && params.targets.length > 0 ? params.targets : [...DEFAULT_SIMILAR_TARGETS]

  if (dedupedSeeds.length === 0) {
    return { source: 'netease', sources: [], seedTitle: '', seedTitles: [], totalSeeds: 0, tracks: [] }
  }

  const totalSeeds = dedupedSeeds.length
  const seedTitles = dedupedSeeds.slice(0, 5).map((s) => s.title.trim() || s.sourceId)
  const primarySeed = dedupedSeeds[0]!

  // 缓存 key 基于全部种子哈希 + 目标平台
  const seedsDigest = createHash('sha1')
    .update(dedupedSeeds.map((s) => `${s.source}:${s.sourceId}`).join('|'))
    .digest('hex')
    .slice(0, 16)
  const cacheKey = `${seedsDigest}@${targets.join(',')}`
  if (!params.refresh) {
    const cached = similarCache.get(cacheKey)
    if (cached) return cached
  }

  // 全历史歌手频次画像（覆盖全部 1..200 首历史曲目）
  const historyArtistCounts = new Map<string, number>()
  for (const s of dedupedSeeds) {
    if (!s.artist) continue
    const ak = normalizeTitleKey(s.artist)
    if (ak) historyArtistCounts.set(ak, (historyArtistCounts.get(ak) ?? 0) + 1)
  }

  // 任务编排：
  // 1) 所有已经命中单曲缓存的历史种子 → 全部 0ms 直接参与计分（无上限！）
  // 2) 未命中缓存的原生种子 → 均匀覆盖全历史，单次最多新拉 12 首（受 p-limit(6) 并发保护）
  // 3) 未命中缓存的跨平台桥接种子 → 均匀覆盖全历史，单次最多新拉 6 首（YT 桥接最多 2 首）
  const seedIndexByKey = new Map<string, number>(dedupedSeeds.map((s, idx) => [`${s.source}:${s.sourceId}`, idx]))
  const batches: Array<{ target: SimilarTargetSource; seedIndex: number; totalSeeds: number; tracks: Track[] }> = []
  const contributingSources = new Set<DiscoverSource>()
  let crossSourceSeed = false

  const uncachedNativeByTarget = new Map<SimilarTargetSource, SimilarSeedTrack[]>()
  const uncachedBridgedByTarget = new Map<SimilarTargetSource, SimilarSeedTrack[]>()

  for (const seed of dedupedSeeds) {
    const seedIndex = seedIndexByKey.get(`${seed.source}:${seed.sourceId}`) ?? 0
    for (const target of targets) {
      const cacheHit = seedSimilarCache.get(`${seed.source}:${seed.sourceId}->${target}`)
      if (cacheHit) {
        if (cacheHit.tracks.length > 0) {
          batches.push({ target, seedIndex, totalSeeds, tracks: cacheHit.tracks })
          contributingSources.add(target)
          if (cacheHit.bridged) crossSourceSeed = true
        }
        continue
      }
      if (seed.source === target) {
        const list = uncachedNativeByTarget.get(target) ?? []
        list.push(seed)
        uncachedNativeByTarget.set(target, list)
      } else {
        const list = uncachedBridgedByTarget.get(target) ?? []
        list.push(seed)
        uncachedBridgedByTarget.set(target, list)
      }
    }
  }

  // 把未缓存的原生种子合在一起按均匀抽样选出本轮要新拉取的配额
  const allUncachedNative = Array.from(uncachedNativeByTarget.entries()).flatMap(([target, list]) =>
    list.map((seed) => ({ seed, target })),
  )
  const selectedNativeSeeds = pickSpreadSeeds(
    allUncachedNative.map((x) => x.seed),
    MAX_UNCACHED_NATIVE_SEEDS_PER_REQ,
  )
  const selectedNativeSet = new Set(selectedNativeSeeds.map((s) => `${s.source}:${s.sourceId}`))

  const limit = pLimit(6)
  const pendingJobs: Array<Promise<void>> = []

  // 原生未缓存任务
  for (const { seed, target } of allUncachedNative) {
    if (!selectedNativeSet.has(`${seed.source}:${seed.sourceId}`)) continue
    const seedIndex = seedIndexByKey.get(`${seed.source}:${seed.sourceId}`) ?? 0
    pendingJobs.push(
      limit(async () => {
        try {
          const res = await fetchSimilarForSeedOnTarget(seed, target, params.neteaseCookie ?? null)
          if (res.tracks.length > 0) {
            batches.push({ target, seedIndex, totalSeeds, tracks: res.tracks })
            contributingSources.add(target)
          }
        } catch (err) {
          logger.warn('Similar native job failed', {
            seed: `${seed.source}:${seed.sourceId}`,
            target,
            error: String(err).slice(0, 140),
          })
        }
      }),
    )
  }

  // 跨平台桥接未缓存任务（均匀覆盖全历史，YouTube 限制最多 2 颗避免慢查）
  let remainingBridgeQuota = MAX_UNCACHED_BRIDGED_SEEDS_PER_REQ
  for (const target of targets) {
    const candidates = uncachedBridgedByTarget.get(target) ?? []
    if (candidates.length === 0 || remainingBridgeQuota <= 0) continue
    const perTargetCap = target === 'youtube' ? Math.min(2, remainingBridgeQuota) : Math.min(3, remainingBridgeQuota)
    const chosen = pickSpreadSeeds(candidates, perTargetCap)
    remainingBridgeQuota -= chosen.length

    for (const seed of chosen) {
      const seedIndex = seedIndexByKey.get(`${seed.source}:${seed.sourceId}`) ?? 0
      pendingJobs.push(
        limit(async () => {
          try {
            const res = await fetchSimilarForSeedOnTarget(seed, target, params.neteaseCookie ?? null)
            if (res.tracks.length > 0) {
              batches.push({ target, seedIndex, totalSeeds, tracks: res.tracks })
              contributingSources.add(target)
              if (res.bridged) crossSourceSeed = true
            }
          } catch (err) {
            logger.warn('Similar bridge job failed', {
              seed: `${seed.source}:${seed.sourceId}`,
              target,
              error: String(err).slice(0, 140),
            })
          }
        }),
      )
    }
  }

  // QQ 音乐原生多种子雷达：历史里有 >= 2 首 QQ 曲目时，额外发 1 次多曲雷达聚合全历史 QQ 口味
  if (targets.includes('tencent')) {
    const qqSeeds = dedupedSeeds.filter((s) => s.source === 'tencent')
    if (qqSeeds.length >= 2) {
      pendingJobs.push(
        limit(async () => {
          try {
            const sampledQq = pickSpreadSeeds(qqSeeds, 15)
            const numericIds = (
              await Promise.all(sampledQq.map((s) => resolveTencentNumericSongId(s.sourceId)))
            ).filter((id): id is number => id !== null)
            if (numericIds.length >= 2) {
              const radarTracks = await fetchTencentMultiSeedRadar(numericIds, params.refresh ? 2 : 1)
              if (radarTracks.length > 0) {
                batches.push({ target: 'tencent', seedIndex: 0, totalSeeds, tracks: radarTracks })
                contributingSources.add('tencent')
              }
            }
          } catch (err) {
            logger.warn('QQ multi-seed radar failed', { error: String(err).slice(0, 140) })
          }
        }),
      )
    }
  }

  await Promise.all(pendingJobs)

  const excludedSourceKeys = new Set<string>()
  const excludedTitleKeys = new Set<string>()
  for (const s of dedupedSeeds) {
    excludedSourceKeys.add(`${s.source}:${s.sourceId}`)
    if (s.title) excludedTitleKeys.add(normalizeTitleKey(s.title))
  }
  for (const ex of params.excludeTracks ?? []) {
    excludedSourceKeys.add(`${ex.source}:${ex.sourceId}`)
    if (ex.title) excludedTitleKeys.add(normalizeTitleKey(ex.title))
  }

  const tracks = rankAndMergeSimilarCandidates({
    batches,
    excludedSourceKeys,
    excludedTitleKeys,
    historyArtistCounts,
    jitter: Boolean(params.refresh),
    maxTotal: 36,
  })
  const sources = Array.from(contributingSources)
  const primarySource: DiscoverSource =
    sources[0] ??
    (primarySeed.source === 'netease' ||
    primarySeed.source === 'tencent' ||
    primarySeed.source === 'kugou' ||
    primarySeed.source === 'youtube'
      ? primarySeed.source
      : 'netease')

  const result: SimilarTracksResult = {
    source: primarySource,
    sources,
    seedTitle: seedTitles[0] ?? '',
    seedTitles,
    totalSeeds,
    tracks,
    ...(crossSourceSeed ? { crossSourceSeed: true } : {}),
  }

  if (tracks.length > 0 && !params.refresh) {
    similarCache.set(cacheKey, result)
  }
  return result
}
