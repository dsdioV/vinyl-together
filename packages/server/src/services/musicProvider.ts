import Meting from '@meting/core'
import { get as kugouLrcGet, Format } from '@s4p/kugou-lrc'
import type { KrcInfo } from '@s4p/kugou-lrc'
import {
  LIMITS,
  qqMediaMidSchema,
  type DefaultQueueTrackRef,
  type LyricQuerySource,
  type MusicSource,
  type Track,
} from '@music-together/shared'
import { createHash } from 'node:crypto'
import { LRUCache } from 'lru-cache'
import { customAlphabet, nanoid } from 'nanoid'
import pLimit from 'p-limit'
import ncmApi from '@neteasecloudmusicapienhanced/api'
import * as kugouAuth from './kugouAuthService.js'
import * as tencentAuth from './tencentAuthService.js'
import { isKugouShortCode, KugouShortCodeError, resolveKugouShortCode } from './kugouShortCodeService.js'
import * as youtube from './youtubeService.js'
import * as lrclib from './lrclibService.js'
import { logger } from '../utils/logger.js'
import { ensureNeteaseApiReady } from './neteaseApiBootstrap.js'

/** AMLL LyricLine 格式（与 @applemusic-like-lyrics/core 一致，避免引入 client 依赖） */
export interface AmllLyricLine {
  words: Array<{ word: string; startTime: number; endTime: number; romanWord: string; obscene: boolean }>
  translatedLyric: string
  romanLyric: string
  startTime: number
  endTime: number
  isBG: boolean
  isDuet: boolean
}

export interface LyricResult {
  lyric: string
  tlyric: string
  romalrc: string
  yrc: string
  wordByWord?: AmllLyricLine[]
}

/** 将 KRC 解析结果转为 AMLL LyricLine 格式 */
function krcToAmllLines(krcInfo: KrcInfo): AmllLyricLine[] {
  if (!krcInfo.items?.length) return []
  return krcInfo.items.map((line) => {
    if (!line.length) {
      return {
        words: [],
        translatedLyric: '',
        romanLyric: '',
        startTime: 0,
        endTime: 0,
        isBG: false,
        isDuet: false,
      }
    }
    const words = line.map((w) => ({
      word: w.word,
      startTime: Math.round(w.offset * 1000),
      endTime: Math.round((w.offset + w.duration) * 1000),
      romanWord: '',
      obscene: false,
    }))
    const first = words[0]!
    const last = words[words.length - 1]!
    return {
      words,
      translatedLyric: '',
      romanLyric: '',
      startTime: first.startTime,
      endTime: last.endTime,
      isBG: false,
      isDuet: false,
    }
  })
}

// ---------------------------------------------------------------------------
// Meting instance type (library has no TS declarations)
// ---------------------------------------------------------------------------
type MetingInstance = InstanceType<typeof Meting>

/** Parsed JSON from Meting API responses */
type MetingJson = Record<string, unknown>

/** Loosely typed ncmApi response (the library has no TS declarations). */
interface NcmApiResponse {
  body?: {
    code?: number
    songs?: Record<string, unknown>[]
    playlist?: Record<string, unknown>[]
    [key: string]: unknown
  }
  [key: string]: unknown
}

/** Tencent 新版搜索 API 响应结构 */
interface TencentSearchResponse {
  code: number
  'music.search.SearchCgiService.DoSearchForQQMusicDesktop': {
    code: number
    data: {
      body: {
        song: {
          list: TencentSearchSong[]
        }
      }
      meta: {
        curpage: number
        perpage: number
        sum: number
        nextpage: number
      }
    }
  }
}

/** Tencent 搜索结果单曲结构 */
interface TencentSearchSong {
  id: number
  mid: string
  name: string
  title?: string
  interval: number
  singer: Array<{ id: number; mid: string; name: string }>
  album?: {
    id: number
    mid: string
    name: string
    title?: string
    pmid?: string
  }
  file?: {
    media_mid?: string
    size_128mp3?: number
    size_320mp3?: number
    size_flac?: number
  }
  pay?: TencentPayInfo
  action?: TencentActionInfo
}

/**
 * QQ 音乐的 pay 段。注意：这些字段描述的是「当前请求地区/账号的购买与下载权利」，
 * 并不等价于「播放是否需要 VIP」，且海外 IP（香港服务器）会整体返回 0。
 */
interface TencentPayInfo {
  pay_down?: number
  pay_month?: number
  pay_play?: number
  price_track?: number
}

/** QQ 音乐的 action 段。icons 是客户端角标位掩码（bit1 = VIP/付费角标）。 */
interface TencentActionInfo {
  icons?: number
  msgpay?: number
}

/** bilibili 搜索响应（x/web-interface/search/type，search_type=video） */
interface BilibiliSearchItem {
  bvid?: string
  aid?: number
  cid?: number
  title?: string
  author?: string
  pic?: string
  duration?: string | number
}

interface BilibiliSearchResponse {
  code: number
  data?: {
    result?: BilibiliSearchItem[]
    numResults?: number
  }
}

/**
 * bilibili pagelist 响应（x/player/pagelist）。
 * 该接口在香港等海外 IP 下仍返回 200 且含 cid，是 cid 的主来源；
 * 而 x/web-interface/view 在同样网络下会返回 412 反爬 HTML。
 */
interface BilibiliPageListItem {
  cid?: number
  page?: number
  part?: string
}

interface BilibiliPageListResponse {
  code: number
  data?: BilibiliPageListItem[]
}

/** bilibili view 接口响应（x/web-interface/view，海外 IP 可能 412） */
interface BilibiliViewData {
  bvid?: string
  aid?: number
  cid?: number
  title?: string
  pic?: string
  duration?: number
  owner?: { name?: string }
}

interface BilibiliViewResponse {
  code: number
  data?: BilibiliViewData
}

/** bilibili playurl 响应（x/player/playurl，fnval=16 返回 DASH） */
interface BilibiliDashAudio {
  baseUrl?: string
  backupUrl?: string[]
  bandwidth?: number
}

interface BilibiliPlayUrlResponse {
  code: number
  data?: {
    dash?: { audio?: BilibiliDashAudio[] }
    durl?: Array<{ url?: string }>
  }
}

const BILIBILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/89.0.4389.90 Safari/537.36 Edg/89.0.774.63'

/** 去掉 bilibili 搜索高亮的 <em> 标签并解码常见 HTML 实体。 */
function cleanBilibiliHtml(input: string): string {
  return input
    .replace(/<em[^>]*>/g, '')
    .replace(/<\/em>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim()
}

/** 统一 bilibili 封面为 https URL（接口常返回 //i0.hdslb.com/...）。 */
function normalizeBilibiliCover(raw: string | undefined): string {
  if (!raw) return ''
  if (raw.startsWith('//')) return `https:${raw}`
  if (raw.startsWith('http://')) return raw.replace(/^http:\/\//, 'https://')
  return raw
}

/** bilibili 时长支持 "MM:SS" 字符串与秒数。 */
function bilibiliDurationToSeconds(duration: string | number | undefined): number {
  if (typeof duration === 'number') return Number.isFinite(duration) ? Math.max(0, Math.floor(duration)) : 0
  if (typeof duration === 'string') {
    const parts = duration.split(':').map((part) => Number(part))
    if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) return 0
    return parts.reduce((total, part) => total * 60 + part, 0)
  }
  return 0
}

/** bvid / av 号 → view / pagelist / playurl 查询参数。 */
function bilibiliIdParams(input: string): URLSearchParams {
  const trimmed = input.trim()
  if (/^(?:av)?\d+$/i.test(trimmed)) {
    return new URLSearchParams({ aid: trimmed.replace(/^av/i, '') })
  }
  return new URLSearchParams({ bvid: trimmed })
}

/** 无 view 元数据时从入参推导 sourceId：纯数字/av 号统一成 `avN`，其余原样。 */
function bilibiliSourceIdFallback(input: string): string {
  const trimmed = input.trim()
  if (/^(?:av)?\d+$/i.test(trimmed)) return `av${trimmed.replace(/^av/i, '')}`
  return trimmed
}

/**
 * 请求 bilibili Web 接口并安全解析 JSON。
 *
 * bilibili 的反爬会对海外 IP（实测香港服务器）返回 **HTTP 412 + HTML 验证码页**，
 * 此时 `res.json()` 会抛 `SyntaxError: Unexpected token '<'`。原来的实现让这个异常
 * 冒泡，直接导致 `无法获取 bilibili 视频 cid` 而整首歌不可播，因此这里统一：
 * 先判 `res.ok` 与 `content-type`，任何失败（含 JSON 解析异常）都降级为 `null`，
 * 由调用方决定 fallback，绝不抛异常。
 */
async function fetchBilibiliJson<T>(
  url: string,
  label: string,
  headers: Record<string, string> = {},
): Promise<T | null> {
  let settled = false
  // 先把请求包成"永不 reject"的 promise：超时后上游仍可能 reject（连接重置等），
  // 不兜住会产生未处理的 promise rejection。
  const request = (async () => {
    const res = await fetch(url, {
      headers: {
        'User-Agent': BILIBILI_UA,
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.bilibili.com/',
        ...headers,
      },
    })
    if (!res.ok) {
      logger.warn(`bilibili ${label} http ${res.status}: ${url}`)
      return null
    }
    const contentType = res.headers?.get?.('content-type') ?? ''
    if (contentType && !contentType.includes('json')) {
      logger.warn(`bilibili ${label} non-JSON content-type (${contentType}): ${url}`)
      return null
    }
    return (await res.json()) as T
  })()
    .catch((err: unknown) => {
      logger.warn(`bilibili ${label} failed: ${url} ${err instanceof Error ? err.message : String(err)}`)
      return null
    })
    .finally(() => {
      settled = true
    })

  const response = await withTimeout(request)
  if (!settled) logger.warn(`bilibili ${label} timeout: ${url}`)
  return response
}

// ---------------------------------------------------------------------------
// bandcamp（无需登录；搜索/详情走 Web 端点，流 URL 播放时从页面现取）
// ---------------------------------------------------------------------------

/**
 * 固定非浏览器 UA。Bandcamp 的反爬（Client Challenge）针对"自称浏览器但指纹
 * 不符"的请求；非浏览器 UA 实测可稳定通过（2026-08 验证）。
 */
export const BANDCAMP_UA = 'VinylTogether/1.0 (+https://github.com/dsdiov/vinyl-together)'

const BANDCAMP_SEARCH_API = 'https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic'

interface BandcampSearchItem {
  type?: string
  id?: number
  name?: string
  band_name?: string | null
  album_name?: string | null
  item_url_path?: string
  /** 旧格式 img 字段已失效，封面一律由 art_id 构造。 */
  art_id?: number | null
  img?: string | null
}

interface BandcampSearchResponse {
  auto?: { results?: BandcampSearchItem[] }
}

interface BandcampTrackInfo {
  id?: number
  title?: string
  /** 秒（浮点）。 */
  duration?: number
  /** 相对路径（如 /track/slug），缺失时以「专辑页#trackId」形态兜底。 */
  title_link?: string | null
  file?: Record<string, string> | null
  lyrics?: string | null
}

interface BandcampTralbum {
  item_type?: string
  artist?: string
  title?: string
  art_id?: number | null
  trackinfo?: BandcampTrackInfo[]
}

type BandcampPageResult = { kind: 'ok'; html: string } | { kind: 'challenge' } | { kind: 'unavailable' }

/** 反爬挑战页特征（F5/Shape 类 JS 挑战，约 3KB 固定模板）。 */
function isBandcampChallenge(body: string): boolean {
  return body.includes('_fs-ch-') || body.includes('Client Challenge')
}

/** 补全 bandcamp 页面 URL 协议（搜索结果为完整 URL，用户输入可能省略 scheme）。 */
function normalizeBandcampPageUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^https:\/\//i.test(trimmed)) return trimmed
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, 'https://')
  return `https://${trimmed}`
}

function decodeBandcampText(input: string | null | undefined): string {
  if (!input) return ''
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim()
}

/** 从专辑/单曲页 HTML 提取 data-tralbum JSON（属性值经 HTML 转义）。 */
function parseBandcampTralbum(html: string): BandcampTralbum | null {
  const match = html.match(/data-tralbum="([^"]*)"/)
  if (!match?.[1]) return null
  try {
    return JSON.parse(decodeBandcampText(match[1])) as BandcampTralbum
  } catch {
    return null
  }
}

/**
 * tralbum 的 art_id → 封面 CDN URL。注意必须带 `a` 前缀（og:image 同款格式）；
 * 搜索接口返回的 img 字段是失效的旧格式（无前缀、补零），不能直接使用。
 */
function bandcampArtUrl(artId: number | null | undefined): string {
  if (!artId || artId <= 0) return ''
  return `https://f4.bcbits.com/img/a${artId}_10.jpg`
}

/** 流地址可能是协议相对形式（//t4.bcbits.com/...）。 */
function normalizeBandcampStreamUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  if (raw.startsWith('//')) return `https:${raw}`
  return normalizeStreamUrl(raw)
}

/** External API timeout (ms) */
const API_TIMEOUT_MS = 15_000
/** QQ 音乐 CDN fallback：vkey 响应未携带 sip 时使用。 */
const TENCENT_STREAM_FALLBACK_DOMAIN = 'https://isure.stream.qqmusic.qq.com/'
/** Independent safety ceiling for ordinary full-playlist fetches. */
const PLAYLIST_FETCH_HARD_MAX_TRACKS = 100_000
/** Leave headroom beyond one maximum-size playlist so unrelated tracks remain cached. */
const TRACK_REGISTRY_MAX_TRACKS = 16_384

/**
 * 中继 JSONP 回调名后缀使用的字符集。
 *
 * 必须**同时**满足两个约束，否则中继请求会被客户端直接拒绝：
 * 1. 是合法的 JS 标识符字符 —— 回调名会被注入为 `<script>` 里的函数声明，
 *    因此 `-` 之类字符非法（`nanoid()` 默认字母表含 `-`，实测约 15% 的 10 字符
 *    ID 会命中，导致这些中继请求以 `invalid callback` 失败）；
 * 2. 满足客户端白名单 `^[A-Za-z0-9_]+$`（`useMusicRelay.ts`）。
 */
const RELAY_CALLBACK_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

class PlaylistPaginationError extends Error {
  constructor(source: MusicSource, playlistId: string, page: number) {
    super(`Playlist pagination repeated page ${page}: ${source}/${playlistId}`)
    this.name = 'PlaylistPaginationError'
  }
}

function fingerprintPlaylistPage(songs: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(songs)).digest('hex')
}

/** Race a promise against a timeout. Returns null on timeout. */
async function withTimeout<T>(promise: Promise<T>, ms = API_TIMEOUT_MS): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// Path to song list in raw (non-formatted) API response per platform
const SEARCH_PATHS: Record<MusicSource, string> = {
  netease: 'result.songs',
  tencent: 'data.song.list',
  kugou: 'data.info',
  bilibili: '',
  bandcamp: '',
  youtube: '',
}

// Path to song list in raw playlist API response per platform
const PLAYLIST_PATHS: Record<MusicSource, string> = {
  netease: 'playlist.tracks', // Not used (Netease uses ncmApi)
  tencent: 'data.cdlist.0.songlist', // JS arrays support string numeric index
  kugou: 'data.info',
  bilibili: '',
  bandcamp: '',
  youtube: '',
}

// ---------------------------------------------------------------------------
// Cache TTL constants
// ---------------------------------------------------------------------------
const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000

export class PlaylistSearchLimitError extends Error {
  readonly code = 'PLAYLIST_TRACK_LIMIT_EXCEEDED'
  readonly maxTracks = LIMITS.PLAYLIST_SEARCH_MAX_TRACKS

  constructor(readonly actualTracks?: number) {
    super(
      actualTracks === undefined
        ? `歌单超过支持上限 ${LIMITS.PLAYLIST_SEARCH_MAX_TRACKS} 首`
        : `歌单包含 ${actualTracks} 首歌曲，超过支持上限 ${LIMITS.PLAYLIST_SEARCH_MAX_TRACKS} 首`,
    )
    this.name = 'PlaylistSearchLimitError'
  }
}

export class SearchUpstreamError extends Error {
  readonly code = 'SEARCH_UPSTREAM_FAILED'

  constructor(
    readonly source: MusicSource,
    message: string,
  ) {
    super(message)
    this.name = 'SearchUpstreamError'
  }
}

export interface SearchOptions {
  /** 为 true 时，所有上游搜索通道均失败或超时时抛出 SearchUpstreamError，而非静默返回空数组。 */
  throwOnUpstreamFailure?: boolean
}

const SEARCH_SOURCE_LABEL: Record<MusicSource, string> = {
  netease: '网易云音乐',
  tencent: 'QQ 音乐',
  kugou: '酷狗音乐',
  bilibili: 'Bilibili',
  bandcamp: 'Bandcamp',
  youtube: 'YouTube',
}

type TencentSearchAttempt<T> = { ok: true; items: T[] } | { ok: false }

// ---------------------------------------------------------------------------
// TrackMeta — Track without per-instance fields (id, requestedBy)
// ---------------------------------------------------------------------------
type TrackMeta = Omit<Track, 'id' | 'requestedBy'> & {
  /** Ref restoration may seed only mediaMid; such entries must not satisfy full track lookups. */
  refOnly?: true
}

/** Why a stream URL lookup failed (or partially degraded). */
export type StreamUrlFailureReason = 'login_required' | 'vip_or_copyright' | 'upstream_failed' | 'timeout'

export interface StreamUrlResult {
  url: string | null
  /** bilibili DASH 备用 CDN 地址（主 CDN 不可用时客户端兜底）。 */
  backupUrl?: string
  reason?: StreamUrlFailureReason
  /** Human-readable detail for logs / optional UI. */
  detail?: string
  usedAnonymousCookie?: boolean
  level?: string
}

/** Map room audio quality to Netease song_url_v1 level candidates (high → low). */
export function neteaseLevelsForBitrate(bitrate: number): string[] {
  if (bitrate >= 999) return ['lossless', 'exhigh', 'standard']
  // 192/320 both map to exhigh first; song_url_v1 has no dedicated 192 tier.
  if (bitrate >= 192) return ['exhigh', 'standard']
  return ['standard']
}

/**
 * 网易云「声明客户端 IP」恢复通道默认使用的大陆 IP。
 *
 * 背景（2026-09 生产实测，香港内核无法直连播放）：网易云按**请求来源 IP** 判权。
 * 香港 IP 下 `song_url_v1` 对几乎所有歌曲返回 `entry.code=404`（实测样本 10 首仅 1 首成功），
 * 而 `@neteasecloudmusicapienhanced/api` 官方支持的 `realIP` 参数会把它写成真实的
 * `X-Real-IP` / `X-Forwarded-For` 请求头（`util/request.js:204-210`），让上游按大陆 IP 判权。
 * 同一香港内核、同一 cookie，仅把客户端 IP 声明为大陆地址后：10/10 成功、每首 ≈200-350ms、
 * 返回的 url 在香港实测 `Range` 拉流 HTTP 206。
 *
 * 为什么不是 `randomCNIP` / `ENABLE_RANDOM_CN_IP`：那两个开关只在 `server.js` 的 HTTP 路由层
 * 被消费（`server.js:310-321` 读 `global.cnIp`），嵌入式调用（本项目）的入口 `main.js` 直接
 * 调 `util/request.js`，后者只认 `options.realIP || options.ip`。实测两者出站请求里
 * **完全没有** `X-Real-IP` 头，返回 404 —— 与不加参数完全一致。
 *
 * 反向对照（证明是「大陆 IP 身份」而非「多带了一个头」在起作用）：
 * `realIP='8.8.8.8'`（境外）与 `realIP=<香港本机出口>` 都正确发出请求头，但依然 404。
 */
export const NETEASE_REAL_IP_FALLBACK = '116.25.146.177'

/**
 * 解灰（unblock）通道的独立超时预算。
 *
 * `song_url_match` / `song_url_v1({unblock:'true'})` 走的是第三方解灰服务
 * （bikonoo / byfuns / msls / qijieya / unm），这些模块**自身没有任何超时**：
 * 上游挂住时 promise 永不 settle。生产实测单个 unblock 调用可无限挂起，
 * 原有 `API_TIMEOUT_MS`(15s) × 3 次串行 = ≈46,500 ms 单曲耗时，
 * 期间 `playerService` 的按房间播放锁一直被持有 → 房间卡死。
 *
 * 因此解灰通道单独给一个远小的预算：解灰是「锦上添花」的兜底，海外拿不到就应快速放弃，
 * 而不是拖住房间。取值依据：大陆解灰成功时的典型耗时 < 3s，3s 足够覆盖正常情况，
 * 同时把单曲失败路径的确定性上界压到秒级。
 */
export const NETEASE_UNBLOCK_TIMEOUT_MS = 3_000

/** 解灰通道（song_url_match + 两次 unblock song_url_v1）共享的最坏总预算。 */
export const NETEASE_UNBLOCK_TOTAL_BUDGET_MS = 6_000

/**
 * 单曲网易云解析的**总**时间预算（含匿名 cookie、声明 IP 恢复、无 IP 兜底、解灰三条通道）。
 *
 * 只给每步设上限还不够：通道数 × 单步上限会叠乘（实测 3 次 unblock × 15s ≈ 46,500 ms）。
 * 因此所有慢步骤共享同一个 deadline，预算耗尽立即放弃并如实分类，单曲耗时因此有确定上界。
 * 取值依据：正常工作耗时实测 ≈200-350ms，8s 对正常路径是数量级余量；
 * 同时显著小于上游播放锁的 12s 预算，不再拖住房房间。
 */
export const NETEASE_TOTAL_BUDGET_MS = 8_000

/**
 * 匿名 cookie（register_anonimous）的独立上限。
 * 它只是 VIP/entitlement 的锦上添花（缺省用磁盘 anonymous_token 也能播免费曲），
 * 香港实测成功仅 ≈250-350ms，因此给一个小的上限快速失败，避免它吃掉总预算。
 */
export const NETEASE_ANON_COOKIE_TIMEOUT_MS = 3_000

/**
 * 递增式共享时间预算：多个串行慢 I/O 共享一个总预算，避免「次数 × 单次上限」叠乘。
 * 每次调用扣减已用时间，预算耗尽立即返回 0，调用方据此跳过剩余步骤。
 */
class TimeBudget {
  private deadline: number

  constructor(totalMs: number) {
    this.deadline = Date.now() + totalMs
  }

  /** 剩余毫秒数；已耗尽返回 0。 */
  remainingMs(): number {
    return Math.max(0, this.deadline - Date.now())
  }

  isExhausted(): boolean {
    return this.remainingMs() <= 0
  }
}

/** QQ 音乐文件类型：前缀 + 扩展名，文件名形如 M800<media_mid>.mp3。 */
interface TencentFileType {
  code: string
  ext: string
}

/**
 * QQ 音乐 `action.icons` 位掩码中的「VIP / 付费」角标位（1 << 1）。
 *
 * 为什么不能用 pay 段判断：
 * - `pay_month` / `pay_down` / `price_track` 描述的是月度会员、付费下载与单曲售价，
 *   大量可免费完整播放的歌同样带这些值（如《烟火》pay_month=1、pay_down=1、price_track=200），
 *   用它做 OR 判断会把免费歌误标为 VIP（5682 首样本中误报 1603 首，精确率仅 0.64）。
 * - `pay_play` 语义正确（=1 表示播放需要权限），但它跟随请求地区变化：香港服务器（生产环境）
 *   会把它连同整个 pay 段一起置 0。
 *
 * 采用 bit1 的原因：它是客户端角标位、随歌曲目录属性下发。在 5682 首境内样本上
 * `bit1` 对照 `pay_play` 只有 1 例误报、11 例漏报；香港视图 + 境内标注的 5587 首联合样本上
 * 误报 1、漏报 10（对照旧规则误报 647、漏报 1874）。
 *
 * 已知边界（2026-09 实测，勿轻易"优化"掉）：存在一类 VIP 歌，境内 `icons = 0x1400000`
 * （bit22|bit24，bit1 未置位），到香港视图会被改写成 `0x1080000`（bit19|bit24）——与一类
 * **真正免费**的歌（境内 `0x1000000`，仅 bit24）在香港视图中**退化成完全相同的值**，
 * 两者 entitlement 相关字段（icons/msgpay/msgid/alert/switch/pay/size_try/status）逐一相同，
 * 已用匿名 vkey 播放权限交叉验证过：前者 BLOCK（真 VIP）、后者 PLAY（真免费）。
 * 也就是说香港视图下这两类**不可区分**，任何规则只能二选一：漏报这类 VIP，或把它对应的
 * 免费歌误标 VIP。这里选择保守策略——不引入 `bit24`，避免重新引入用户报告过的"免费歌被标 VIP"
 * 缺陷；代价是香港视图漏报这类 VIP（约占 VIP 的 0.4%），由播放时的失败提示兜底。
 * 境内（本地开发）不受影响：这类歌 `pay_play=1`，兜底分支会捕获。
 */
const TENCENT_VIP_ICON_BIT = 1 << 1

/** 按 QQ 音乐的 action/pay 段判断单曲是否需要 VIP 才能播放。 */
export function tencentSongNeedsVip(song: { pay?: TencentPayInfo; action?: TencentActionInfo }): boolean {
  const icons = song.action?.icons
  if (typeof icons === 'number' && (icons & TENCENT_VIP_ICON_BIT) !== 0) return true
  return song.pay?.pay_play === 1
}

/**
 * Map room audio quality to QQ Music vkey filename candidates (high → low).
 * The vkey endpoint only grants a tier when the account/IP is allowed; higher
 * tiers usually need a logged-in cookie (e.g. M800 320kbps).
 */
export function tencentFileCandidatesForBitrate(bitrate: number): TencentFileType[] {
  if (bitrate >= 999) {
    return [
      { code: 'F000', ext: '.flac' },
      { code: 'M800', ext: '.mp3' },
      { code: 'C600', ext: '.m4a' },
      { code: 'M500', ext: '.mp3' },
    ]
  }
  if (bitrate >= 320) {
    return [
      { code: 'M800', ext: '.mp3' },
      { code: 'C600', ext: '.m4a' },
      { code: 'M500', ext: '.mp3' },
      { code: 'C400', ext: '.m4a' },
    ]
  }
  if (bitrate >= 192) {
    return [
      { code: 'C600', ext: '.m4a' },
      { code: 'M500', ext: '.mp3' },
      { code: 'C400', ext: '.m4a' },
    ]
  }
  return [
    { code: 'M500', ext: '.mp3' },
    { code: 'C400', ext: '.m4a' },
    { code: 'C200', ext: '.m4a' },
  ]
}

function normalizeStreamUrl(url: string | null | undefined): string | null {
  if (!url) return null
  return url.startsWith('http://') ? url.replace(/^http:\/\//, 'https://') : url
}

function cookieFromNcmResponse(res: { body?: any; cookie?: unknown } | null | undefined): string | null {
  if (!res) return null
  const bodyCookie = res.body?.cookie
  if (typeof bodyCookie === 'string' && bodyCookie.trim()) return bodyCookie.trim()
  if (Array.isArray(bodyCookie) && bodyCookie.length > 0) {
    return bodyCookie.map(String).join('; ')
  }
  const topCookie = res.cookie
  if (typeof topCookie === 'string' && topCookie.trim()) return topCookie.trim()
  if (Array.isArray(topCookie) && topCookie.length > 0) {
    return topCookie.map(String).join('; ')
  }
  return null
}

function classifyNeteaseStreamFailure(
  entry: Record<string, any> | undefined,
  hadUserCookie: boolean,
): StreamUrlFailureReason {
  if (!entry) return 'upstream_failed'
  const fee = Number(entry.fee ?? 0)
  const code = Number(entry.code ?? 0)
  const freeTrial = Boolean(entry.freeTrialInfo) && entry.freeTrialInfo !== 'null'
  // 404 from player/url often means region/account/source restriction rather than a missing track id.
  if (code === 404) return hadUserCookie ? 'vip_or_copyright' : 'login_required'
  if (!hadUserCookie && (fee === 1 || fee === 4 || freeTrial || code === -110)) {
    return fee === 1 || fee === 4 || freeTrial ? 'login_required' : 'vip_or_copyright'
  }
  if (fee === 1 || fee === 4 || code === -110) return 'vip_or_copyright'
  return 'upstream_failed'
}

/** 浏览器中继请求器：由服务端注入，代为执行白名单 JSONP 请求。 */
export type QqRelayRequester = (url: string) => Promise<unknown | null>
export class MusicProvider {
  // Shared instances with format(true) — used for url/lyric/cover operations (no cookie)
  private instances = new Map<MusicSource, MetingInstance>()

  // ---------------------------------------------------------------------------
  // 3-Layer Cache Architecture
  // ---------------------------------------------------------------------------

  // Layer 1: Track Registry — single source of truth for all track metadata.
  // Every track that passes through the system (search, playlist) gets registered
  // here. Cross-context enrichment: search provides duration + cover, playlist
  // provides additional tracks. Merge strategy keeps the richest data.
  private trackRegistry = new LRUCache<string, TrackMeta>({
    max: TRACK_REGISTRY_MAX_TRACKS,
    ttl: 2 * HOUR,
  })

  // Layer 2: Reference Indexes — store only sourceId arrays, NOT full Track objects.
  // Memory-efficient: a 2000-track playlist costs ~40KB (IDs) instead of ~1MB (Track[]).
  private searchIndex = new LRUCache<string, { source: MusicSource; ids: string[] }>({
    max: 200,
    ttl: 10 * MINUTE,
  })
  private playlistIndex = new LRUCache<string, { source: MusicSource; ids: string[] }>({
    max: 50,
    ttl: 30 * MINUTE,
  })

  // Layer 3: Resource Caches — scalar values for stream URLs, covers, lyrics.
  private streamUrlCache = new LRUCache<string, string>({ max: 500, ttl: 1 * HOUR })
  private coverCache = new LRUCache<string, string>({ max: 1000, ttl: 24 * HOUR })
  private lyricCache = new LRUCache<
    string,
    { lyric: string; tlyric: string; romalrc: string; yrc: string; wordByWord?: AmllLyricLine[] }
  >({
    max: 500,
    ttl: 24 * HOUR,
  })

  /** Cached Netease guest cookie from register_anonimous (process-local). */
  private neteaseAnonymousCookie: string | null = null
  private neteaseAnonymousCookiePromise: Promise<string | null> | null = null

  /** bilibili 搜索所需的 buvid 指纹 cookie（进程内缓存，不持久化）。 */
  private bilibiliFingerCookie: string | null = null
  private bilibiliFingerCookiePromise: Promise<string | null> | null = null

  /** 可选的 QQ 浏览器中继请求器（服务端启动时注入，服务器直连失败时使用）。 */
  private qqRelayRequester: QqRelayRequester | null = null
  /** 本地调试用：跳过服务器直连，强制先走浏览器中继。 */
  private forceQqRelay = false

  /**
   * Playlist visibility can depend on the authenticated account. Keep indexes
   * in separate credential scopes without retaining secrets in cache keys.
   */
  private getPlaylistCacheKey(
    source: MusicSource,
    type: 'playlist' | 'album',
    playlistId: string,
    cookie?: string | null,
  ): string {
    const credentialScope = cookie ? createHash('sha256').update(cookie).digest('hex') : 'anonymous'
    return `${source}:${type}:${playlistId}:auth:${credentialScope}`
  }

  private getInstance(source: MusicSource): MetingInstance {
    let m = this.instances.get(source)
    if (!m) {
      m = new Meting(source)
      m.format(true)
      this.instances.set(source, m)
    }
    return m
  }

  // ---------------------------------------------------------------------------
  // Track Registry helpers
  // ---------------------------------------------------------------------------

  /**
   * Register tracks into the registry, merging with existing data.
   * Merge strategy: keep the richer value for each field (non-empty wins).
   * This enables cross-context enrichment: search provides duration + cover,
   * playlist provides additional tracks, and both benefit from each other.
   */
  private registerTracks(tracks: Track[]): void {
    for (const t of tracks) {
      const key = `${t.source}:${t.sourceId}`
      const existing = this.trackRegistry.get(key)
      const { id: _id, requestedBy: _rb, ...meta } = t
      if (existing) {
        const { refOnly: _refOnly, ...existingMeta } = existing
        const merged: TrackMeta = {
          ...existingMeta,
          source: meta.source,
          sourceId: meta.sourceId,
          urlId: existingMeta.urlId || meta.urlId,
          title: existingMeta.title || meta.title,
          artist: existingMeta.artist.length > 0 ? existingMeta.artist : meta.artist,
          album: existingMeta.album || meta.album,
          cover: existingMeta.cover || meta.cover,
          duration: existingMeta.duration || meta.duration,
          mediaMid: existingMeta.mediaMid || meta.mediaMid,
          vip: existingMeta.vip || meta.vip,
        }
        this.trackRegistry.set(key, merged)
      } else {
        this.trackRegistry.set(key, meta)
      }
    }
  }

  private safeTencentMediaMid(value: unknown): string | null {
    const parsed = qqMediaMidSchema.safeParse(value)
    return parsed.success ? parsed.data : null
  }

  registerRefMediaMids(refs: readonly DefaultQueueTrackRef[]): void {
    for (const ref of refs) {
      if (ref.source !== 'tencent' || !ref.mediaMid) continue
      const mediaMid = this.safeTencentMediaMid(ref.mediaMid)
      if (!mediaMid) continue
      const key = `tencent:${ref.sourceId}`
      const existing = this.trackRegistry.get(key)
      // registerTracks uses non-empty-first semantics. A ref must not replace
      // an already-canonical registry value with a merely persisted snapshot.
      if (this.safeTencentMediaMid(existing?.mediaMid)) continue
      if (existing && !existing.refOnly) {
        this.trackRegistry.set(key, {
          ...existing,
          mediaMid,
        })
      } else {
        this.registerTencentMediaMid(ref.sourceId, mediaMid, true)
      }
    }
  }

  /**
   * Persist a recovered QQ mediaMid while preserving all existing metadata.
   * Invalid upstream values never reach this method: it is also the defensive
   * boundary for values originating in registry data or user-supplied refs.
   */
  private registerTencentMediaMid(sourceId: string, mediaMid: string, refOnly = false): void {
    if (!qqMediaMidSchema.safeParse(mediaMid).success) return
    const key = `tencent:${sourceId}`
    const existing = this.trackRegistry.get(key)
    this.trackRegistry.set(key, {
      title: existing?.title ?? '',
      artist: existing?.artist ?? [],
      album: existing?.album ?? '',
      duration: existing?.duration ?? 0,
      cover: existing?.cover ?? '',
      source: 'tencent',
      sourceId,
      urlId: existing?.urlId ?? sourceId,
      mediaMid,
      ...(refOnly ? { refOnly: true as const } : {}),
      ...(existing?.lyricId ? { lyricId: existing.lyricId } : {}),
      ...(existing?.picId ? { picId: existing.picId } : {}),
      ...(existing?.vip ? { vip: true } : {}),
    })
  }

  /**
   * Enrich a track in-place from the registry (fill missing cover, duration, vip).
   * Called before caching playlist tracks so that previously-searched tracks
   * get their duration and cover carried over.
   */
  private enrichFromRegistry(track: Track): void {
    const cached = this.trackRegistry.get(`${track.source}:${track.sourceId}`)
    if (!cached) return
    if (!track.cover && cached.cover) track.cover = cached.cover
    if (!track.duration && cached.duration) track.duration = cached.duration
    if (!track.vip && cached.vip) track.vip = cached.vip
  }

  /**
   * Hydrate sourceId[] back into Track[] from the registry.
   * Returns null if ANY id is missing (registry eviction) — caller should
   * treat this as a cache miss and re-fetch from Meting.
   * Each hydrated Track gets a fresh nanoid for its `id` field.
   */
  private hydrateFromRegistry(source: MusicSource, ids: string[]): Track[] | null {
    const tracks: Track[] = []
    for (const sourceId of ids) {
      const meta = this.trackRegistry.get(`${source}:${sourceId}`)
      // Archive refs may seed only mediaMid. They are useful for playback but
      // are not complete Track metadata and must still be hydrated upstream.
      if (!meta || meta.refOnly) return null
      tracks.push({ ...meta, id: nanoid() })
    }
    return tracks
  }

  // ---------------------------------------------------------------------------
  // Public API — Search
  // ---------------------------------------------------------------------------

  /**
   * Search Tencent (QQ 音乐) using the new Desktop API.
   * The legacy Meting API returns empty results, so we use the direct API.
   */
  /**
   * Search Tencent (QQ 音乐). 主路径为新版 Desktop API（明文 musicu.fcg）；
   * 海外 IP 被风控时依次降级到签名版 musics.fcg、旧版 Web 搜索接口（client_search_cp），
   * 若三条直连通道全部失败或超时，则尝试通过已开启的 QQ 音乐浏览器中继兜底。
   */
  private async searchTencent(
    keyword: string,
    limit = 20,
    page = 1,
    options?: SearchOptions,
  ): Promise<Track[]> {
    // Early Exit: empty keyword
    if (!keyword.trim()) return []

    const desktop = await this.searchTencentDesktop(keyword, limit, page)
    if (desktop.ok && desktop.items.length > 0) return desktop.items

    const signed = await this.searchTencentSigned(keyword, limit, page)
    if (signed.ok && signed.items.length > 0) return signed.items

    const legacy = await this.searchTencentLegacy(keyword, limit, page)
    if (legacy.ok && legacy.items.length > 0) return legacy.items

    // 主通道（Desktop）正常返回 0 条结果时，视为真的没有匹配曲目，不触发中继也不报错；
    // 若主通道本身已超时或被风控（如 code 2001/500001），即使签名/旧版接口返回空列表，
    // 也可能是同 IP 软限流导致，继续走浏览器中继兜底并向上游暴露故障。
    if (desktop.ok) {
      return []
    }

    const relayed = await this.searchTencentViaRelay(keyword, limit, page)
    if (relayed.ok) return relayed.items

    logger.warn(`Tencent search exhausted all sources for "${keyword}"`)
    if (options?.throwOnUpstreamFailure) {
      throw new SearchUpstreamError('tencent', 'QQ 音乐搜索暂时不可用，请稍后重试')
    }
    return []
  }

  /**
   * 通过已开启的 QQ 音乐浏览器中继发起 DoSearchForQQMusicDesktop JSONP 搜索。
   * searchType: 0=单曲, 2=专辑, 3=歌单。
   */
  private async requestTencentSearchViaRelay(
    keyword: string,
    limit: number,
    page: number,
    searchType: 0 | 2 | 3,
  ): Promise<Record<string, any> | null> {
    if (!this.qqRelayRequester) return null
    try {
      const payload = {
        comm: {
          ct: '6',
          cv: '80600',
          tmeAppID: 'qqmusic',
        },
        req_0: {
          module: 'music.search.SearchCgiService',
          method: 'DoSearchForQQMusicDesktop',
          param: {
            num_per_page: limit,
            page_num: page,
            search_type: searchType,
            query: keyword,
            grp: 1,
          },
        },
      }
      const callback = `__vinylQqRelay_${customAlphabet(RELAY_CALLBACK_ALPHABET, 12)()}`
      const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&callback=${callback}&data=${encodeURIComponent(JSON.stringify(payload))}`
      const data = await withTimeout(this.qqRelayRequester(url), 12_000)
      if (!data || typeof data !== 'object') {
        logger.warn(`Tencent search relay returned no data (type=${searchType}) for "${keyword}"`)
        return null
      }
      const req0 = (data as Record<string, any>).req_0
      if (req0?.code !== 0 || !req0?.data?.body) {
        logger.warn(`Tencent search relay failed (type=${searchType}): code ${req0?.code}`)
        return null
      }
      return req0.data.body as Record<string, any>
    } catch (err) {
      logger.error(`Tencent search relay failed (type=${searchType}):`, err)
      return null
    }
  }

  private async searchTencentViaRelay(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<Track>> {
    const body = await this.requestTencentSearchViaRelay(keyword, limit, page, 0)
    const list = body?.song?.list
    if (!Array.isArray(list)) return { ok: false }
    if (list.length === 0) return { ok: true, items: [] }
    return {
      ok: true,
      items: this.completeTencentSearch(keyword, this.tencentSearchSongsToTracks(list), 'relay'),
    }
  }

  /** 新版 Desktop 搜索（明文 musicu.fcg）。 */
  private async searchTencentDesktop(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<Track>> {
    try {
      const url = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
      const payload = {
        comm: {
          ct: '6',
          cv: '80600',
          tmeAppID: 'qqmusic',
        },
        'music.search.SearchCgiService.DoSearchForQQMusicDesktop': {
          module: 'music.search.SearchCgiService',
          method: 'DoSearchForQQMusicDesktop',
          param: {
            num_per_page: limit,
            page_num: page,
            search_type: 0,
            query: keyword,
            grp: 1,
          },
        },
      }

      const response = await withTimeout(
        fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Referer: 'https://y.qq.com',
            'User-Agent': 'QQ%E9%9F%B3%E4%B9%90/73222',
          },
          body: JSON.stringify(payload),
        }).then((res) => res.json() as Promise<TencentSearchResponse>),
      )

      if (!response) {
        logger.warn(`Tencent search timeout for "${keyword}"`)
        return { ok: false }
      }

      const result = response['music.search.SearchCgiService.DoSearchForQQMusicDesktop']
      const list = result?.data?.body?.song?.list
      if (result?.code !== 0 || !Array.isArray(list)) {
        logger.warn(`Tencent search failed: code ${result?.code}`)
        return { ok: false }
      }

      if (list.length === 0) return { ok: true, items: [] }
      return {
        ok: true,
        items: this.completeTencentSearch(keyword, this.tencentSearchSongsToTracks(list), 'desktop'),
      }
    } catch (error) {
      logger.error('Tencent search failed:', error)
      return { ok: false }
    }
  }

  /** 签名版搜索（musics.fcg，海外 IP 明文接口被风控时仍可发起请求）。 */
  private async searchTencentSigned(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<Track>> {
    try {
      const response = await this.signedTencentRequest({
        module: 'music.search.SearchCgiService',
        method: 'DoSearchForQQMusicDesktop',
        param: {
          num_per_page: limit,
          page_num: page,
          search_type: 0,
          query: keyword,
          grp: 1,
        },
      })
      const reqCode = response?.req?.code
      const songList = response?.req?.data?.body?.song?.list
      if ((reqCode !== undefined && reqCode !== 0) || !Array.isArray(songList)) {
        logger.warn(`Tencent signed search failed for "${keyword}": code ${reqCode}`)
        return { ok: false }
      }
      if (songList.length === 0) {
        logger.warn(`Tencent signed search returned empty for "${keyword}"`)
        return { ok: true, items: [] }
      }
      return {
        ok: true,
        items: this.completeTencentSearch(keyword, this.tencentSearchSongsToTracks(songList), 'signed'),
      }
    } catch (err) {
      logger.error('Tencent signed search failed:', err)
      return { ok: false }
    }
  }

  /** 旧版 Web 搜索（client_search_cp，海外 IP 实测可用）。 */
  private async searchTencentLegacy(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<Track>> {
    try {
      const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&p=${page}&n=${limit}&w=${encodeURIComponent(keyword)}&aggr=1&lossless=1&cr=1&new_json=1`
      const response = await withTimeout(
        fetch(url, {
          headers: {
            Referer: 'https://y.qq.com',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          },
        }).then((res) => res.json() as Promise<Record<string, any>>),
      )
      if (!response) {
        logger.warn(`Tencent legacy search timeout for "${keyword}"`)
        return { ok: false }
      }
      const legacyCode = (response as any)?.code
      const songList = (response as any)?.data?.song?.list
      if ((legacyCode !== undefined && legacyCode !== 0) || !Array.isArray(songList)) {
        logger.warn(`Tencent legacy search failed for "${keyword}": code ${legacyCode}`)
        return { ok: false }
      }
      if (songList.length === 0) {
        logger.warn(`Tencent legacy search returned empty for "${keyword}"`)
        return { ok: true, items: [] }
      }
      return {
        ok: true,
        items: this.completeTencentSearch(keyword, this.tencentSearchSongsToTracks(songList), 'legacy'),
      }
    } catch (err) {
      logger.error('Tencent legacy search failed:', err)
      return { ok: false }
    }
  }

  private completeTencentSearch(keyword: string, tracks: Track[], via: string): Track[] {
    this.registerTracks(tracks)
    logger.info(`Search "${keyword}" on tencent (${via}): ${tracks.length} results`)
    return tracks
  }

  private tencentSearchSongsToTracks(songs: TencentSearchSong[]): Track[] {
    return songs.map((song) => ({
      id: nanoid(),
      source: 'tencent' as const,
      sourceId: song.mid,
      title: song.name || song.title || 'Unknown',
      artist: song.singer?.map((s) => s.name).filter(Boolean) || ['Unknown'],
      album: song.album?.name || song.album?.title || '',
      duration: song.interval || 0, // already in seconds
      cover: song.album?.pmid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${song.album.pmid}.jpg` : '',
      urlId: song.mid,
      lyricId: song.mid,
      picId: song.album?.mid || '',
      mediaMid: song.file?.media_mid || '',
      // VIP 判断以 action.icons 角标位为准，pay 段只在缺失 action 时兜底（见 tencentSongNeedsVip）
      vip: tencentSongNeedsVip(song),
    }))
  }

  /**
   * Search for tracks. Uses format(false) to get raw API data including duration,
   * then batch-resolves cover URLs.
   */

  /**
   * Search for albums. Returns a list of Playlist objects.
   */
  async searchAlbum(
    source: MusicSource,
    keyword: string,
    limit = 20,
    page = 1,
    options?: SearchOptions,
  ): Promise<import('@music-together/shared').Playlist[]> {
    if (!keyword.trim()) return []
    if (source === 'bilibili') return []
    if (source === 'youtube') return this.searchYouTubeAlbums(keyword, limit)
    if (source === 'bandcamp') return this.searchBandcampAlbums(keyword, limit, page)

    try {
      if (source === 'tencent') {
        const desktop = await this.searchTencentAlbumDesktop(keyword, limit, page)
        if (desktop.ok && desktop.items.length > 0) return desktop.items

        // 海外 IP 桌面专辑搜索被风控/返回空时，综合搜索（SearchAdaptor.do_search_v2）实测可用
        const general = await this.searchTencentAlbumGeneral(keyword, limit, page)
        if (general.ok && general.items.length > 0) return general.items

        if (desktop.ok || general.ok) return []

        const relayed = await this.searchTencentAlbumViaRelay(keyword, limit, page)
        if (relayed.ok) return relayed.items

        logger.warn(`Tencent album search exhausted all sources for "${keyword}"`)
        if (options?.throwOnUpstreamFailure) {
          throw new SearchUpstreamError('tencent', 'QQ 音乐搜索暂时不可用，请稍后重试')
        }
        return []
      }

      if (source === 'kugou') {
        const url = `http://mobilecdn.kugou.com/api/v3/search/album?api_ver=1&area_code=1&correct=1&pagesize=${limit}&plat=2&tag=1&sver=5&showtype=10&page=${page}&keyword=${encodeURIComponent(keyword)}&version=8990`
        const response = await withTimeout(fetch(url).then((res) => res.json()))

        if (!response || response.errcode !== 0 || !response.data?.info) return []

        return response.data.info.map((album: any) => ({
          id: String(album.albumid),
          name: album.albumname || 'Unknown Album',
          cover: (album.imgurl || '').replace('{size}', '400'),
          trackCount: album.songcount || 0,
          source: 'kugou',
          creator: album.singername || '',
        }))
      }

      if (source === 'netease') {
        const meting = new Meting('netease')
        meting.format(false) // Important: don't format because format expects songs
        const raw = await withTimeout(meting.search(keyword, { limit, page, type: 10 } as any))
        if (!raw) return []

        let data: any
        try {
          data = JSON.parse(raw as string)
        } catch {
          return []
        }

        const albums = data?.result?.albums
        if (!Array.isArray(albums)) return []

        return albums.map((album: any) => ({
          id: String(album.id),
          name: album.name || 'Unknown Album',
          cover: album.picUrl || album.blurPicUrl || '',
          trackCount: album.size || 0,
          source: 'netease',
          creator: album.artist?.name || '',
        }))
      }

      return []
    } catch (err) {
      if (err instanceof SearchUpstreamError) throw err
      logger.error(`Search album failed for ${source}:`, err)
      if (options?.throwOnUpstreamFailure) {
        throw new SearchUpstreamError(source, `${SEARCH_SOURCE_LABEL[source]}搜索暂时不可用，请稍后重试`)
      }
      return []
    }
  }

  /**
   * Search for playlists. Returns a list of Playlist objects.
   */
  async searchPlaylist(
    source: MusicSource,
    keyword: string,
    limit = 20,
    page = 1,
    options?: SearchOptions,
  ): Promise<import('@music-together/shared').Playlist[]> {
    if (!keyword.trim()) return []
    if (source === 'bilibili' || source === 'bandcamp') return []
    if (source === 'youtube') return this.searchYouTubePlaylists(keyword, limit)

    try {
      if (source === 'tencent') {
        const desktop = await this.searchTencentPlaylistDesktop(keyword, limit, page)
        if (desktop.ok && desktop.items.length > 0) return desktop.items

        // 海外 IP 桌面歌单搜索为空，综合搜索的 item_songlist 实测可用
        const general = await this.searchTencentPlaylistGeneral(keyword, limit, page)
        if (general.ok && general.items.length > 0) return general.items

        if (desktop.ok || general.ok) return []

        const relayed = await this.searchTencentPlaylistViaRelay(keyword, limit, page)
        if (relayed.ok) return relayed.items

        logger.warn(`Tencent playlist search exhausted all sources for "${keyword}"`)
        if (options?.throwOnUpstreamFailure) {
          throw new SearchUpstreamError('tencent', 'QQ 音乐搜索暂时不可用，请稍后重试')
        }
        return []
      }

      if (source === 'kugou') {
        const url = `http://mobilecdn.kugou.com/api/v3/search/special?api_ver=1&area_code=1&correct=1&pagesize=${limit}&plat=2&tag=1&sver=5&showtype=10&page=${page}&keyword=${encodeURIComponent(keyword)}&version=8990`
        const response = await withTimeout(fetch(url).then((res) => res.json()))

        if (!response || response.errcode !== 0 || !response.data?.info) return []

        return response.data.info.map((playlist: any) => ({
          id: String(playlist.specialid),
          name: playlist.specialname || 'Unknown Playlist',
          cover: (playlist.imgurl || '').replace('{size}', '400'),
          trackCount: playlist.songcount || 0,
          source: 'kugou',
          creator: playlist.nickname || '',
          description: playlist.intro || '',
        }))
      }

      if (source === 'netease') {
        const meting = new Meting('netease')
        meting.format(false) // Important: don't format because format expects songs
        const raw = await withTimeout(meting.search(keyword, { limit, page, type: 1000 } as any))
        if (!raw) return []

        let data: any
        try {
          data = JSON.parse(raw as string)
        } catch {
          return []
        }

        const playlists = data?.result?.playlists
        if (!Array.isArray(playlists)) return []

        return playlists.map((playlist: any) => ({
          id: String(playlist.id),
          name: playlist.name || 'Unknown Playlist',
          cover: playlist.coverImgUrl || playlist.picUrl || '',
          trackCount: playlist.trackCount || 0,
          source: 'netease',
          creator: playlist.creator?.nickname || '',
          description: playlist.description || '',
        }))
      }

      return []
    } catch (err) {
      if (err instanceof SearchUpstreamError) throw err
      logger.error(`Search playlist failed for ${source}:`, err)
      if (options?.throwOnUpstreamFailure) {
        throw new SearchUpstreamError(source, `${SEARCH_SOURCE_LABEL[source]}搜索暂时不可用，请稍后重试`)
      }
      return []
    }
  }

  private mapTencentDesktopAlbums(list: any[]): import('@music-together/shared').Playlist[] {
    return list.map((album: any) => ({
      id: String(album.albumMID || album.albumID),
      name: album.albumName || 'Unknown Album',
      cover: album.albumPic || '',
      trackCount: album.song_count || 0,
      source: 'tencent',
      creator: album.singerName || '',
    }))
  }

  private async searchTencentAlbumViaRelay(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<import('@music-together/shared').Playlist>> {
    const body = await this.requestTencentSearchViaRelay(keyword, limit, page, 2)
    const list = body?.album?.list
    if (!Array.isArray(list)) return { ok: false }
    if (list.length > 0) {
      logger.info(`Search album "${keyword}" on tencent (relay): ${list.length} results`)
    }
    return { ok: true, items: this.mapTencentDesktopAlbums(list) }
  }

  /** 新版 Desktop 专辑搜索（明文 musicu.fcg，search_type=2）。 */
  private async searchTencentAlbumDesktop(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<import('@music-together/shared').Playlist>> {
    try {
      const url = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
      const payload = {
        comm: { ct: '6', cv: '80600', tmeAppID: 'qqmusic' },
        'music.search.SearchCgiService.DoSearchForQQMusicDesktop': {
          module: 'music.search.SearchCgiService',
          method: 'DoSearchForQQMusicDesktop',
          param: { num_per_page: limit, page_num: page, search_type: 2, query: keyword, grp: 1 },
        },
      }

      const response = await withTimeout(
        fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Referer: 'https://y.qq.com',
            'User-Agent': 'QQ%E9%9F%B3%E4%B9%90/73222',
          },
          body: JSON.stringify(payload),
        }).then((res) => res.json()),
      )

      if (!response) return { ok: false }

      const result = response['music.search.SearchCgiService.DoSearchForQQMusicDesktop']
      const list = result?.data?.body?.album?.list
      if (result?.code !== 0 || !Array.isArray(list)) {
        logger.warn(`Tencent album search failed (desktop): code ${result?.code}`)
        return { ok: false }
      }

      return { ok: true, items: this.mapTencentDesktopAlbums(list) }
    } catch (err) {
      logger.error('Tencent album search failed (desktop):', err)
      return { ok: false }
    }
  }

  /**
   * 综合搜索（music.adaptor.SearchAdaptor / do_search_v2）里的专辑区块。
   * 海外 IP 下桌面专辑搜索为空，但综合搜索的 item_album 实测可正常返回。
   */
  private async searchTencentAlbumGeneral(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<import('@music-together/shared').Playlist>> {
    const body = await this.searchTencentGeneralSearch(keyword, limit, page)
    if (!body) {
      logger.warn(`Tencent album search failed (general): "${keyword}"`)
      return { ok: false }
    }
    const items = body?.item_album?.items
    if (!Array.isArray(items) || items.length === 0) {
      return { ok: true, items: [] }
    }

    return {
      ok: true,
      items: items.map((item: any) => ({
        id: String(item.albummid || item.id),
        name: item.name || 'Unknown Album',
        cover: item.pic || '',
        trackCount: item.song_num || 0,
        source: 'tencent',
        creator: item.singer_list?.[0]?.name || String(item.singer || '').replace(/<[^>]+>/g, '') || '',
      })),
    }
  }

  /** 综合搜索请求（music.adaptor.SearchAdaptor / do_search_v2），返回响应 body。 */
  private async searchTencentGeneralSearch(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<Record<string, any> | null> {
    try {
      const url = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
      const payload = {
        comm: { ct: '6', cv: '80600', tmeAppID: 'qqmusic' },
        'music.adaptor.SearchAdaptor': {
          module: 'music.adaptor.SearchAdaptor',
          method: 'do_search_v2',
          param: {
            searchid: crypto.randomUUID(),
            search_type: 100,
            page_num: limit,
            query: keyword,
            page_id: page,
            highlight: true,
            grp: true,
          },
        },
      }

      const response = await withTimeout(
        fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Referer: 'https://y.qq.com',
            'User-Agent': 'QQ%E9%9F%B3%E4%B9%90/73222',
          },
          body: JSON.stringify(payload),
        }).then((res) => res.json()),
      )

      return (response as any)?.['music.adaptor.SearchAdaptor']?.data?.body ?? null
    } catch (err) {
      logger.error('Tencent general search failed:', err)
      return null
    }
  }

  /** 综合搜索里的歌单区块（海外 IP 下桌面歌单搜索为空，此区块实测可用）。 */
  private async searchTencentPlaylistGeneral(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<import('@music-together/shared').Playlist>> {
    const body = await this.searchTencentGeneralSearch(keyword, limit, page)
    if (!body) {
      logger.warn(`Tencent playlist search failed (general): "${keyword}"`)
      return { ok: false }
    }
    const items = body?.item_songlist?.items
    if (!Array.isArray(items) || items.length === 0) {
      return { ok: true, items: [] }
    }

    return {
      ok: true,
      items: items.map((item: any) => ({
        id: String(item.dissid || item.docid),
        name: String(item.dissname || '').replace(/<[^>]+>/g, '') || 'Unknown Playlist',
        cover: item.logo || '',
        trackCount: item.songnum || 0,
        source: 'tencent',
        creator: item.nickname || '',
        description: String(item.description || '').replace(/<[^>]+>/g, '') || '',
      })),
    }
  }

  private mapTencentDesktopPlaylists(list: any[]): import('@music-together/shared').Playlist[] {
    return list.map((playlist: any) => ({
      id: String(playlist.dissid),
      name: playlist.dissname || 'Unknown Playlist',
      cover: playlist.imgurl || '',
      trackCount: playlist.song_count || 0,
      source: 'tencent',
      creator: playlist.creator?.name || '',
      description: playlist.introduction || '',
    }))
  }

  private async searchTencentPlaylistViaRelay(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<import('@music-together/shared').Playlist>> {
    const body = await this.requestTencentSearchViaRelay(keyword, limit, page, 3)
    const list = body?.songlist?.list
    if (!Array.isArray(list)) return { ok: false }
    if (list.length > 0) {
      logger.info(`Search playlist "${keyword}" on tencent (relay): ${list.length} results`)
    }
    return { ok: true, items: this.mapTencentDesktopPlaylists(list) }
  }

  /** 新版 Desktop 歌单搜索（明文 musicu.fcg，search_type=3）。 */
  private async searchTencentPlaylistDesktop(
    keyword: string,
    limit: number,
    page: number,
  ): Promise<TencentSearchAttempt<import('@music-together/shared').Playlist>> {
    try {
      const url = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
      const payload = {
        comm: { ct: '6', cv: '80600', tmeAppID: 'qqmusic' },
        'music.search.SearchCgiService.DoSearchForQQMusicDesktop': {
          module: 'music.search.SearchCgiService',
          method: 'DoSearchForQQMusicDesktop',
          param: { num_per_page: limit, page_num: page, search_type: 3, query: keyword, grp: 1 },
        },
      }

      const response = await withTimeout(
        fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Referer: 'https://y.qq.com',
            'User-Agent': 'QQ%E9%9F%B3%E4%B9%90/73222',
          },
          body: JSON.stringify(payload),
        }).then((res) => res.json()),
      )

      if (!response) return { ok: false }

      const result = response['music.search.SearchCgiService.DoSearchForQQMusicDesktop']
      const list = result?.data?.body?.songlist?.list
      if (result?.code !== 0 || !Array.isArray(list)) {
        logger.warn(`Tencent playlist search failed (desktop): code ${result?.code}`)
        return { ok: false }
      }

      return { ok: true, items: this.mapTencentDesktopPlaylists(list) }
    } catch (err) {
      logger.error('Tencent playlist search failed (desktop):', err)
      return { ok: false }
    }
  }

  async search(
    source: MusicSource,
    keyword: string,
    limit = 20,
    page = 1,
    options?: SearchOptions,
  ): Promise<Track[]> {
    const cacheKey = `${source}:${keyword}:${limit}:${page}`

    // Check reference index
    const indexed = this.searchIndex.get(cacheKey)
    if (indexed) {
      const hydrated = this.hydrateFromRegistry(indexed.source, indexed.ids)
      if (hydrated) {
        logger.info(`Search cache hit: "${keyword}" on ${source} (page ${page})`)
        return hydrated
      }
      // Registry eviction — stale index, fall through to re-fetch
      this.searchIndex.delete(cacheKey)
      logger.info(`Search index stale (registry eviction): "${keyword}" on ${source}`)
    }

    try {
      // QQ 音乐使用新版搜索 API (Meting API 已失效)
      if (source === 'tencent') {
        const tracks = await this.searchTencent(keyword, limit, page, options)
        // Update search index (cacheKey already defined above)
        // 空结果不写索引：瞬时故障/上游空响应不应让该关键词在 TTL 内持续返回空
        if (tracks.length > 0) {
          this.searchIndex.set(cacheKey, {
            source,
            ids: tracks.map((t) => t.sourceId),
          })
        }
        return tracks
      }

      // Fresh instance without format — gets raw API response with all fields
      // bilibili 使用自有搜索接口（spi 指纹 cookie + search/type）
      if (source === 'bilibili') {
        const tracks = await this.searchBilibili(keyword, limit, page)
        this.registerTracks(tracks)
        // 空结果不写索引：瞬时故障/上游空响应不应让该关键词在 TTL 内持续返回空
        if (tracks.length > 0) {
          this.searchIndex.set(cacheKey, {
            source,
            ids: tracks.map((t) => t.sourceId),
          })
        }
        return tracks
      }

      // YouTube：音乐检索走 youtubei.js（InnerTube），视频检索走 yt-dlp ytsearch
      if (source === 'youtube') {
        const tracks = await this.searchYouTube(keyword, limit)
        this.registerTracks(tracks)
        if (tracks.length > 0) {
          this.searchIndex.set(cacheKey, {
            source,
            ids: tracks.map((t) => t.sourceId),
          })
        }
        return tracks
      }

      // bandcamp 使用 Web 端搜索接口（search_filter 按类型过滤）
      if (source === 'bandcamp') {
        const tracks = await this.searchBandcamp(keyword, limit, page)
        this.registerTracks(tracks)
        // 空结果不写索引：瞬时故障/上游空响应不应让该关键词在 TTL 内持续返回空
        if (tracks.length > 0) {
          this.searchIndex.set(cacheKey, {
            source,
            ids: tracks.map((t) => t.sourceId),
          })
        }
        return tracks
      }
      const meting = new Meting(source)
      const raw = await withTimeout(meting.search(keyword, { limit, page }))
      if (raw === null) {
        logger.warn(`Search timeout for ${source}: "${keyword}"`)
        if (options?.throwOnUpstreamFailure) {
          throw new SearchUpstreamError(source, `${SEARCH_SOURCE_LABEL[source]}搜索暂时不可用，请稍后重试`)
        }
        return []
      }

      let rawData: MetingJson
      try {
        rawData = JSON.parse(raw) as MetingJson
      } catch (parseError) {
        logger.error(`Search JSON parse failed for ${source}`)
        logger.error(`Parse error:`, parseError)
        logger.error(`Full raw response:`, raw)
        logger.error(`Raw response type:`, typeof raw)
        logger.error(`Raw response length:`, raw?.length)
        if (options?.throwOnUpstreamFailure) {
          throw new SearchUpstreamError(source, `${SEARCH_SOURCE_LABEL[source]}搜索暂时不可用，请稍后重试`)
        }
        return []
      }

      const songs = this.navigatePath(rawData, SEARCH_PATHS[source])
      if (!Array.isArray(songs) || songs.length === 0) return []

      const tracks = songs.map((song: MetingJson) => this.rawToTrack(song, source))

      // Batch resolve cover URLs for tracks that don't already have one
      await this.batchResolveCover(tracks, source)

      // Register into Layer 1 and index into Layer 2
      this.registerTracks(tracks)
      // 空结果不写索引：瞬时故障/上游空响应不应让该关键词在 TTL 内持续返回空
      if (tracks.length > 0) {
        this.searchIndex.set(cacheKey, {
          source,
          ids: tracks.map((t) => t.sourceId),
        })
      }

      logger.info(`Search "${keyword}" on ${source}: ${tracks.length} results`)
      return tracks
    } catch (err) {
      if (err instanceof SearchUpstreamError) throw err
      logger.error(`Search failed for ${source}:`, err)
      if (options?.throwOnUpstreamFailure) {
        throw new SearchUpstreamError(source, `${SEARCH_SOURCE_LABEL[source]}搜索暂时不可用，请稍后重试`)
      }
      return []
    }
  }

  // ---------------------------------------------------------------------------
  // bilibili 音源（无需登录；搜索需要 buvid 指纹 cookie）
  // ---------------------------------------------------------------------------

  /** 获取 bilibili 搜索所需的一次性 buvid 指纹 cookie（buvid3/buvid4）。 */
  private async getBilibiliFingerCookie(): Promise<string | null> {
    if (this.bilibiliFingerCookie) return this.bilibiliFingerCookie
    if (this.bilibiliFingerCookiePromise) return this.bilibiliFingerCookiePromise

    this.bilibiliFingerCookiePromise = (async () => {
      try {
        const response = await withTimeout(
          fetch('https://api.bilibili.com/x/frontend/finger/spi', {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1 Edg/114.0.0.0',
            },
          }).then((res) => res.json() as Promise<{ data?: { b_3?: string; b_4?: string } }>),
        )
        const b3 = response?.data?.b_3
        const b4 = response?.data?.b_4
        if (b3 && b4) {
          this.bilibiliFingerCookie = `buvid3=${b3};buvid4=${b4}`
          return this.bilibiliFingerCookie
        }
        logger.warn('bilibili spi returned no fingerprint')
        return null
      } catch (err) {
        logger.error('bilibili spi failed', err)
        return null
      } finally {
        this.bilibiliFingerCookiePromise = null
      }
    })()

    return this.bilibiliFingerCookiePromise
  }

  /** bilibili 视频搜索（x/web-interface/search/type，search_type=video）。 */
  private async searchBilibili(keyword: string, limit = 20, page = 1): Promise<Track[]> {
    try {
      const cookie = await this.getBilibiliFingerCookie()
      if (!cookie) {
        logger.warn(`bilibili search skipped for "${keyword}": no fingerprint cookie`)
        return []
      }

      const params = new URLSearchParams({
        context: '',
        page: String(Math.max(1, page)),
        order: '',
        page_size: String(Math.min(50, Math.max(1, limit))),
        keyword,
        duration: '',
        tids_1: '',
        tids_2: '',
        __refresh__: 'true',
        _extra: '',
        highlight: '1',
        single_column: '0',
        platform: 'pc',
        from_source: '',
        search_type: 'video',
        dynamic_offset: '0',
      })

      const response = await fetchBilibiliJson<BilibiliSearchResponse>(
        `https://api.bilibili.com/x/web-interface/search/type?${params.toString()}`,
        'search',
        {
          'User-Agent': BILIBILI_UA,
          Accept: 'application/json, text/plain, */*',
          Origin: 'https://search.bilibili.com',
          Referer: 'https://search.bilibili.com/',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Cookie: cookie,
        },
      )

      if (!response) {
        logger.warn(`bilibili search failed: ${keyword} (no JSON response)`)
        return []
      }
      const result = response.data?.result
      if (response.code !== 0 || !Array.isArray(result)) {
        logger.warn(`bilibili search failed: code=${response.code} for "${keyword}"`)
        return []
      }

      const tracks: Track[] = []
      for (const item of result) {
        const sourceId = item.bvid?.trim() || (item.aid ? `av${item.aid}` : '')
        if (!sourceId) continue
        tracks.push({
          id: nanoid(),
          title: cleanBilibiliHtml(item.title || 'Unknown'),
          artist: item.author?.trim() ? [item.author.trim()] : ['Unknown'],
          album: '',
          duration: bilibiliDurationToSeconds(item.duration),
          cover: normalizeBilibiliCover(item.pic),
          source: 'bilibili',
          sourceId,
          urlId: sourceId,
          bilibiliCid: typeof item.cid === 'number' && item.cid > 0 ? item.cid : undefined,
          lyricId: sourceId,
          picId: sourceId,
        })
      }

      logger.info(`bilibili search "${keyword}" on page ${page}: ${tracks.length} results`)
      return tracks
    } catch (err) {
      logger.error(`bilibili search failed for "${keyword}":`, err)
      return []
    }
  }

  /**
   * bilibili pagelist 接口：**cid 的主来源**。
   *
   * `x/player/pagelist` 在海外 IP（实测香港服务器）下返回 200 且含 cid，
   * 而 `x/web-interface/view` 在同样网络下会 412（反爬 HTML）。cid 拿不到
   * 就完全不可播，因此 cid 必须优先走这里；单 P 视频取第一个分 P，
   * 多 P 视频取 page=1（与浏览器默认播放行为一致）。
   */
  private async fetchBilibiliPageListCid(input: string): Promise<number | null> {
    const response = await fetchBilibiliJson<BilibiliPageListResponse>(
      `https://api.bilibili.com/x/player/pagelist?${bilibiliIdParams(input).toString()}`,
      'pagelist',
    )
    if (!response || response.code !== 0 || !Array.isArray(response.data)) {
      logger.warn(`bilibili pagelist failed: ${input} code=${response?.code}`)
      return null
    }
    const first = response.data.find((item) => typeof item.cid === 'number' && item.cid > 0)
    if (!first?.cid) {
      logger.warn(`bilibili pagelist returned no cid: ${input}`)
      return null
    }
    return first.cid
  }

  /**
   * bilibili view 接口：解析 bvid/av 号对应的视频元数据（标题/封面/时长/UP 主）。
   * 仅作**可选的元数据来源**——海外 IP 下这个接口可能返回 412 HTML，
   * 此时返回 null 让调用方用入参兜底，绝不抛异常、绝不阻断播放链接解析。
   */
  private async fetchBilibiliView(input: string): Promise<BilibiliViewData | null> {
    const response = await fetchBilibiliJson<BilibiliViewResponse>(
      `https://api.bilibili.com/x/web-interface/view?${bilibiliIdParams(input).toString()}`,
      'view',
    )
    if (!response || response.code !== 0 || !response.data) {
      logger.warn(`bilibili view unavailable (metadata degraded): ${input} code=${response?.code ?? 'n/a'}`)
      return null
    }
    return response.data
  }

  /**
   * 按 bvid/av 号获取单曲（用于 ID/BV 直查）。
   * view 只用于补充标题/封面/时长，缺失时仍返回可播放的 Track（cid 走 pagelist）。
   */
  private async fetchBilibiliTrackById(input: string): Promise<Track | null> {
    const [cid, view] = await Promise.all([this.fetchBilibiliPageListCid(input), this.fetchBilibiliView(input)])

    const sourceId = view?.bvid?.trim() || (view?.aid ? `av${view.aid}` : '') || bilibiliSourceIdFallback(input)
    if (!sourceId) return null

    return {
      id: nanoid(),
      title: cleanBilibiliHtml(view?.title || 'Unknown'),
      artist: view?.owner?.name?.trim() ? [view.owner.name.trim()] : ['Unknown'],
      album: '',
      duration: bilibiliDurationToSeconds(view?.duration),
      cover: normalizeBilibiliCover(view?.pic),
      source: 'bilibili',
      sourceId,
      urlId: sourceId,
      bilibiliCid: cid ?? (typeof view?.cid === 'number' && view.cid > 0 ? view.cid : undefined),
      lyricId: sourceId,
      picId: sourceId,
    }
  }

  /** bilibili playurl：按音质选 DASH 音频档位，主 URL 与备用 URL 一并返回。 */
  private async getBilibiliStreamUrlResult(urlId: string, bitrate: number): Promise<StreamUrlResult> {
    try {
      const cached = this.trackRegistry.get(`bilibili:${urlId}`)
      let cid = cached?.bilibiliCid
      if (!cid) {
        // 注册表未命中（如冷启动直查、仅凭 urlId 播放）→ 走 pagelist 兜底拿 cid。
        // 不能依赖 view：香港等海外 IP 下 view 会 412，导致完全不可播。
        cid = (await this.fetchBilibiliPageListCid(urlId)) ?? undefined
      }
      if (!cid) {
        return { url: null, reason: 'upstream_failed', detail: '无法获取 bilibili 视频 cid' }
      }

      const params = bilibiliIdParams(urlId)
      params.set('cid', String(cid))
      params.set('fnval', '16')

      const response = await fetchBilibiliJson<BilibiliPlayUrlResponse>(
        `https://api.bilibili.com/x/player/playurl?${params.toString()}`,
        'playurl',
      )

      if (!response || response.code !== 0 || !response.data) {
        logger.warn(`bilibili playurl failed: ${urlId} code=${response?.code}`)
        return { url: null, reason: 'upstream_failed', detail: 'bilibili 未返回播放链接' }
      }

      const dashAudios = (response.data.dash?.audio ?? []).filter(
        (audio) => typeof audio.baseUrl === 'string' && audio.baseUrl.length > 0,
      )
      if (dashAudios.length > 0) {
        const sorted = [...dashAudios].sort((a, b) => (a.bandwidth ?? 0) - (b.bandwidth ?? 0))
        const lastIndex = sorted.length - 1
        const index =
          bitrate >= 999
            ? lastIndex
            : bitrate >= 320
              ? Math.min(lastIndex, 2)
              : bitrate >= 192
                ? Math.min(lastIndex, 1)
                : 0
        const chosen = sorted[Math.min(index, lastIndex)]!
        const url = normalizeStreamUrl(chosen.baseUrl)
        const backupUrl = (chosen.backupUrl ?? [])
          .map((candidate) => normalizeStreamUrl(candidate))
          .find((candidate): candidate is string => typeof candidate === 'string')
        if (url) {
          this.streamUrlCache.set(`bilibili:${urlId}:${bitrate}`, url)
          return { url, backupUrl }
        }
      }

      const durlUrl = normalizeStreamUrl(response.data.durl?.[0]?.url)
      if (durlUrl) {
        this.streamUrlCache.set(`bilibili:${urlId}:${bitrate}`, durlUrl)
        return { url: durlUrl }
      }

      return { url: null, reason: 'upstream_failed', detail: 'bilibili 未返回可用的音频流' }
    } catch (err) {
      logger.error(`bilibili playurl failed for ${urlId}`, err)
      return { url: null, reason: 'upstream_failed', detail: 'bilibili 播放链接请求异常' }
    }
  }

  // ---------------------------------------------------------------------------
  // bandcamp 音源（无需登录；流 URL 带短时效 token，必须播放时实时解析）
  // ---------------------------------------------------------------------------

  /** 抓取 bandcamp 页面（专辑/单曲页），识别反爬挑战。 */
  private async fetchBandcampPage(pageUrl: string): Promise<BandcampPageResult> {
    try {
      const response = await withTimeout(
        fetch(pageUrl, { headers: { 'User-Agent': BANDCAMP_UA, Accept: 'text/html,*/*' } }),
      )
      if (!response) {
        logger.warn(`bandcamp page timeout: ${pageUrl}`)
        return { kind: 'unavailable' }
      }
      if (response.status === 403 || response.status === 503) {
        logger.warn(`bandcamp page blocked: ${pageUrl} status=${response.status}`)
        return { kind: 'challenge' }
      }
      if (!response.ok) {
        logger.warn(`bandcamp page failed: ${pageUrl} status=${response.status}`)
        return { kind: 'unavailable' }
      }
      const html = await response.text()
      if (isBandcampChallenge(html)) {
        logger.warn(`bandcamp page challenge: ${pageUrl}`)
        return { kind: 'challenge' }
      }
      return { kind: 'ok', html }
    } catch (err) {
      logger.error(`bandcamp page failed: ${pageUrl}`, err)
      return { kind: 'unavailable' }
    }
  }

  /**
   * Web 端搜索接口。search_filter 取 't'（曲目）/'a'（专辑）可精确过滤类型；
   * 省略时返回混合结果——泛关键词（如 "strawberry"）可能不含任何曲目条目。
   */
  private async bandcampSearchRaw(keyword: string, filter: string): Promise<BandcampSearchItem[]> {
    try {
      const response = await withTimeout(
        fetch(BANDCAMP_SEARCH_API, {
          method: 'POST',
          headers: {
            'User-Agent': BANDCAMP_UA,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ search_text: keyword, search_filter: filter, full_page: false }),
        }),
      )
      if (!response) {
        logger.warn(`bandcamp search timeout for "${keyword}"`)
        return []
      }
      const text = await response.text()
      if (isBandcampChallenge(text)) {
        logger.warn('bandcamp search blocked by anti-bot challenge')
        return []
      }
      const data = JSON.parse(text) as BandcampSearchResponse
      return Array.isArray(data.auto?.results) ? data.auto.results : []
    } catch (err) {
      logger.error(`bandcamp search failed for "${keyword}":`, err)
      return []
    }
  }

  /** tralbum trackinfo → Track。urlId 优先单曲页 URL，缺失时回退「页面#trackId」形态。 */
  private tralbumToTracks(tralbum: BandcampTralbum, pageUrl: string): Track[] {
    const artistName = decodeBandcampText(tralbum.artist) || 'Unknown'
    const albumName = decodeBandcampText(tralbum.title)
    const cover = bandcampArtUrl(tralbum.art_id)

    const tracks: Track[] = []
    for (const info of tralbum.trackinfo ?? []) {
      const sourceId = typeof info.id === 'number' && info.id > 0 ? String(info.id) : ''
      if (!sourceId) continue
      let urlId: string
      if (info.title_link) {
        urlId = new URL(info.title_link, pageUrl).toString()
      } else {
        urlId = `${pageUrl}#${sourceId}`
      }
      tracks.push({
        id: nanoid(),
        title: decodeBandcampText(info.title) || 'Unknown',
        artist: [artistName],
        album: albumName,
        duration: Math.round(info.duration ?? 0),
        cover,
        source: 'bandcamp',
        sourceId,
        urlId,
        lyricId: sourceId,
        picId: sourceId,
      })
    }
    return tracks
  }

  /** 抓取页面并把全部 trackinfo 映射为 Track（单曲页返回 1 首，专辑页返回全部）。 */
  private async fetchBandcampTracksFromPage(pageUrl: string): Promise<Track[] | null> {
    const page = await this.fetchBandcampPage(pageUrl)
    if (page.kind !== 'ok') return null
    const tralbum = parseBandcampTralbum(page.html)
    if (!tralbum) {
      logger.warn(`bandcamp tralbum missing: ${pageUrl}`)
      return null
    }
    return this.tralbumToTracks(tralbum, pageUrl)
  }

  /** bandcamp 单曲搜索：search_filter='t' 直接返回曲目类型结果，再分页切片。 */
  // -------------------------------------------------------------------------
  // YouTube
  // -------------------------------------------------------------------------

  /**
   * YouTube 单曲搜索（YouTube Music 索引）。
   *
   * 与 bilibili 的区别：YouTube 的曲目有正规专辑/歌手/label 元数据，
   * 因此这里直接映射成完整 Track，不需要再走详情接口补全。
   */
  private async searchYouTube(keyword: string, limit = 20): Promise<Track[]> {
    const entries = await youtube.searchMusic(keyword, limit, 'song')
    return entries.map((e) => ({
      id: nanoid(),
      title: e.title,
      artist: e.artists,
      album: e.album,
      duration: e.duration,
      cover: e.cover,
      source: 'youtube' as const,
      sourceId: e.videoId,
      urlId: e.videoId,
      // 有 lyricId 前端才会请求 /api/music/lyric（YouTube 歌词按 videoId 取）
      lyricId: e.videoId,
      ytKind: 'music' as const,
    }))
  }

  /** YouTube 专辑搜索。返回 Playlist 元数据，点进去再展开曲目。 */
  private async searchYouTubeAlbums(keyword: string, limit = 20): Promise<import('@music-together/shared').Playlist[]> {
    const entries = await youtube.searchMusic(keyword, limit, 'album')
    return entries.map((e) => ({
      id: e.videoId,
      name: e.title,
      cover: e.cover,
      trackCount: 0,
      source: 'youtube' as const,
      creator: e.artists.join(', '),
    }))
  }

  /** YouTube 播放列表搜索。 */
  private async searchYouTubePlaylists(keyword: string, limit = 20): Promise<import('@music-together/shared').Playlist[]> {
    const entries = await youtube.searchMusic(keyword, limit, 'playlist')
    return entries.map((e) => ({
      id: e.videoId,
      name: e.title,
      cover: e.cover,
      trackCount: 0,
      source: 'youtube' as const,
      creator: e.artists.join(', '),
    }))
  }

  /**
   * YouTube 视频搜索（普通 YouTube 视频，走 yt-dlp 的 ytsearch 主站索引）。
   * UI 上对应「视频」页签。
   */
  async searchYouTubeVideos(keyword: string, limit = 20): Promise<Track[]> {
    const entries = await youtube.searchVideos(keyword, limit)
    return entries.map((e) => ({
      id: nanoid(),
      title: e.title,
      artist: e.artists,
      album: e.album,
      duration: e.duration,
      cover: e.cover,
      source: 'youtube' as const,
      sourceId: e.videoId,
      urlId: e.videoId,
      lyricId: e.videoId,
      ytKind: 'video' as const,
    }))
  }

  private async searchBandcamp(keyword: string, limit = 20, page = 1): Promise<Track[]> {
    try {
      const items = await this.bandcampSearchRaw(keyword, 't')
      const trackItems = items.filter((item) => item.type === 't' && item.id && item.item_url_path)
      const start = (Math.max(1, page) - 1) * limit
      const sliced = trackItems.slice(start, start + limit)

      const tracks = sliced.map((item) => {
        const sourceId = String(item.id)
        return {
          id: nanoid(),
          title: decodeBandcampText(item.name) || 'Unknown',
          artist: [decodeBandcampText(item.band_name) || 'Unknown'],
          album: decodeBandcampText(item.album_name),
          duration: 0, // 搜索结果不含时长，播放时由 howl 实测
          cover: bandcampArtUrl(item.art_id),
          source: 'bandcamp',
          sourceId,
          urlId: normalizeBandcampPageUrl(item.item_url_path!),
          lyricId: sourceId,
          picId: sourceId,
        } satisfies Track
      })

      logger.info(`bandcamp search "${keyword}" on page ${page}: ${tracks.length} results`)
      return tracks
    } catch (err) {
      logger.error(`bandcamp search failed for "${keyword}":`, err)
      return []
    }
  }

  /** bandcamp 专辑搜索：search_filter='a' 返回专辑类型结果（id 即专辑页 URL）。 */
  private async searchBandcampAlbums(
    keyword: string,
    limit = 20,
    page = 1,
  ): Promise<import('@music-together/shared').Playlist[]> {
    try {
      const items = await this.bandcampSearchRaw(keyword, 'a')
      const albumItems = items.filter((item) => item.type === 'a' && item.item_url_path)
      const start = (Math.max(1, page) - 1) * limit
      const sliced = albumItems.slice(start, start + limit)

      return sliced.map((item) => ({
        id: normalizeBandcampPageUrl(item.item_url_path!),
        name: decodeBandcampText(item.name) || 'Unknown Album',
        cover: bandcampArtUrl(item.art_id),
        trackCount: 0, // 搜索结果不含曲目数，详情页以实际抓取为准
        source: 'bandcamp' as const,
        creator: decodeBandcampText(item.band_name),
      }))
    } catch (err) {
      logger.error(`bandcamp album search failed for "${keyword}":`, err)
      return []
    }
  }

  /**
   * bandcamp 流解析：urlId 支持两种形态——
   * 1. 单曲页 URL（直接取 trackinfo[0]）
   * 2. 「专辑页URL#trackId」（抓专辑页后按 track id 定位）
   * token 时效短，结果不写 streamUrlCache。
   */
  private async getBandcampStreamUrlResult(urlId: string): Promise<StreamUrlResult> {
    const hashIndex = urlId.indexOf('#')
    const pageUrl = hashIndex >= 0 ? urlId.slice(0, hashIndex) : urlId
    const wantedTrackId = hashIndex >= 0 ? urlId.slice(hashIndex + 1) : null

    const page = await this.fetchBandcampPage(normalizeBandcampPageUrl(pageUrl))
    if (page.kind === 'challenge') {
      return { url: null, reason: 'upstream_failed', detail: 'Bandcamp 反爬拦截' }
    }
    if (page.kind === 'unavailable') {
      return { url: null, reason: 'upstream_failed', detail: 'Bandcamp 页面获取失败' }
    }

    const tralbum = parseBandcampTralbum(page.html)
    const trackInfoList = tralbum?.trackinfo ?? []
    if (trackInfoList.length === 0) {
      return { url: null, reason: 'upstream_failed', detail: 'Bandcamp 未返回曲目数据' }
    }

    const info = wantedTrackId
      ? trackInfoList.find((candidate) => String(candidate.id) === wantedTrackId)
      : trackInfoList[0]
    const streamUrl = normalizeBandcampStreamUrl(info?.file?.['mp3-128'])
    if (!streamUrl) {
      return { url: null, reason: 'upstream_failed', detail: 'Bandcamp 未返回可用的音频流' }
    }
    return { url: streamUrl }
  }

  /** bandcamp 专辑展开：id 即专辑页 URL，一次抓取注册全部曲目（含真实时长）。 */
  private async fetchBandcampAlbum(
    albumId: string,
    cacheKey: string,
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    try {
      const tracks = await this.fetchBandcampTracksFromPage(albumId)
      if (!tracks || tracks.length === 0) {
        return { ids: [], total: 0 }
      }
      if (maxTracks !== undefined && tracks.length > maxTracks) {
        throw new PlaylistSearchLimitError(tracks.length)
      }

      for (const t of tracks) this.enrichFromRegistry(t)
      this.registerTracks(tracks)

      const ids = tracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'bandcamp', ids })

      logger.info(`bandcamp album ${albumId}: ${ids.length} tracks`)
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError) throw err
      logger.error(`bandcamp album failed: ${albumId}`, err)
      return { ids: [], total: 0 }
    }
  }

  // ---------------------------------------------------------------------------
  // Public API — Stream URL, Lyric, Cover
  // ---------------------------------------------------------------------------

  /**
   * Get stream URL for a track. Optionally inject a cookie for VIP access.
   * Netease uses song_url_v1 (Enhanced API); Kugou uses kugouAuth; others still use Meting.
   */
  /** 注入 QQ 浏览器中继请求器（服务端启动时调用）。 */
  setQqRelayRequester(requester: QqRelayRequester | null): void {
    this.qqRelayRequester = requester
  }

  /** 设置是否强制先走浏览器中继（本地调试用）。 */
  setForceQqRelay(force: boolean): void {
    this.forceQqRelay = force
  }

  async getStreamUrl(source: MusicSource, urlId: string, bitrate = 320, cookie?: string): Promise<string | null> {
    const result = await this.getStreamUrlResult(source, urlId, bitrate, cookie)
    return result.url
  }

  /**
   * Detailed stream URL resolution with failure reason for better client hints.
   */
  async getStreamUrlResult(
    source: MusicSource,
    urlId: string,
    bitrate: number = 320,
    cookie?: string,
    options?: { bypassCache?: boolean },
  ): Promise<StreamUrlResult> {
    const bypassCache = Boolean(options?.bypassCache)

    // bandcamp 流 URL 带短时效 token，不读也不写缓存，每次播放实时解析
    if (source === 'bandcamp') {
      return this.getBandcampStreamUrlResult(urlId)
    }

    const cacheKey = `${source}:${urlId}:${bitrate}`
    if (bypassCache) {
      this.streamUrlCache.delete(cacheKey)
    } else if (!cookie) {
      // Skip cache when cookie is provided (VIP URLs are user-specific)
      const cached = this.streamUrlCache.get(cacheKey)
      if (cached) {
        logger.info(`Stream URL cache hit: ${source}/${urlId}`)
        return { url: cached }
      }
    }

    // Kugou: bypass @meting/core entirely — its kugou provider hardcodes
    // appid=1014 (iOS) but the QR login generates tokens under appid=1005
    // (Android).  Use kugouAuthService.getPlayUrl() with the correct appid.
    if (source === 'kugou') {
      try {
        const result = await kugouAuth.getPlayUrl(urlId, cookie)
        const url = normalizeStreamUrl(result.url || null)
        if (!cookie && url) {
          this.streamUrlCache.set(`${source}:${urlId}:${bitrate}`, url)
        }
        return url
          ? { url }
          : {
              url: null,
              reason: cookie ? 'upstream_failed' : 'login_required',
              detail: cookie ? '酷狗未返回播放链接' : '酷狗播放链接获取失败，可能需要登录',
            }
      } catch (err) {
        logger.error(`Kugou getPlayUrl failed for ${urlId}:`, err)
        return { url: null, reason: 'upstream_failed', detail: '酷狗播放链接请求异常' }
      }
    }

    if (source === 'netease') {
      return this.getNeteaseStreamUrlResult(urlId, bitrate, cookie)
    }

    if (source === 'tencent') {
      return this.getTencentStreamUrlResult(urlId, bitrate, cookie)
    }

    if (source === 'bilibili') {
      return this.getBilibiliStreamUrlResult(urlId, bitrate)
    }

    // YouTube：直链绑定服务端出口 IP，由 /api/music/youtube/stream 代理拉取。
    //
    // 缓存策略：yt-dlp 解析一次约 6.7s（实测稳定），若不缓存，每次切回同一首都要
    // 重新付这个代价。googlevideo URL 有效期约 6 小时（expire 参数），因此用 30 分钟
    // TTL 缓存是安全的——远小于有效期，且 URL 由本机解析、只由本机使用，不存在
    // 「跨 IP 使用他人 URL」的问题。
    if (source === 'youtube') {
      const ytCacheKey = 'youtube:' + urlId + ':' + bitrate
      if (bypassCache) {
        this.streamUrlCache.delete(ytCacheKey)
      } else {
        const ytCached = this.streamUrlCache.get(ytCacheKey)
        if (ytCached) {
          logger.info('Stream URL cache hit: youtube/' + urlId)
          return { url: ytCached }
        }
      }
      const ytResult = await youtube.resolveAudioStream(urlId, bitrate)
      if (ytResult.url) this.streamUrlCache.set(ytCacheKey, ytResult.url)
      return ytResult
    }
    try {
      let meting: MetingInstance
      if (cookie) {
        meting = new Meting(source)
        meting.format(true)
        meting.cookie(cookie)
      } else {
        meting = this.getInstance(source)
      }
      const raw = await withTimeout(meting.url(urlId, bitrate))
      if (raw === null || raw === undefined) {
        logger.warn(`URL fetch timeout for ${source}: ${urlId}`)
        return { url: null, reason: 'timeout', detail: '获取播放链接超时' }
      }
      let data: MetingJson
      try {
        data = JSON.parse(raw as string) as MetingJson
      } catch {
        return { url: null, reason: 'upstream_failed', detail: '播放链接响应无法解析' }
      }
      const url = normalizeStreamUrl((data.url as string) || null)

      if (!cookie && url) {
        this.streamUrlCache.set(`${source}:${urlId}:${bitrate}`, url)
      }

      if (url) return { url }
      return {
        url: null,
        reason: cookie ? 'vip_or_copyright' : 'login_required',
        detail: '平台未返回可用播放链接',
      }
    } catch (err) {
      logger.error(`Get URL failed for ${source}:`, err)
      return { url: null, reason: 'upstream_failed', detail: '获取播放链接失败' }
    }
  }

  private async getNeteaseAnonymousCookie(): Promise<string | null> {
    if (this.neteaseAnonymousCookie) return this.neteaseAnonymousCookie
    if (this.neteaseAnonymousCookiePromise) return this.neteaseAnonymousCookiePromise

    this.neteaseAnonymousCookiePromise = (async () => {
      try {
        const res = await withTimeout(
          (ncmApi as any).register_anonimous({ timestamp: Date.now() }),
          NETEASE_ANON_COOKIE_TIMEOUT_MS,
        )
        if (!res) {
          logger.warn('Netease register_anonimous timed out')
          return null
        }
        const cookie = cookieFromNcmResponse(res)
        if (cookie) {
          this.neteaseAnonymousCookie = cookie
          logger.info('Netease anonymous cookie registered')
          return cookie
        }
        logger.warn('Netease register_anonimous returned no cookie', {
          code: (res as any)?.body?.code,
        })
        return null
      } catch (err) {
        logger.error('Netease register_anonimous failed', err)
        return null
      } finally {
        this.neteaseAnonymousCookiePromise = null
      }
    })()

    return this.neteaseAnonymousCookiePromise
  }

  private async getNeteaseStreamUrlResult(urlId: string, bitrate: number, cookie?: string): Promise<StreamUrlResult> {
    await ensureNeteaseApiReady()
    const budget = new TimeBudget(NETEASE_TOTAL_BUDGET_MS)
    const levels = neteaseLevelsForBitrate(bitrate)
    let usedAnonymousCookie = false
    let activeCookie = cookie?.trim() || ''

    if (!activeCookie) {
      const anon = await this.getNeteaseAnonymousCookie()
      if (anon) {
        activeCookie = anon
        usedAnonymousCookie = true
      }
    }

    let lastEntry: Record<string, any> | undefined
    let sawTimeout = false

    /**
     * 按给定客户端 IP 声明跑一轮 song_url_v1 音质降级。
     * realIP 会写成真实的 X-Real-IP/X-Forwarded-For 请求头，让网易云按该 IP 判权。
     * 返回的 level 保持既有语义（实际命中的音质档位），不因走了哪条通道而变化。
     */
    const tryLevels = async (realIP?: string): Promise<{ url: string; level: string } | null> => {
      for (const level of levels) {
        if (budget.isExhausted()) {
          logger.warn(`Netease budget exhausted before level=${level}: ${urlId}`)
          break
        }
        try {
          const params: Record<string, unknown> = {
            id: urlId,
            level,
            timestamp: Date.now(),
          }
          if (activeCookie) params.cookie = activeCookie
          if (realIP) params.realIP = realIP

          const res = await withTimeout((ncmApi as any).song_url_v1(params), budget.remainingMs())
          if (!res) {
            sawTimeout = true
            logger.warn(`Netease song_url_v1 timeout: ${urlId} level=${level} realIP=${realIP ?? '-'}`)
            continue
          }

          const body = (res as any).body
          const entry = body?.data?.[0] as Record<string, any> | undefined
          lastEntry = entry
          const url = normalizeStreamUrl(entry?.url ? String(entry.url) : null)
          if (url) {
            logger.info(
              `Netease song_url_v1 ok: ${urlId} level=${level} anon=${usedAnonymousCookie} realIP=${realIP ?? '-'}`,
            )
            return { url, level }
          }

          logger.warn(`Netease song_url_v1 empty url: ${urlId} level=${level} realIP=${realIP ?? '-'}`, {
            code: body?.code,
            fee: entry?.fee,
            songCode: entry?.code,
            freeTrial: Boolean(entry?.freeTrialInfo),
          })
        } catch (err) {
          logger.error(`Netease song_url_v1 failed for ${urlId} level=${level}`, err)
        }
      }
      return null
    }

    // -----------------------------------------------------------------------
    // 通道 1：声明中国大陆客户端 IP。香港/海外内核的主要恢复通道（实测 10/10）。
    // -----------------------------------------------------------------------
    const pinned = await tryLevels(NETEASE_REAL_IP_FALLBACK)
    if (pinned) {
      if (!cookie) {
        this.streamUrlCache.set(`netease:${urlId}:${bitrate}`, pinned.url)
      }
      return { url: pinned.url, usedAnonymousCookie, level: pinned.level }
    }

    // -----------------------------------------------------------------------
    // 通道 2：不带 IP 声明。大陆 IP 直接可用时这是最干净的路径，
    // 也让「海外全站拒绝」之外的场景保留原有行为与原分类语义。
    // 带用户 cookie 时不重复：user-scoped 请求已经由完整凭据判权，再补一轮无 IP 无益。
    // -----------------------------------------------------------------------
    if (!cookie) {
      const direct = await tryLevels()
      if (direct) {
        this.streamUrlCache.set(`netease:${urlId}:${bitrate}`, direct.url)
        return { url: direct.url, usedAnonymousCookie, level: direct.level }
      }
    }

    // -----------------------------------------------------------------------
    // 通道 3：解灰兜底（song_url_match + unblock song_url_v1）。
    // 第三方解灰服务自身无超时，必须靠独立的小额预算硬性截断，否则单曲可挂到 46s。
    // -----------------------------------------------------------------------
    const matched = await this.getNeteaseMatchedStreamUrl(urlId, activeCookie || undefined, budget)
    if (matched.url) {
      if (!cookie) {
        this.streamUrlCache.set(`netease:${urlId}:${bitrate}`, matched.url)
      }
      logger.info(`Netease song_url_match ok: ${urlId}`)
      return {
        url: matched.url,
        usedAnonymousCookie,
        level: matched.level ?? 'match',
      }
    }

    if (sawTimeout && !lastEntry) {
      return {
        url: null,
        reason: 'timeout',
        detail: '网易云播放链接请求超时',
        usedAnonymousCookie,
      }
    }

    const reason = classifyNeteaseStreamFailure(lastEntry, Boolean(cookie))
    return {
      url: null,
      reason,
      detail:
        reason === 'login_required'
          ? '网易云需要登录后才能播放该歌曲'
          : reason === 'vip_or_copyright'
            ? '网易云版权或 VIP 限制，无法获取播放链接'
            : '网易云未返回可用播放链接',
      usedAnonymousCookie,
    }
  }

  private async getNeteaseMatchedStreamUrl(
    urlId: string,
    cookie?: string,
    totalBudget?: TimeBudget,
  ): Promise<{ url: string | null; level?: string }> {
    // 解灰通道自身再加一层硬预算，同时受单曲总预算约束。
    const budget = new TimeBudget(
      Math.min(NETEASE_UNBLOCK_TOTAL_BUDGET_MS, totalBudget?.remainingMs() ?? NETEASE_UNBLOCK_TOTAL_BUDGET_MS),
    )
    try {
      const params: Record<string, unknown> = {
        id: urlId,
        timestamp: Date.now(),
      }
      if (cookie) params.cookie = cookie

      // Preferred Enhanced endpoint for unlock/match recovery.
      if (typeof (ncmApi as any).song_url_match === 'function' && !budget.isExhausted()) {
        const res = await withTimeout(
          (ncmApi as any).song_url_match(params),
          Math.min(NETEASE_UNBLOCK_TIMEOUT_MS, budget.remainingMs()),
        )
        const body = (res as any)?.body
        const fromDataField = typeof body?.data === 'string' ? body.data : null
        const fromArray = Array.isArray(body?.data) ? body.data[0]?.url : null
        const url = normalizeStreamUrl(fromDataField || fromArray || body?.url || null)
        if (url) return { url, level: 'match' }
      }

      // Fallback: song_url_v1 with unblock=true (uses Enhanced unblockmusic-utils).
      // 实测第三方解灰在这些音源上长期挂起：每个 level 只给剩余预算，耗尽即放弃。
      for (const level of ['exhigh', 'standard'] as const) {
        if (budget.isExhausted()) {
          logger.warn(`Netease unblock budget exhausted: ${urlId} level=${level}`)
          break
        }
        const res = await withTimeout(
          (ncmApi as any).song_url_v1({
            id: urlId,
            level,
            unblock: 'true',
            timestamp: Date.now(),
            ...(cookie ? { cookie } : {}),
          }),
          Math.min(NETEASE_UNBLOCK_TIMEOUT_MS, budget.remainingMs()),
        )
        const entry = (res as any)?.body?.data?.[0]
        const url = normalizeStreamUrl(entry?.url ? String(entry.url) : null)
        if (url) return { url, level: `match:${level}` }
      }
    } catch (err) {
      logger.error(`Netease song_url_match failed for ${urlId}`, err)
    }
    return { url: null }
  }

  // ---------------------------------------------------------------------------
  // Tencent (QQ 音乐) stream resolution — vkey 新接口
  // ---------------------------------------------------------------------------

  /**
   * QQ Music 已限制旧版 `vkey.GetVkeyServer`（@meting/core 所用）返回空结果。
   * 当前可用的是 musicu.fcg 的 `music.vkey.GetVkey` / `UrlGetVkey`：匿名请求只能解锁
   * 128kbps 档位，更高音质与 VIP 曲目需要登录 cookie。
   */
  private async getTencentStreamUrlResult(urlId: string, bitrate: number, cookie?: string): Promise<StreamUrlResult> {
    const candidates = tencentFileCandidatesForBitrate(bitrate)
    const uin = cookie?.match(/uin=(\d+)/)?.[1] ?? '0'

    // media_mid 与歌曲 mid 常常不同。播放前若 registry 没有有效值，主动补全并写回，
    // 避免旧队列跨容器重启后用 songMid 发出“成功但不存在”的 purl。
    const rawRegistryMediaMid = this.trackRegistry.get(`tencent:${urlId}`)?.mediaMid
    let mediaMid = this.safeTencentMediaMid(rawRegistryMediaMid)
    if (!mediaMid) {
      // fetchTencentMediaMid 内部的 fetchTencentTrackById 会调用 registerTracks，
      // 但响应可能没有 mediaMid；显式写回可保证恢复值落在 registry。
      mediaMid = this.safeTencentMediaMid(await this.fetchTencentMediaMid(urlId))
      if (mediaMid) this.registerTencentMediaMid(urlId, mediaMid)
    }
    let registryMediaMid = mediaMid || urlId
    // 无法从详情恢复时仍沿用旧行为，以 songMid 发起最后尝试。

    // 本地调试（TENCENT_FORCE_RELAY=1）：跳过服务器直连，强制先走浏览器中继
    let relayAttempted = false
    if (this.forceQqRelay) {
      relayAttempted = true
      const forced = await this.tryTencentRelay(urlId, registryMediaMid, candidates)
      if (forced) {
        if (!cookie) this.streamUrlCache.set(`tencent:${urlId}:${bitrate}`, forced)
        logger.info(`Tencent vkey ok (relay forced): ${urlId}`)
        return { url: forced }
      }
    }
    const first = await this.callTencentVkey(urlId, registryMediaMid, candidates, uin, cookie)
    if (first.url) {
      if (!cookie) this.streamUrlCache.set(`tencent:${urlId}:${bitrate}`, first.url)
      return first
    }

    // 直连「超时」不再是提前返回的理由：超时通常正是需要中继的场景（服务器 IP 被
    // 风控/不可达），过早返回会让中继永远没有机会。分类在最后统一决定。
    const timedOut = first.reason === 'timeout'

    // 权限拒绝（104003/104013）与 media_mid 无关；已在播放前成功恢复时也不再重复拉详情。
    const denied = first.upstreamCode === 104003 || first.upstreamCode === 104013
    if (!denied && !timedOut && registryMediaMid === urlId) {
      // 播放前恢复失败时仍保留 vkey 失败后的重试通道。
      const detailMediaMid = this.safeTencentMediaMid(await this.fetchTencentMediaMid(urlId))
      if (detailMediaMid && detailMediaMid !== registryMediaMid) {
        registryMediaMid = detailMediaMid
        this.registerTencentMediaMid(urlId, detailMediaMid)
        const retry = await this.callTencentVkey(urlId, detailMediaMid, candidates, uin, cookie)
        if (retry.url) {
          if (!cookie) this.streamUrlCache.set(`tencent:${urlId}:${bitrate}`, retry.url)
          return retry
        }
        if (retry.upstreamCode) first.upstreamCode = retry.upstreamCode
      }
    }

    // 浏览器中继兜底：服务器直连全部失败后，让已开启中继的成员浏览器代为请求。
    const relayed = relayAttempted ? null : await this.tryTencentRelay(urlId, registryMediaMid, candidates)
    if (relayed) {
      if (!cookie) this.streamUrlCache.set(`tencent:${urlId}:${bitrate}`, relayed)
      logger.info(`Tencent vkey ok (relay): ${urlId}`)
      return { url: relayed }
    }
    // 直连仅以「超时」告负且中继也没救回来时，保留超时分类（比 upstream_failed
    // 更贴近事实：上游根本没答复，不是明确拒绝）。
    if (timedOut) {
      return { url: null, reason: 'timeout', detail: 'QQ 音乐播放链接请求超时' }
    }
    return this.classifyTencentStreamFailure(first.upstreamCode, cookie)
  }

  private classifyTencentStreamFailure(upstreamCode: number | undefined, cookie?: string): StreamUrlResult {
    const denied = upstreamCode === 104003 || upstreamCode === 104013
    return {
      url: null,
      reason: denied ? (cookie ? 'vip_or_copyright' : 'login_required') : 'upstream_failed',
      detail: denied
        ? cookie
          ? 'QQ 音乐版权或 VIP 限制，无法获取播放链接'
          : 'QQ 音乐需要登录后才能播放该歌曲'
        : 'QQ 音乐未返回可用播放链接',
    }
  }

  /**
   * 浏览器中继：构造旧版 vkey 的 JSONP 请求，交给已开启中继的客户端代为执行。
   * 仅返回可用的播放链接；失败返回 null（由上层保持原分类提示）。
   */
  private async tryTencentRelay(
    songMid: string,
    rawMediaMid: string,
    candidates: TencentFileType[],
  ): Promise<string | null> {
    if (!this.qqRelayRequester) return null
    const parsedMediaMid = this.safeTencentMediaMid(rawMediaMid)
    if (!parsedMediaMid) {
      logger.warn(`Tencent invalid media_mid rejected before relay: ${songMid}`)
      return null
    }
    const mediaMid = parsedMediaMid
    try {
      const filenames = candidates.map((c) => `${c.code}${mediaMid}${c.ext}`)
      const legacyPayload = {
        req_0: {
          module: 'vkey.GetVkeyServer',
          method: 'CgiGetVkey',
          param: {
            guid: String(Math.floor(1e9 + Math.random() * 9e9)),
            songmid: filenames.map(() => songMid),
            filename: filenames,
            songtype: filenames.map(() => 0),
            uin: '0',
            loginflag: 1,
            platform: '20',
          },
        },
      }
      const callback = `__vinylQqRelay_${customAlphabet(RELAY_CALLBACK_ALPHABET, 12)()}`
      const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&callback=${callback}&data=${encodeURIComponent(JSON.stringify(legacyPayload))}`
      const data = await this.qqRelayRequester(url)
      if (data === null || data === undefined) {
        logger.warn(`Tencent relay returned no data: ${songMid} media=${mediaMid} files=${filenames.join(',')}`)
        return null
      }
      const resolved = await this.resolveTencentVkeyAttempt(Promise.resolve(data as Record<string, any>))
      // 中继「回传成功」但拿不到 purl 是最难排查的情形：请求本身没报错，却没有任何
      // 可用链接。把 QQ 返回的档位/结果码打出来，才能区分「凭证无权」与「档位不匹配」。
      if (!resolved.url) {
        const relData = (data as any)?.req?.data ?? (data as any)?.req_0?.data
        const codes = Array.isArray(relData?.midurlinfo)
          ? relData.midurlinfo.map((e: any) => `${String(e?.filename ?? '?')}:${Number(e?.result ?? 0)}`).join(' ')
          : 'no midurlinfo'
        // relayedUin is only the request-parameter echo (we send uin='0'); it does
        // not prove whether the browser relay carried a cookie identity. The
        // identity actually appears in a usable purl's uin query parameter.
        const purlHasIdentity = Array.isArray(relData?.midurlinfo)
          ? relData.midurlinfo.some((entry: any) => typeof entry?.purl === 'string' && /[?&]uin=\d+/.test(entry.purl))
          : false
        logger.warn(
          `Tencent relay returned no usable purl: ${songMid} media=${mediaMid} relayedUin=${relData?.uin ? 'present' : 'absent'} purlUin=${purlHasIdentity ? 'present' : 'absent'} results=[${codes}]`,
        )
        return null
      }
      return resolved.url
    } catch (err) {
      logger.error(`Tencent relay failed for ${songMid}:`, err)
      return null
    }
  }

  /** 针对给定 media_mid 调用一次当前 QQ 音乐 vkey 接口。 */
  /**
   * 针对给定 media_mid 依次尝试三个 vkey 通道（与网易云 song_url_v1 → song_url_match
   * 同级的 fallback 策略）：
   * 1. 明文 musicu.fcg `music.vkey.GetVkey`（新版，国内正常）；海外 IP 返回 500001；
   * 2. 签名版 musics.fcg 同一模块（海外 IP 可到达，匿名返回 104003，登录后可解锁）；
   * 3. 旧版 `vkey.GetVkeyServer`（musicu.fcg GET，海外 IP 实测可用）。
   */
  private async callTencentVkey(
    songMid: string,
    rawMediaMid: string,
    candidates: TencentFileType[],
    uin: string,
    cookie?: string,
  ): Promise<StreamUrlResult & { upstreamCode?: number }> {
    // Defense in depth: every mediaMid reaching filename construction passes
    // through the same strict whitelist as client-supplied refs.
    const parsedMediaMid = this.safeTencentMediaMid(rawMediaMid)
    if (!parsedMediaMid) {
      logger.warn(`Tencent invalid media_mid rejected before vkey: ${songMid}`)
      return { url: null, reason: 'upstream_failed', detail: 'QQ 音乐 media_mid 无效' }
    }
    const mediaMid = parsedMediaMid
    const filenames = candidates.map((c) => `${c.code}${mediaMid}${c.ext}`)
    const songmids = filenames.map(() => songMid)
    const songtypes = filenames.map(() => 0)
    const guid = String(Math.floor(1e9 + Math.random() * 9e9))
    const baseHeaders: Record<string, string> = {
      Referer: 'https://y.qq.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    }
    if (cookie) baseHeaders.Cookie = cookie

    // 1) 明文 musicu.fcg
    const plainPayload = {
      comm: { ct: '6', cv: '80600', tmeAppID: 'qqmusic' },
      req: {
        module: 'music.vkey.GetVkey',
        method: 'UrlGetVkey',
        param: { uin, filename: filenames, guid, songmid: songmids, songtype: songtypes, ctx: 0 },
      },
    }
    let resolved = await this.resolveTencentVkeyAttempt(
      this.safeTencentFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(plainPayload),
      }),
    )
    if (resolved.url) {
      logger.info(`Tencent vkey ok (plain): ${songMid} media=${mediaMid} uin=${uin || 'anon'}`)
      return { url: resolved.url }
    }
    if (resolved.timeout) return { url: null, reason: 'timeout', detail: 'QQ 音乐播放链接请求超时' }
    const firstCode = resolved.upstreamCode

    // 2) 签名版 musics.fcg
    const signedData = {
      comm: { cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0 },
      req: {
        module: 'music.vkey.GetVkey',
        method: 'UrlGetVkey',
        param: { uin, filename: filenames, guid, songmid: songmids, songtype: songtypes, ctx: 0 },
      },
    }
    const sign = tencentAuth.createTencentSign(signedData)
    resolved = await this.resolveTencentVkeyAttempt(
      this.safeTencentFetch(`https://u.y.qq.com/cgi-bin/musics.fcg?sign=${sign}`, {
        method: 'POST',
        headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(signedData),
      }),
    )
    if (resolved.url) {
      logger.info(`Tencent vkey ok (signed): ${songMid} media=${mediaMid} uin=${uin || 'anon'}`)
      return { url: resolved.url }
    }
    if (resolved.timeout) return { url: null, reason: 'timeout', detail: 'QQ 音乐播放链接请求超时' }
    const secondCode = resolved.upstreamCode || firstCode

    // 3) 旧版 vkey.GetVkeyServer（GET，海外 IP 实测可用）
    const legacyPayload = {
      req_0: {
        module: 'vkey.GetVkeyServer',
        method: 'CgiGetVkey',
        param: { guid, songmid: songmids, filename: filenames, songtype: songtypes, uin, loginflag: 1, platform: '20' },
      },
    }
    const legacyUrl = `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&platform=yqq.json&needNewCode=0&data=${encodeURIComponent(JSON.stringify(legacyPayload))}`
    resolved = await this.resolveTencentVkeyAttempt(
      this.safeTencentFetch(legacyUrl, { method: 'GET', headers: baseHeaders }),
    )
    if (resolved.url) {
      logger.info(`Tencent vkey ok (legacy): ${songMid} media=${mediaMid} uin=${uin || 'anon'}`)
      return { url: resolved.url }
    }
    if (resolved.timeout) return { url: null, reason: 'timeout', detail: 'QQ 音乐播放链接请求超时' }
    const upstreamCode = resolved.upstreamCode || secondCode

    logger.warn(`Tencent vkey empty across all channels: ${songMid} media=${mediaMid}`, { upstreamCode })
    return { url: null, reason: 'upstream_failed', detail: 'QQ 音乐未返回可用播放链接', upstreamCode }
  }

  /** 统一解析三种 vkey 响应形态（req.data / req_0.data），并吞掉网络异常。 */
  private async resolveTencentVkeyAttempt(
    fetchPromise: Promise<Record<string, any> | null>,
  ): Promise<{ url: string | null; upstreamCode: number; timeout: boolean }> {
    let response: Record<string, any> | null = null
    try {
      response = await fetchPromise
    } catch (err) {
      logger.error('Tencent vkey request failed:', err)
      return { url: null, upstreamCode: 0, timeout: false }
    }
    if (!response) return { url: null, upstreamCode: 0, timeout: true }

    const data = (response as any)?.req?.data ?? (response as any)?.req_0?.data
    const urlinfo: Array<Record<string, any>> = Array.isArray(data?.midurlinfo) ? data.midurlinfo : []
    let upstreamCode = 0
    for (const entry of urlinfo) {
      const result = Number(entry?.result ?? 0)
      if (result !== 0) {
        if (upstreamCode === 0) upstreamCode = result
        continue
      }
      const purl = typeof entry?.purl === 'string' ? entry.purl : ''
      if (purl) {
        const sip =
          Array.isArray(data?.sip) && data.sip.length > 0 ? String(data.sip[0]) : TENCENT_STREAM_FALLBACK_DOMAIN
        const url = normalizeStreamUrl(`${sip}${purl}`)
        if (url) return { url, upstreamCode: 0, timeout: false }
      }
    }
    return { url: null, upstreamCode, timeout: false }
  }

  /** withTimeout 包装的 JSON fetch：超时返回 null。 */
  private safeTencentFetch(url: string, init: RequestInit): Promise<Record<string, any> | null> {
    return withTimeout(fetch(url, init).then((res) => res.json() as Promise<Record<string, any>>))
  }

  /**
   * 通过当前可用的 track-info 接口获取 media_mid。
   * 旧版 UniformRuleClass 已被风控（500003），UniformRuleCtrl 是现行客户端使用的模块。
   */
  /** 签名版 musicu 请求（musics.fcg，zzc 签名）。 */
  private async signedTencentRequest(req: Record<string, unknown>): Promise<Record<string, any> | null> {
    const data = {
      comm: { cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', notice: 0 },
      req,
    }
    const sign = tencentAuth.createTencentSign(data)
    const url = `https://u.y.qq.com/cgi-bin/musics.fcg?sign=${sign}`
    return withTimeout(
      fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          Referer: 'https://y.qq.com/',
        },
        body: JSON.stringify(data),
      }).then((res) => res.json() as Promise<Record<string, any>>),
    )
  }

  /** 通过单曲详情接口恢复 media_mid（明文 → 签名 → 旧版逐级降级）。 */
  private async fetchTencentMediaMid(mid: string): Promise<string | null> {
    const track = await this.fetchTencentTrackById(mid)
    return this.safeTencentMediaMid(track?.mediaMid)
  }

  async getLyric(source: LyricQuerySource, lyricId: string): Promise<LyricResult> {
    const cacheKey = `${source}:${lyricId}`
    const cached = this.lyricCache.get(cacheKey)
    if (cached) {
      logger.info(`Lyric cache hit: ${source}/${lyricId}`)
      return cached
    }

    const empty: LyricResult = { lyric: '', tlyric: '', romalrc: '', yrc: '' }
    if (source === 'bilibili') return empty

    if (source === 'lrclib') {
      const record = await lrclib.getLrclibById(lyricId)
      const lyricText = record?.syncedLyrics?.trim() || record?.plainLyrics?.trim() || ''
      if (!lyricText) return empty
      const result: LyricResult = { ...empty, lyric: lyricText }
      this.lyricCache.set(cacheKey, result)
      return result
    }

    // YouTube：**刻意不提供歌词**。
    //
    // YouTube Music 的歌词接口只返回纯文本，没有任何时间轴；而本项目的渲染链路
    // （AMLL LyricPlayer）按时间轴驱动高亮与滚动。曾试过「按曲目时长把歌词行均分
    // 成 LRC」，但歌曲前奏长度差异极大（有的 3 秒、有的 20 秒），合成时间轴必然
    // 与实际演唱错位——实测会提前两整句，用户会跟着错拍。
    //
    // 结论：**错位的歌词比没有歌词更糟**，因此这里直接返回空，UI 显示「暂无歌词」。
    // 若将来接入带真实时间轴的歌词源（如 Musixmatch timed lyrics），再把
    // youtube.fetchLyrics() 的合成路径替换为真实时间轴即可。
    if (source === 'youtube') return empty

    // bandcamp：歌词是艺人可选填写，部分内嵌在 tralbum trackinfo 里；尽力提取，缺省为空
    if (source === 'bandcamp') {
      const cachedMeta = this.trackRegistry.get(`bandcamp:${lyricId}`)
      const pageUrl = cachedMeta?.urlId
      if (!pageUrl) return empty
      const page = await this.fetchBandcampPage(normalizeBandcampPageUrl(pageUrl))
      if (page.kind !== 'ok') return empty
      const lyric = parseBandcampTralbum(page.html)?.trackinfo?.[0]?.lyrics
      if (typeof lyric === 'string' && lyric.trim()) {
        const result = { ...empty, lyric }
        this.lyricCache.set(cacheKey, result)
        return result
      }
      return empty
    }

    try {
      let result: { lyric: string; tlyric: string; romalrc: string; yrc: string; wordByWord?: AmllLyricLine[] } = {
        ...empty,
      }

      if (source === 'netease') {
        // 使用 ncmApi.lyric_new 获取包含逐词歌词 (YRC) 的完整响应
        const res = await withTimeout(ncmApi.lyric_new({ id: lyricId }))
        if (!res?.body) {
          logger.warn(`Lyric fetch timeout for ${source}: ${lyricId}`)
          return empty
        }
        const body = res.body
        result = {
          lyric: (body.lrc?.lyric as string) || '',
          tlyric: (body.tlyric?.lyric as string) || '',
          romalrc: ((body.romalrc as Record<string, unknown> | undefined)?.lyric as string) || '',
          yrc: (body.yrc?.lyric as string) || '',
        }
        if (result.yrc) {
          logger.info(`YRC lyric found for netease:${lyricId}`)
        }
      } else if (source === 'kugou') {
        // 酷狗：Meting 获取 LRC + kugou-lrc 获取 KRC 逐字歌词
        const meting = this.getInstance(source)
        const raw = await withTimeout(meting.lyric(lyricId))
        if (raw === null || raw === undefined) {
          logger.warn(`Lyric fetch timeout for ${source}: ${lyricId}`)
          return empty
        }
        try {
          const data = JSON.parse(raw as string) as MetingJson
          result = {
            lyric: (data.lyric as string) || '',
            tlyric: (data.tlyric as string) || '',
            romalrc: '',
            yrc: '',
          }
        } catch {
          return empty
        }
        // 尝试获取 KRC 逐字歌词
        try {
          const krcInfo = await withTimeout(kugouLrcGet({ hash: lyricId, fmt: Format.krc }))
          if (krcInfo?.items?.length) {
            result.wordByWord = krcToAmllLines(krcInfo)
            logger.info(`KRC lyric found for kugou:${lyricId}`)
          }
        } catch {
          /* 静默回退到 LRC */
        }
      } else {
        // QQ 音乐：使用 Meting 默认流程
        const meting = this.getInstance(source)
        const raw = await withTimeout(meting.lyric(lyricId))
        if (raw === null || raw === undefined) {
          logger.warn(`Lyric fetch timeout for ${source}: ${lyricId}`)
          return empty
        }
        try {
          const data = JSON.parse(raw as string) as MetingJson
          result = {
            lyric: (data.lyric as string) || '',
            tlyric: (data.tlyric as string) || '',
            romalrc: '',
            yrc: '',
          }
        } catch {
          return empty
        }
      }

      this.lyricCache.set(cacheKey, result)
      return result
    } catch (err) {
      logger.error(`Get lyric failed for ${source}:`, err)
      return empty
    }
  }

  async getCover(source: MusicSource, picId: string, size = 300): Promise<string> {
    const cacheKey = `${source}:${picId}:${size}`
    const cached = this.coverCache.get(cacheKey)
    if (cached !== undefined) {
      return cached
    }
    if (source === 'bilibili' || source === 'bandcamp') return ''

    try {
      if (source === 'kugou') {
        const cover = await kugouAuth.getCover(picId)
        if (cover) {
          this.coverCache.set(cacheKey, cover)
        }
        return cover
      }

      const meting = this.getInstance(source)
      const raw = await withTimeout(meting.pic(picId, size))
      if (raw === null || raw === undefined) {
        logger.warn(`Cover fetch timeout for ${source}: ${picId}`)
        return ''
      }
      let data: MetingJson
      try {
        data = JSON.parse(raw as string) as MetingJson
      } catch {
        return ''
      }
      const url = (data.url as string) || ''

      this.coverCache.set(cacheKey, url)
      return url
    } catch (err) {
      logger.error(`Get cover failed for ${source}:`, err)
      return ''
    }
  }

  // ---------------------------------------------------------------------------
  // Public API — Single Track by ID
  // ---------------------------------------------------------------------------

  /**
   * Fetch a single track by its platform sourceId.
   * Checks the track registry first, then falls back to platform-specific APIs.
   * Returns a Track with a fresh nanoid id, or null if not found.
   */
  async getTrackById(source: MusicSource, sourceId: string, cookie?: string | null): Promise<Track | null> {
    // 1. Check registry
    const registryKey = `${source}:${sourceId}`
    const cached = this.trackRegistry.get(registryKey)
    if (cached && !cached.refOnly) {
      logger.info(`Track ID lookup cache hit: ${source}/${sourceId}`)
      return { ...cached, id: nanoid() }
    }

    logger.info(`Track ID lookup cache miss: ${source}/${sourceId}, fetching from platform`)

    try {
      let track: Track | null = null

      switch (source) {
        case 'netease':
          track = await this.fetchNeteaseTrackById(sourceId)
          break
        case 'tencent':
          track = await this.fetchTencentTrackById(sourceId)
          break
        case 'kugou':
          if (isKugouShortCode(sourceId)) {
            logger.info(`Kugou short code detected: ${sourceId}`)
            const resolved = await resolveKugouShortCode(sourceId)
            track = await this.fetchKugouTrackById(resolved.hash)

            const resolvedArtists = resolved.singerName
              .split(/[、,，&]/)
              .map((artist) => artist.trim())
              .filter(Boolean)

            if (!track) {
              track = {
                id: nanoid(),
                title: resolved.songName || 'Unknown',
                artist: resolvedArtists.length > 0 ? resolvedArtists : ['Unknown'],
                album: resolved.albumName || '',
                duration: resolved.duration,
                cover: '',
                source: 'kugou',
                sourceId: resolved.hash,
                urlId: resolved.hash,
                lyricId: resolved.hash,
                picId: resolved.hash,
              }
            } else {
              if ((!track.title || track.title === 'Unknown') && resolved.songName) track.title = resolved.songName
              if (
                (track.artist.length === 0 || track.artist.every((artist) => artist === 'Unknown')) &&
                resolvedArtists.length > 0
              ) {
                track.artist = resolvedArtists
              }
              if (!track.album && resolved.albumName) track.album = resolved.albumName
              if (!track.duration && resolved.duration) track.duration = resolved.duration
            }
            break
          }
          track = await this.fetchKugouTrackById(sourceId)
          break
        case 'bilibili':
          track = await this.fetchBilibiliTrackById(sourceId)
          break
        case 'bandcamp': {
          // 数字 ID 只能靠注册表（上方未命中即无法定位页面）；URL 形态入参现抓页面
          if (/^https?:\/\//i.test(sourceId) || /\.bandcamp\.com\//i.test(sourceId)) {
            const tracks = await this.fetchBandcampTracksFromPage(normalizeBandcampPageUrl(sourceId))
            track = tracks?.[0] ?? null
          }
          break
        }
        case 'youtube': {
          // 存档恢复只持久化 videoId（sourceId），元数据需回源 YouTube 补全
          const entry = await youtube.fetchVideoInfo(sourceId)
          if (entry) {
            const videoId = entry.videoId || sourceId
            track = {
              id: nanoid(),
              title: entry.title,
              artist: entry.artists,
              album: entry.album,
              duration: entry.duration,
              cover: entry.cover,
              source: 'youtube',
              sourceId: videoId,
              urlId: videoId,
              lyricId: videoId,
              ytKind: entry.kind,
            }
          }
          break
        }
        default:
          return null
      }

      if (track) {
        this.registerTracks([track])
        // Resolve cover if missing
        if (!track.cover && track.picId) {
          await this.batchResolveCover([track], source)
        }
      }

      return track
    } catch (err) {
      if (err instanceof KugouShortCodeError) throw err
      logger.error(`getTrackById failed for ${source}/${sourceId}:`, err)
      return null
    }
  }

  /**
   * Fetch a single Netease track by song ID via ncmApi.song_detail.
   */
  private async fetchNeteaseTrackById(songId: string): Promise<Track | null> {
    try {
      const res = await withTimeout(ncmApi.song_detail({ ids: songId, timestamp: Date.now() }), 15_000)

      if (res === null) {
        logger.warn(`Netease song_detail timeout: ${songId}`)
        return null
      }

      const songs = res?.body?.songs
      if (!Array.isArray(songs) || songs.length === 0) {
        logger.warn(`Netease song_detail returned empty: ${songId}`, { code: res?.body?.code })
        return null
      }

      return this.rawToTrack(songs[0] as Record<string, unknown>, 'netease')
    } catch (err) {
      logger.error(`Netease song_detail failed: ${songId}`, err)
      return null
    }
  }

  /**
   * Fetch a single Tencent track by song mid via QQ Music Desktop API.
   */
  /**
   * Fetch a single Tencent track by song mid.
   * 主路径为新版 UniformRuleCtrl（明文 musicu.fcg）；海外 IP 被 500001 风控时
   * 依次降级到签名版 musics.fcg 与旧版 fcg_play_single_song（香港 IP 实测可用）。
   */
  private async fetchTencentTrackById(mid: string): Promise<Track | null> {
    const trackData = await this.fetchTencentTrackData(mid)
    if (!trackData) return null
    const track = this.rawToTrack({ musicData: trackData }, 'tencent')
    this.registerTracks([track])
    return track
  }

  private async fetchTencentTrackData(mid: string): Promise<Record<string, any> | null> {
    // 1) 明文 UniformRuleCtrl
    try {
      const url = 'https://u.y.qq.com/cgi-bin/musicu.fcg'
      const payload = {
        comm: { ct: '6', cv: '80600', tmeAppID: 'qqmusic' },
        'music.trackInfo.UniformRuleCtrl': {
          module: 'music.trackInfo.UniformRuleCtrl',
          method: 'CgiGetTrackInfo',
          param: { mids: [mid], types: [0], ctx: 0, client: 1, modify_stamp: [0] },
        },
      }
      const response = await withTimeout(
        fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Referer: 'https://y.qq.com',
            'User-Agent': 'QQ%E9%9F%B3%E4%B9%90/73222',
          },
          body: JSON.stringify(payload),
        }).then((res) => res.json() as Promise<Record<string, any>>),
      )
      if (!response) {
        logger.warn(`Tencent track info timeout: ${mid}`)
        return null
      }
      const result = response['music.trackInfo.UniformRuleCtrl']
      if (result?.code === 0 && result?.data?.tracks?.[0]) {
        return result.data.tracks[0] as Record<string, any>
      }
      logger.warn(`Tencent track info failed (plain): ${mid} code ${result?.code}`)
    } catch (err) {
      logger.error(`Tencent track info failed (plain): ${mid}`, err)
    }

    // 2) 签名版 musics.fcg
    try {
      const response = await this.signedTencentRequest({
        module: 'music.trackInfo.UniformRuleCtrl',
        method: 'CgiGetTrackInfo',
        param: { mids: [mid], types: [0], ctx: 0, client: 1, modify_stamp: [0] },
      })
      const track = response?.req?.data?.tracks?.[0]
      if (track) return track as Record<string, any>
      logger.warn(`Tencent track info failed (signed): ${mid}`)
    } catch (err) {
      logger.error(`Tencent track info failed (signed): ${mid}`, err)
    }

    // 3) 旧版 fcg_play_single_song（海外 IP 实测可用）
    try {
      const url = `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${encodeURIComponent(mid)}&platform=yqq&format=json`
      const response = await withTimeout(
        fetch(url, {
          headers: {
            Referer: 'https://y.qq.com',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
          },
        }).then((res) => res.json() as Promise<Record<string, any>>),
      )
      const list = (response as any)?.data
      if (Array.isArray(list) && list[0]) return list[0] as Record<string, any>
      logger.warn(`Tencent track info failed (legacy): ${mid}`)
    } catch (err) {
      logger.error(`Tencent track info failed (legacy): ${mid}`, err)
    }

    return null
  }

  /**
   * Fetch a single Kugou track by hash via the Kugou song info API.
   */
  private async fetchKugouTrackById(hash: string): Promise<Track | null> {
    try {
      const url = `https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${encodeURIComponent(hash)}`

      const response = await withTimeout(
        fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0',
            Referer: 'https://www.kugou.com',
          },
        }).then((res) => res.json() as Promise<Record<string, any>>),
      )

      if (!response || response.status !== 1 || !response.data) {
        logger.warn(`Kugou track info failed for hash ${hash}: status ${response?.status}`)
        return null
      }

      return this.rawToTrack(response.data, 'kugou')
    } catch (err) {
      logger.error(`Kugou track info failed: ${hash}`, err)
      return null
    }
  }

  // ---------------------------------------------------------------------------
  // Public API — Playlist (new: paginated)
  // ---------------------------------------------------------------------------

  /**
   * Ensure a playlist's track IDs are in the registry + index.
   * Does NOT resolve covers (that's deferred to getPlaylistPage).
   * Returns the full sourceId list and total count.
   */
  async fetchFullPlaylist(
    source: MusicSource,
    playlistId: string,
    playlistTotal?: number,
    cookie?: string | null,
    type: 'playlist' | 'album' = 'playlist',
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    const cacheKey = this.getPlaylistCacheKey(source, type, playlistId, cookie)

    // Check reference index — verify registry still has all tracks
    const indexed = this.playlistIndex.get(cacheKey)
    if (indexed) {
      if (maxTracks !== undefined && indexed.ids.length > maxTracks) {
        throw new PlaylistSearchLimitError(indexed.ids.length)
      }
      const allPresent = indexed.ids.every((id) => {
        const meta = this.trackRegistry.get(`${indexed.source}:${id}`)
        return meta !== undefined && !meta.refOnly
      })
      if (allPresent) {
        logger.info(`Playlist index hit: ${source}/${playlistId} (${indexed.ids.length} tracks)`)
        return { ids: indexed.ids, total: indexed.ids.length }
      }
      this.playlistIndex.delete(cacheKey)
      logger.info(`Playlist index stale (registry eviction): ${source}/${playlistId}`)
    }

    // Netease: use ncmApi.playlist_track_all to bypass Meting's 1000-track limit
    // bilibili 不支持歌单/专辑分页浏览
    if (source === 'bilibili') return { ids: [], total: 0 }
    // YouTube：专辑用 getAlbum、播放列表用 getPlaylist 一次性展开并注册
    if (source === 'youtube') {
      const resolvedKind = type === 'album' || playlistId.startsWith('MPREb_') ? 'album' : 'playlist'
      const entries = await youtube.resolveCollectionTracks(playlistId, resolvedKind)
      const tracks: Track[] = entries.map((e) => ({
        id: nanoid(),
        title: e.title,
        artist: e.artists,
        album: e.album,
        duration: e.duration,
        cover: e.cover,
        source: 'youtube' as const,
        sourceId: e.videoId,
        urlId: e.videoId,
        lyricId: e.videoId,
        ytKind: 'music' as const,
      }))
      this.registerTracks(tracks)
      if (tracks.length === 0) return { ids: [], total: 0 }
      const ids = tracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'youtube', ids })
      return { ids, total: ids.length }
    }
    // bandcamp 无歌单概念；专辑展开 = 抓专辑页一次注册全部曲目
    if (source === 'bandcamp') {
      if (type === 'album') {
        return this.fetchBandcampAlbum(playlistId, cacheKey, maxTracks)
      }
      return { ids: [], total: 0 }
    }
    if (source === 'netease') {
      if (type === 'album') {
        return this.fetchNeteaseAlbum(playlistId, cacheKey, maxTracks)
      }
      return this.fetchNeteasePlaylist(playlistId, cacheKey, cookie, maxTracks)
    }

    // Kugou: 发现页官方榜单使用 `rank:<rankid>` 虚拟 ID
    if (source === 'kugou') {
      if (playlistId.startsWith('rank:')) {
        return this.fetchKugouRank(playlistId.slice('rank:'.length), cacheKey, maxTracks)
      }
      if (type === 'album') {
        return this.fetchMetingPlaylist(source, playlistId, cacheKey, type, maxTracks)
      }
      const result = await this.fetchKugouPlaylist(playlistId, cacheKey, cookie, maxTracks)
      if (result.total > 0) return result
      logger.info(`Kugou native API returned empty for ${playlistId}, falling back to Meting`)
    }

    // Tencent: 发现页官方榜单使用 `toplist:<topId>` 虚拟 ID
    if (source === 'tencent') {
      if (playlistId.startsWith('toplist:')) {
        return this.fetchTencentToplist(playlistId.slice('toplist:'.length), cacheKey, maxTracks)
      }
      if (type === 'album') {
        return this.fetchMetingPlaylist(source, playlistId, cacheKey, type, maxTracks)
      }
      const result = await this.fetchTencentPlaylist(playlistId, cacheKey, cookie, maxTracks)
      if (result.total > 0) return result
      logger.info(`Tencent native API returned empty for ${playlistId}, falling back to Meting`)
    }

    // Fallback: use Meting raw mode
    return this.fetchMetingPlaylist(source, playlistId, cacheKey, type, maxTracks)
  }

  /**
   * Fetch full Netease playlist via ncmApi.playlist_track_all.
   * No 1000-track limit; returns full song data including duration/album/artist.
   */

  /** Fetch Netease album using ncmApi.album */
  private async fetchNeteaseAlbum(
    albumId: string,
    cacheKey: string,
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    try {
      const res = await withTimeout(ncmApi.album({ id: albumId, timestamp: Date.now() }), 30_000)
      if (res === null) {
        logger.warn(`Netease album timeout: ${albumId}`)
        return { ids: [], total: 0 }
      }

      const songs = res?.body?.songs
      if (!Array.isArray(songs) || songs.length === 0) {
        return { ids: [], total: 0 }
      }
      if (maxTracks !== undefined && songs.length > maxTracks) {
        throw new PlaylistSearchLimitError(songs.length)
      }

      const allTracks = songs.map((song: any) => this.rawToTrack(song, 'netease'))

      for (const t of allTracks) this.enrichFromRegistry(t)
      this.registerTracks(allTracks)

      const ids = allTracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'netease', ids })

      logger.info(`Netease album ${albumId}: ${ids.length} tracks`)
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError) throw err
      logger.error(`Netease album failed: ${albumId}`, err)
      return { ids: [], total: 0 }
    }
  }

  private async fetchNeteasePlaylist(
    playlistId: string,
    cacheKey: string,
    cookie?: string | null,
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    // Netease /api/v3/song/detail can't handle more than ~1000 IDs per request,
    // so we paginate through playlist_track_all in chunks of 1000.
    const CHUNK_SIZE = 1000
    // Independent of the client-provided total: prevents an abnormal upstream
    // that always returns a full page from causing an unbounded loop.
    const fetchLimit =
      maxTracks === undefined ? PLAYLIST_FETCH_HARD_MAX_TRACKS : Math.min(PLAYLIST_FETCH_HARD_MAX_TRACKS, maxTracks + 1)
    const baseParams = { id: playlistId, timestamp: Date.now(), ...(cookie ? { cookie } : {}) }

    try {
      const allTracks: Track[] = []
      let offset = 0

      while (offset < fetchLimit) {
        const requestLimit = Math.min(CHUNK_SIZE, fetchLimit - offset)
        const res = await withTimeout(ncmApi.playlist_track_all({ ...baseParams, limit: requestLimit, offset }), 60_000)

        if (res === null) {
          logger.warn(`Netease playlist_track_all timeout: ${playlistId} (offset=${offset})`)
          break
        }

        const songs = res?.body?.songs
        if (!Array.isArray(songs) || songs.length === 0) {
          if (offset === 0) {
            logger.warn(`Netease playlist_track_all empty: ${playlistId}`, { code: res?.body?.code })
            return { ids: [], total: 0 }
          }
          break
        }

        const chunk = songs.map((song: Record<string, unknown>) => this.rawToTrack(song, 'netease'))
        allTracks.push(...chunk)
        if (maxTracks !== undefined && allTracks.length > maxTracks) {
          throw new PlaylistSearchLimitError(allTracks.length)
        }

        // If we got fewer than requested, we've reached the end.
        if (songs.length < requestLimit) break
        offset += requestLimit
      }

      if (maxTracks === undefined && offset >= PLAYLIST_FETCH_HARD_MAX_TRACKS) {
        logger.warn(
          `Netease playlist reached hard fetch limit: ${playlistId} (${PLAYLIST_FETCH_HARD_MAX_TRACKS} tracks)`,
        )
      }

      if (allTracks.length === 0) return { ids: [], total: 0 }

      for (const t of allTracks) this.enrichFromRegistry(t)
      this.registerTracks(allTracks)

      const ids = allTracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'netease', ids })

      logger.info(
        `Netease playlist ${playlistId}: ${ids.length} tracks (via ncmApi, ${Math.ceil(ids.length / CHUNK_SIZE)} chunks)`,
      )
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError) throw err
      logger.error(`Netease playlist_track_all failed: ${playlistId}`, err)
      return { ids: [], total: 0 }
    }
  }

  /**
   * Fetch kugou playlist via native kugou API (global_collection_id).
   * Supports user playlists that Meting cannot access.
   */
  private async fetchKugouPlaylist(
    playlistId: string,
    cacheKey: string,
    cookie?: string | null,
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    try {
      const PAGE_SIZE = 300
      const allTracks: Track[] = []
      let page = 1
      let totalFromApi = 0
      let fetchedSongCount = 0
      let previousPageFingerprint: string | null = null

      // Paginate until all tracks are fetched
      while (true) {
        const { songs, total } = await kugouAuth.getPlaylistTracks(playlistId, page, PAGE_SIZE, cookie)
        totalFromApi = Math.max(totalFromApi, total)
        if (maxTracks !== undefined && total > maxTracks) {
          throw new PlaylistSearchLimitError(total)
        }

        if (songs.length === 0) break

        const pageFingerprint = fingerprintPlaylistPage(songs)
        if (pageFingerprint === previousPageFingerprint) {
          if (maxTracks !== undefined) throw new PlaylistPaginationError('kugou', playlistId, page)
          logger.warn(`Kugou playlist pagination repeated page ${page}: ${playlistId}`)
          break
        }
        previousPageFingerprint = pageFingerprint

        for (const song of songs) {
          if (maxTracks === undefined && fetchedSongCount >= PLAYLIST_FETCH_HARD_MAX_TRACKS) break

          fetchedSongCount++
          if (maxTracks !== undefined && fetchedSongCount > maxTracks) {
            throw new PlaylistSearchLimitError(fetchedSongCount)
          }

          const track = this.kugouSongToTrack(song)
          if (track) {
            allTracks.push(track)
          } else {
            logger.warn('Kugou playlist: skipping track with no hash', {
              playlistId,
              filename: String(song.filename || song.name || ''),
              hasHash: !!song.hash,
              keys: Object.keys(song).join(','),
            })
          }
        }

        logger.info(
          `Kugou playlist page ${page}: got ${songs.length}, total tracks so far ${allTracks.length}/${totalFromApi}`,
        )

        if (maxTracks === undefined && fetchedSongCount >= PLAYLIST_FETCH_HARD_MAX_TRACKS) {
          logger.warn(
            `Kugou playlist reached hard fetch limit: ${playlistId} (${PLAYLIST_FETCH_HARD_MAX_TRACKS} tracks)`,
          )
          break
        }

        // Upstream total can be absent or stale. Only an empty/short page is a
        // reliable end marker; total is used solely for early limit rejection
        // and progress logging.
        if (songs.length < PAGE_SIZE) break
        page++
      }

      if (allTracks.length === 0) return { ids: [], total: 0 }

      for (const t of allTracks) this.enrichFromRegistry(t)
      this.registerTracks(allTracks)

      const ids = allTracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'kugou', ids })

      logger.info(`Kugou playlist ${playlistId}: ${ids.length} tracks (via native API, ${page} pages)`)
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError || err instanceof PlaylistPaginationError) throw err
      logger.error(`Kugou playlist fetch failed: ${playlistId}`, err)
      return { ids: [], total: 0 }
    }
  }

  /**
   * Fetch Tencent playlist via native API.
   * Leverages the new encrypted-uin based getPlaylistTracks implementation.
   */
  private async fetchTencentPlaylist(
    playlistId: string,
    cacheKey: string,
    cookie?: string | null,
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    try {
      const PAGE_SIZE = 100
      const allTracks: Track[] = []
      let page = 1
      let fetchedSongCount = 0
      let previousPageFingerprint: string | null = null

      while (true) {
        const { songs, total } = await tencentAuth.getPlaylistTracks(playlistId, page, PAGE_SIZE, cookie)
        if (maxTracks !== undefined && total > maxTracks) {
          throw new PlaylistSearchLimitError(total)
        }

        if (songs.length === 0) break

        const pageFingerprint = fingerprintPlaylistPage(songs)
        if (pageFingerprint === previousPageFingerprint) {
          if (maxTracks !== undefined) throw new PlaylistPaginationError('tencent', playlistId, page)
          logger.warn(`Tencent playlist pagination repeated page ${page}: ${playlistId}`)
          break
        }
        previousPageFingerprint = pageFingerprint

        for (const song of songs) {
          if (maxTracks === undefined && fetchedSongCount >= PLAYLIST_FETCH_HARD_MAX_TRACKS) break

          fetchedSongCount++
          if (maxTracks !== undefined && fetchedSongCount > maxTracks) {
            throw new PlaylistSearchLimitError(fetchedSongCount)
          }

          const track = this.rawToTrack(song, 'tencent')
          if (track) allTracks.push(track)
        }

        if (maxTracks === undefined && fetchedSongCount >= PLAYLIST_FETCH_HARD_MAX_TRACKS) {
          logger.warn(
            `Tencent playlist reached hard fetch limit: ${playlistId} (${PLAYLIST_FETCH_HARD_MAX_TRACKS} tracks)`,
          )
          break
        }

        // Do not trust a missing or under-reported total to terminate paging.
        if (songs.length < PAGE_SIZE) break
        page++
      }

      if (allTracks.length === 0) return { ids: [], total: 0 }

      for (const t of allTracks) this.enrichFromRegistry(t)
      this.registerTracks(allTracks)

      const ids = allTracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'tencent', ids })

      logger.info(`Tencent playlist ${playlistId}: ${ids.length} tracks (via native API, ${page} pages)`)
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError || err instanceof PlaylistPaginationError) throw err
      logger.error(`Tencent playlist fetch failed: ${playlistId}`, err)
      return { ids: [], total: 0 }
    }
  }

  /** 获取 QQ 音乐官方榜单曲目（发现页 `toplist:<topId>` 虚拟歌单）。 */
  private async fetchTencentToplist(
    rawTopId: string,
    cacheKey: string,
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    const topId = Number(rawTopId)
    if (!Number.isInteger(topId) || topId <= 0) return { ids: [], total: 0 }

    try {
      const data = await tencentAuth.tencentApiRequest<{ songInfoList?: Record<string, unknown>[] }>({
        module: 'musicToplist.ToplistInfoServer',
        method: 'GetDetail',
        param: { topId, offset: 0, num: 100, period: '' },
      })
      const songs = Array.isArray(data?.songInfoList) ? data.songInfoList : []
      if (songs.length === 0) return { ids: [], total: 0 }
      if (maxTracks !== undefined && songs.length > maxTracks) {
        throw new PlaylistSearchLimitError(songs.length)
      }

      const tracks = songs.map((song) => {
        const track = this.rawToTrack(song, 'tencent')
        if (!track.cover && track.picId) {
          track.cover = `https://y.gtimg.cn/music/photo_new/T002R300x300M000${track.picId}.jpg`
        }
        return track
      })
      for (const t of tracks) this.enrichFromRegistry(t)
      this.registerTracks(tracks)

      const ids = tracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'tencent', ids })
      logger.info(`Tencent toplist ${topId}: ${ids.length} tracks`)
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError) throw err
      logger.error(`Tencent toplist fetch failed: ${topId}`, err)
      return { ids: [], total: 0 }
    }
  }

  /** 获取酷狗官方榜单曲目（发现页 `rank:<rankId>` 虚拟歌单）。 */
  private async fetchKugouRank(
    rawRankId: string,
    cacheKey: string,
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    const rankId = Number(rawRankId)
    if (!Number.isInteger(rankId) || rankId <= 0) return { ids: [], total: 0 }

    try {
      const url = `http://mobilecdnbj.kugou.com/api/v3/rank/song?version=9108&ranktype=1&plat=0&pagesize=100&area_code=1&page=1&rankid=${rankId}&with_res_tag=0`
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      })
      if (!res.ok) return { ids: [], total: 0 }
      const body = (await res.json()) as { data?: { info?: Record<string, unknown>[] } }
      const songs = Array.isArray(body?.data?.info) ? body.data.info : []
      if (songs.length === 0) return { ids: [], total: 0 }
      if (maxTracks !== undefined && songs.length > maxTracks) {
        throw new PlaylistSearchLimitError(songs.length)
      }

      const tracks: Track[] = []
      for (const song of songs) {
        const track = this.kugouSongToTrack(song)
        if (!track) continue
        const rawCover = String(
          song.album_sizable_cover ||
            (song.trans_param as Record<string, unknown> | undefined)?.union_cover ||
            '',
        )
        if (rawCover) {
          track.cover = rawCover.replace(/\{size\}/g, '400').replace(/^http:\/\//i, 'https://')
        }
        tracks.push(track)
      }
      if (tracks.length === 0) return { ids: [], total: 0 }

      for (const t of tracks) this.enrichFromRegistry(t)
      this.registerTracks(tracks)

      const ids = tracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source: 'kugou', ids })
      logger.info(`Kugou rank ${rankId}: ${ids.length} tracks`)
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError) throw err
      logger.error(`Kugou rank fetch failed: ${rankId}`, err)
      return { ids: [], total: 0 }
    }
  }

  /** Convert a kugou song object from getPlaylistTracks to a Track. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- external Kugou API response shape
  private kugouSongToTrack(song: Record<string, unknown>): Track | null {
    // Cast for convenient dynamic property access
    const song_ = song as Record<string, any>
    const hash = song_.hash || song_.audio_info?.hash || ''
    if (!hash) {
      logger.warn('kugouSongToTrack: no hash found', {
        hasHash: !!song_.hash,
        hasAudioInfo: !!song_.audio_info,
        filename: String(song_.filename || song_.name || ''),
        sampleKeys: Object.keys(song).slice(0, 10).join(','),
      })
      return null
    }

    // filename is typically "Artist - Title" or "Artist1、Artist2 - Title"
    const filename = String(song_.filename || song_.name || '')
    const parts = filename.split(' - ')
    const artistStr = parts.length > 1 ? parts[0].trim() : ''
    const artists = artistStr
      ? artistStr
          .split(/[、,，&]/)
          .map((a: string) => a.trim())
          .filter(Boolean)
      : []
    const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : filename

    // Duration: Kugou's native API returns seconds (e.g. 240), but some endpoints
    // return milliseconds (e.g. 240000). Threshold 100000 (~27 hours in seconds)
    // safely distinguishes the two — any value above it is assumed to be milliseconds.
    let duration = Number(song_.duration ?? song_.timelen ?? 0)
    if (duration > 100000) duration = Math.floor(duration / 1000)

    // VIP / privilege
    const privilege = song_.privilege ?? song_.pay_type ?? 0
    const isVip = privilege > 0

    return {
      id: nanoid(),
      source: 'kugou',
      sourceId: hash,
      title,
      artist: artists,
      album: String(song_.album_name || song_.remark || ''),
      duration,
      cover: '',
      lyricId: hash,
      urlId: hash,
      picId: hash,
      vip: isVip,
    }
  }

  /**
   * Fetch playlist via Meting raw mode — used for Tencent/Kugou.
   * Raw mode preserves VIP/pay fields and duration (format mode strips them).
   */
  private async fetchMetingPlaylist(
    source: MusicSource,
    playlistId: string,
    cacheKey: string,
    type: 'playlist' | 'album' = 'playlist',
    maxTracks?: number,
  ): Promise<{ ids: string[]; total: number }> {
    try {
      const meting = new Meting(source)
      const raw = await withTimeout(type === 'album' ? meting.album(playlistId) : meting.playlist(playlistId), 30_000)
      if (raw === null) {
        logger.warn(`Playlist fetch timeout for ${source}: ${playlistId}`)
        return { ids: [], total: 0 }
      }

      let rawData: MetingJson
      try {
        rawData = JSON.parse(raw as string) as MetingJson
      } catch {
        logger.error(`Playlist JSON parse failed for ${source}`, (raw as string)?.substring?.(0, 200))
        return { ids: [], total: 0 }
      }

      // For Tencent album, the path is data.getSongInfo, for Kugou it's data.info
      let path = PLAYLIST_PATHS[source]
      if (type === 'album') {
        if (source === 'tencent') path = 'data.getSongInfo'
        if (source === 'kugou') path = 'data.info'
      }
      const songs = this.navigatePath(rawData, path)
      if (!Array.isArray(songs) || songs.length === 0) return { ids: [], total: 0 }
      if (maxTracks !== undefined && songs.length > maxTracks) {
        throw new PlaylistSearchLimitError(songs.length)
      }

      const tracks = songs.map((song: MetingJson) => this.rawToTrack(song, source))
      for (const t of tracks) this.enrichFromRegistry(t)
      this.registerTracks(tracks)

      const ids = tracks.map((t) => t.sourceId)
      this.playlistIndex.set(cacheKey, { source, ids })

      logger.info(`Playlist ${playlistId} on ${source}: ${tracks.length} tracks (raw mode)`)
      return { ids, total: ids.length }
    } catch (err) {
      if (err instanceof PlaylistSearchLimitError) throw err
      logger.error(`Get playlist failed for ${source}:`, err)
      return { ids: [], total: 0 }
    }
  }

  /**
   * Get a paginated slice of a playlist's tracks.
   * Covers are resolved only for the requested page, not the entire playlist.
   * After resolution, covers are written back to the registry for future reuse.
   */
  async getPlaylistPage(
    source: MusicSource,
    playlistId: string,
    limit: number,
    offset: number,
    playlistTotal?: number,
    cookie?: string | null,
    type: 'playlist' | 'album' = 'playlist',
  ): Promise<{ tracks: Track[]; total: number; hasMore: boolean }> {
    if (playlistTotal !== undefined && playlistTotal > LIMITS.PLAYLIST_SEARCH_MAX_TRACKS) {
      throw new PlaylistSearchLimitError(playlistTotal)
    }

    const { ids, total } = await this.fetchFullPlaylist(
      source,
      playlistId,
      undefined,
      cookie,
      type,
      LIMITS.PLAYLIST_SEARCH_MAX_TRACKS,
    )
    if (total === 0) return { tracks: [], total: 0, hasMore: false }

    const pageIds = ids.slice(offset, offset + limit)

    // Hydrate page from registry
    let tracks = this.hydrateFromRegistry(source, pageIds)
    if (!tracks) {
      // Registry eviction between fetchFullPlaylist and hydrate (very rare).
      // Clear index and retry once.
      this.playlistIndex.delete(this.getPlaylistCacheKey(source, type, playlistId, cookie))
      logger.warn(`Playlist page hydration failed, retrying: ${source}/${playlistId}`)
      const retry = await this.fetchFullPlaylist(
        source,
        playlistId,
        undefined,
        cookie,
        type,
        LIMITS.PLAYLIST_SEARCH_MAX_TRACKS,
      )
      if (retry.total === 0) return { tracks: [], total: 0, hasMore: false }
      const retryPageIds = retry.ids.slice(offset, offset + limit)
      tracks = this.hydrateFromRegistry(source, retryPageIds)
      if (!tracks) {
        logger.error(`Playlist page hydration failed after retry: ${source}/${playlistId}`)
        return { tracks: [], total: retry.total, hasMore: offset + limit < retry.total }
      }
    }

    // Resolve covers for this page only (tracks with cover already set are skipped)
    await this.batchResolveCover(tracks, source)

    // Write newly resolved covers back to registry for cross-page / cross-context reuse
    this.registerTracks(tracks)

    return { tracks, total, hasMore: offset + limit < total }
  }

  /**
   * Search the complete server-side playlist index without sending the full
   * playlist to the client. Only the requested result page is hydrated and has
   * its covers resolved.
   */
  async searchPlaylistTracks(
    source: MusicSource,
    playlistId: string,
    keyword: string,
    page: number = 1,
    limit: number = LIMITS.PLAYLIST_SEARCH_PAGE_SIZE,
    playlistTotal?: number,
    cookie?: string | null,
    type: 'playlist' | 'album' = 'playlist',
  ): Promise<{ tracks: Track[]; total: number; hasMore: boolean }> {
    const normalizedKeyword = keyword.trim().toLowerCase()
    if (!normalizedKeyword) return { tracks: [], total: 0, hasMore: false }

    if (playlistTotal !== undefined && playlistTotal > LIMITS.PLAYLIST_SEARCH_MAX_TRACKS) {
      throw new PlaylistSearchLimitError(playlistTotal)
    }

    const safePage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1
    const safeLimit = Number.isFinite(limit)
      ? Math.min(LIMITS.PLAYLIST_SEARCH_PAGE_SIZE, Math.max(1, Math.trunc(limit)))
      : LIMITS.PLAYLIST_SEARCH_PAGE_SIZE

    // `playlistTotal` comes from the client and is only a fast-rejection hint.
    // Never use it to cap fetching, otherwise stale or forged values can make
    // the supposedly full-playlist search silently incomplete.
    const { ids, total: playlistSize } = await this.fetchFullPlaylist(
      source,
      playlistId,
      undefined,
      cookie,
      type,
      LIMITS.PLAYLIST_SEARCH_MAX_TRACKS,
    )

    if (playlistSize > LIMITS.PLAYLIST_SEARCH_MAX_TRACKS || ids.length > LIMITS.PLAYLIST_SEARCH_MAX_TRACKS) {
      this.playlistIndex.delete(this.getPlaylistCacheKey(source, type, playlistId, cookie))
      throw new PlaylistSearchLimitError(Math.max(playlistSize, ids.length))
    }

    const matchingIds: string[] = []
    for (const sourceId of ids) {
      const track = this.trackRegistry.get(`${source}:${sourceId}`)
      if (!track) {
        // The full-playlist index and registry must stay in sync. Make the
        // inconsistency visible rather than returning silently incomplete hits.
        throw new Error(`Playlist search index is stale: ${source}/${playlistId}`)
      }

      const titleMatches = track.title.toLowerCase().includes(normalizedKeyword)
      const artistMatches = track.artist.some((artist) => artist.toLowerCase().includes(normalizedKeyword))
      if (titleMatches || artistMatches) matchingIds.push(sourceId)
    }

    const offset = (safePage - 1) * safeLimit
    const pageIds = matchingIds.slice(offset, offset + safeLimit)
    const tracks = this.hydrateFromRegistry(source, pageIds)
    if (!tracks) {
      throw new Error(`Playlist search page hydration failed: ${source}/${playlistId}`)
    }

    await this.batchResolveCover(tracks, source)
    this.registerTracks(tracks)

    return {
      tracks,
      total: matchingIds.length,
      hasMore: offset + safeLimit < matchingIds.length,
    }
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /** Navigate a dot-separated path in an object */
  private navigatePath(data: MetingJson, path: string): unknown {
    let result: unknown = data
    for (const key of path.split('.')) {
      result = (result as Record<string, unknown>)?.[key]
    }
    return result
  }

  /**
   * Convert raw platform-specific song data to our Track format.
   * Each platform returns different field names, so we need per-platform parsing.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- platform API shapes are too dynamic for strict typing
  private rawToTrack(song: Record<string, unknown>, source: MusicSource): Track {
    // Cast to any for convenient dynamic property access on external API responses
    const s = song as Record<string, any>
    switch (source) {
      case 'netease': {
        const neteaseArtists = s.ar?.map((a: Record<string, unknown>) => a.name).filter(Boolean)
        return {
          id: nanoid(),
          title: s.name || 'Unknown',
          artist: neteaseArtists?.length ? neteaseArtists : ['Unknown'],
          album: s.al?.name || '',
          duration: Math.round((s.dt || 0) / 1000), // ms -> seconds
          cover: '', // resolved via pic()
          source,
          sourceId: String(s.id),
          urlId: String(s.id),
          lyricId: String(s.id),
          picId: String(s.al?.pic_str || s.al?.pic || ''),
          // fee: 0=免费, 1=VIP, 4=付费专辑, 8=低音质免费
          vip: s.fee === 1 || s.fee === 4 || s.privilege?.fee === 1 || s.privilege?.fee === 4,
        }
      }

      case 'tencent': {
        // Tencent sometimes wraps data in musicData. The raw payload is untyped
        // (`s` is `any`), so narrow it back to the QQ shapes the helper expects.
        const t = (s.musicData || s) as {
          name?: string
          mid?: string
          singer?: Array<{ name?: string }>
          album?: { title?: string; name?: string; mid?: string }
          interval?: number
          file?: { media_mid?: string }
          pay?: TencentPayInfo
          action?: TencentActionInfo
        }
        return {
          id: nanoid(),
          title: t.name || 'Unknown',
          artist: (t.singer || []).map((a) => a.name).filter((n): n is string => Boolean(n)),
          album: (t.album?.title || t.album?.name || '').trim(),
          duration: t.interval || 0, // already in seconds
          cover: '', // resolved via pic()
          source,
          sourceId: String(t.mid),
          urlId: String(t.mid),
          lyricId: String(t.mid),
          picId: String(t.album?.mid || ''),
          mediaMid: String(t.file?.media_mid || ''),
          // VIP 判断以 action.icons 角标位为准，pay 段只在缺失 action 时兜底（见 tencentSongNeedsVip）
          vip: tencentSongNeedsVip(t),
        }
      }

      case 'kugou': {
        // Kugou encodes artist/title in filename: "Artist - Title"
        const filename = s.filename || s.fileName || ''
        const parts = filename.split(' - ')
        let trackName = filename
        let artists: string[] = []
        if (parts.length >= 2) {
          artists = parts[0]
            .split(/[、,，&]/)
            .map((a: string) => a.trim())
            .filter(Boolean)
          trackName = parts.slice(1).join(' - ')
        }
        return {
          id: nanoid(),
          title: trackName || 'Unknown',
          artist: artists.length > 0 ? artists : ['Unknown'],
          album: s.album_name || '',
          duration: s.duration || 0, // seconds
          cover: '', // resolved via pic() (requires API call)
          source,
          sourceId: String(s.hash),
          urlId: String(s.hash),
          lyricId: String(s.hash),
          picId: String(s.hash),
          // privilege 位掩码: & 8 表示 VIP; pay_type > 0 也表示付费
          vip: ((s.privilege ?? 0) & 8) !== 0 || (s.pay_type ?? 0) > 0,
        }
      }

      case 'bilibili': {
        // bilibili 单曲由 fetchBilibiliTrackById / searchBilibili 专用映射，不走 rawToTrack
        throw new Error('bilibili tracks must be mapped by dedicated helpers')
      }
      case 'bandcamp': {
        // bandcamp 单曲由 tralbumToTracks / searchBandcamp 专用映射，不走 rawToTrack
        throw new Error('bandcamp tracks must be mapped by dedicated helpers')
      }
      case 'youtube': {
        // YouTube 单曲由 searchYouTube / fetchYouTubeTrackById 专用映射，不走 rawToTrack
        throw new Error('youtube tracks must be mapped by dedicated helpers')
      }
      default: {
        // Exhaustive check — if a new MusicSource is added, TypeScript will error here
        const _exhaustive: never = source
        throw new Error(`Unsupported music source: ${_exhaustive}`)
      }
    }
  }

  /**
   * Batch-resolve cover URLs for tracks that don't have one.
   * - netease/tencent: pic() is pure URL generation (instant, no API call)
   * - kugou: pic() makes an API call per track (slower)
   *
   * Each pic() call uses a fresh Meting instance to avoid race conditions.
   */
  private async batchResolveCover(tracks: Track[], source: MusicSource): Promise<void> {
    const toResolve = tracks.filter((t) => !t.cover && t.picId)
    if (toResolve.length === 0) return
    if (source === 'bilibili' || source === 'bandcamp') return

    // For platforms that need API calls, limit concurrency
    const needsApiCall = source === 'kugou'
    const limit = pLimit(needsApiCall ? 3 : toResolve.length)

    await Promise.allSettled(
      toResolve.map((track) =>
        limit(async () => {
          // Check cover cache first
          const cacheKey = `${source}:${track.picId!}:300`
          const cached = this.coverCache.get(cacheKey)
          if (cached !== undefined) {
            track.cover = cached
            return
          }

          try {
            if (source === 'kugou') {
              const url = await kugouAuth.getCover(track.picId!)
              if (url) {
                track.cover = url
                this.coverCache.set(cacheKey, url)
              }
              return
            }

            // Fresh instance per call to avoid shared state race conditions
            const instance = new Meting(source)
            const raw = await instance.pic(track.picId!, 300)
            const data = JSON.parse(raw)
            if (data.url) {
              track.cover = data.url
              this.coverCache.set(cacheKey, data.url)
            }
          } catch {
            // Leave cover empty — frontend shows placeholder
          }
        }),
      ),
    )
  }
}

export const musicProvider = new MusicProvider()
