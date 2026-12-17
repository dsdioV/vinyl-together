import { LRUCache } from 'lru-cache'
import pLimit from 'p-limit'
import type { LyricCandidate, LyricSource, MusicSource, Track } from '@music-together/shared'
import { toSimplifiedChinese } from '../utils/zhNormalize.js'
import { logger } from '../utils/logger.js'
import * as lrclib from './lrclibService.js'
import { musicProvider, type LyricResult } from './musicProvider.js'

const ALL_LYRIC_SOURCES: readonly LyricSource[] = ['netease', 'kugou', 'tencent', 'lrclib']
const PLATFORM_SOURCES: ReadonlySet<LyricSource> = new Set(['netease', 'tencent', 'kugou'])

/** 自动匹配时允许的最大时长偏差（秒） */
const AUTO_MATCH_MAX_DURATION_DIFF_S = 6
/** 自动匹配的最低综合置信分 */
const AUTO_MATCH_MIN_SCORE = 0.72
/** 自动匹配的最低标题相似度（防止歌手同名却张冠李戴） */
const AUTO_MATCH_MIN_TITLE_SIM = 0.65

/** 常见视频/母带噪声后缀，仅用于匹配清洗（不修改展示标题） */
const NOISE_PAREN_RE =
  /\s*[\(\[【（](?:official\s*(?:music\s*)?(?:video|audio|mv|lyric\s*video)|lyric\s*video|lyrics?|audio|hd|hq|4k|mv|remaster(?:ed)?(?:\s*\d{4})?|\d{4}\s*remaster(?:ed)?|explicit|clean|album\s*version|single\s*version|original\s*mix|完整版|高清版?|官方版?|官方mv)[\)\]】）]/gi

const VERSION_TAG_RE =
  /(?:^|[\s(\[【（\-_/+])(live|remix|instrumental|karaoke|ktv|acoustic|cover|demo|dj|vip\s*mix|sped\s*up|slowed|伴奏|纯音乐|翻唱|现场|混音|钢琴版|吉他版|无人声)(?:$|[\s)\]】）\-_/+])/i

const LRC_TIMESTAMP_RE = /\[(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/g
const LRC_META_LINE_RE = /^\[(ti|ar|al|by|offset|re|ve):/i
const CREDIT_LINE_RE = /^(?:作词|作曲|编曲|词|曲|制作人|混音|母带|和声|录音|监制|出品|统筹|演唱|原唱|OP|SP)\s*[:：]/i

export interface LyricSearchDeps {
  searchPlatform: (source: Exclude<LyricSource, 'lrclib'>, keyword: string, limit: number) => Promise<Track[]>
  getLyric: (source: LyricSource, lyricId: string) => Promise<LyricResult>
  searchLrclib: (query: string, limit: number) => Promise<lrclib.LrclibRecord[]>
  getLrclibExact: (params: {
    title: string
    artist: string
    album?: string
    duration?: number
  }) => Promise<lrclib.LrclibRecord | null>
}

const defaultDeps: LyricSearchDeps = {
  searchPlatform: (source, keyword, limit) => musicProvider.search(source, keyword, limit, 1),
  getLyric: (source, lyricId) => musicProvider.getLyric(source, lyricId),
  searchLrclib: (query, limit) => lrclib.searchLrclib(query, limit),
  getLrclibExact: (params) => lrclib.getLrclibExact(params),
}

export interface LyricMatchRequest {
  title: string
  artist?: string
  album?: string
  duration?: number
  excludeSource?: MusicSource
}

export interface LyricCandidatesRequest {
  title: string
  artist?: string
  album?: string
  duration?: number
  keyword?: string
  sources?: LyricSource[]
  limit?: number
}

export interface LyricMatchResponse {
  matched: LyricCandidate | null
  lyric: LyricResult | null
}

interface RawCandidate {
  source: LyricSource
  lyricId: string
  title: string
  artist: string[]
  album: string
  duration: number
  /** LRCLIB 搜索接口直接带回完整歌词，可跳过二次 getLyric */
  inlineLyric?: LyricResult
}

const candidatesCache = new LRUCache<string, LyricCandidate[]>({
  max: 200,
  ttl: 5 * 60 * 1000,
})

const autoMatchCache = new LRUCache<string, LyricMatchResponse>({
  max: 300,
  ttl: 15 * 60 * 1000,
})

export function clearLyricMatchCaches(): void {
  candidatesCache.clear()
  autoMatchCache.clear()
}

export function hasVersionTag(title: string): boolean {
  const simplified = toSimplifiedChinese(title).toLowerCase()
  return VERSION_TAG_RE.test(simplified)
}

export function stripNoiseSuffixes(title: string): string {
  return title.replace(NOISE_PAREN_RE, '').replace(/\s+/g, ' ').trim()
}

export function normalizeMatchText(input: string): string {
  return toSimplifiedChinese(stripNoiseSuffixes(input))
    .toLowerCase()
    .replace(/[’'"“”`]/g, '')
    .replace(/[\(\)\[\]【】（）]/g, ' ')
    .replace(/[\-—_·•:：,，.。/\\|!?！？~～]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function charBigrams(compact: string): string[] {
  if (compact.length <= 1) return compact ? [compact] : []
  const out: string[] = []
  for (let i = 0; i < compact.length - 1; i++) {
    out.push(compact.slice(i, i + 2))
  }
  return out
}

function diceSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const counts = new Map<string, number>()
  for (const item of a) {
    counts.set(item, (counts.get(item) ?? 0) + 1)
  }
  let inter = 0
  for (const item of b) {
    const c = counts.get(item) ?? 0
    if (c > 0) {
      inter++
      counts.set(item, c - 1)
    }
  }
  return (2 * inter) / (a.length + b.length)
}

export function textSimilarity(a: string, b: string): number {
  const na = normalizeMatchText(a)
  const nb = normalizeMatchText(b)
  if (!na || !nb) return 0
  if (na === nb) return 1

  const compactA = na.replace(/\s+/g, '')
  const compactB = nb.replace(/\s+/g, '')
  if (compactA === compactB) return 1

  const bigramSim = diceSimilarity(charBigrams(compactA), charBigrams(compactB))
  const wordSim = diceSimilarity(na.split(' ').filter(Boolean), nb.split(' ').filter(Boolean))
  return Math.max(bigramSim, wordSim)
}

function normalizeArtistList(artist: string | string[] | undefined): string[] {
  const rawList = Array.isArray(artist) ? artist : artist ? [artist] : []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    const cleaned = toSimplifiedChinese(item).trim()
    if (!cleaned || cleaned === '未知艺术家' || cleaned === '未知频道') continue
    for (const part of cleaned.split(/\s*(?:\/|&|,|、|，|×|feat\.?|ft\.?|with)\s*/i)) {
      const normalized = normalizeMatchText(part)
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized)
        out.push(normalized)
      }
    }
  }
  return out
}

function artistSimilarity(refArtists: string[], candArtists: string[]): number {
  if (refArtists.length === 0 || candArtists.length === 0) return 0.5
  let best = 0
  for (const a of refArtists) {
    for (const b of candArtists) {
      const sim = textSimilarity(a, b)
      if (sim > best) best = sim
    }
  }
  return best
}

export function scoreLyricCandidate(
  ref: { title: string; artist?: string | string[]; duration?: number },
  cand: { title: string; artist: string[]; duration: number },
): { score: number; titleSim: number; artistSim: number; durationDiff: number | null } {
  const titleSim = textSimilarity(ref.title, cand.title)
  const refArtists = normalizeArtistList(ref.artist)
  const candArtists = normalizeArtistList(cand.artist)
  const aSim = artistSimilarity(refArtists, candArtists)

  let durationSim = 0.5
  let durationDiff: number | null = null
  if (ref.duration && ref.duration > 0 && cand.duration > 0) {
    durationDiff = Math.abs(ref.duration - cand.duration)
    durationSim = durationDiff <= 2 ? 1 : durationDiff >= 10 ? 0 : 1 - (durationDiff - 2) / 8
  }

  const refHasTag = hasVersionTag(ref.title)
  const candHasTag = hasVersionTag(cand.title)
  const tagPenalty = !refHasTag && candHasTag ? 0.25 : refHasTag && !candHasTag ? 0.15 : 0

  const rawScore = 0.5 * titleSim + 0.3 * aSim + 0.2 * durationSim - tagPenalty
  return {
    score: Math.max(0, Math.min(1, Number(rawScore.toFixed(4)))),
    titleSim,
    artistSim: aSim,
    durationDiff,
  }
}

export function inspectLyricPayload(payload: LyricResult): {
  isEmpty: boolean
  hasSynced: boolean
  hasWordByWord: boolean
  hasTranslation: boolean
  previewLines: string[]
} {
  const hasWordByWord = Boolean((payload.wordByWord && payload.wordByWord.length > 0) || payload.yrc.trim().length > 0)
  const hasTranslation = payload.tlyric.trim().length > 0
  const lrcText = payload.lyric.trim()
  const hasLrcTimestamps = lrcText.length > 0 && new RegExp(LRC_TIMESTAMP_RE.source).test(lrcText)
  const hasSynced = hasWordByWord || hasLrcTimestamps

  const contentLines: string[] = []
  const fallbackLines: string[] = []

  if (lrcText) {
    for (const rawLine of lrcText.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed || LRC_META_LINE_RE.test(trimmed)) continue
      const stripped = trimmed.replace(LRC_TIMESTAMP_RE, '').trim()
      if (!stripped) continue
      if (CREDIT_LINE_RE.test(stripped)) {
        if (fallbackLines.length < 2) fallbackLines.push(stripped)
        continue
      }
      contentLines.push(stripped)
      if (contentLines.length >= 2) break
    }
  } else if (payload.wordByWord?.length) {
    for (const line of payload.wordByWord) {
      const text = line.words.map((w) => w.word).join('').trim()
      if (!text) continue
      contentLines.push(text)
      if (contentLines.length >= 2) break
    }
  }

  const previewLines = contentLines.length > 0 ? contentLines : fallbackLines
  const isEmpty = !hasWordByWord && lrcText.length === 0

  return { isEmpty, hasSynced, hasWordByWord, hasTranslation, previewLines }
}

function buildSearchKeyword(title: string, artist?: string): string {
  const cleanTitle = toSimplifiedChinese(stripNoiseSuffixes(title)).trim() || toSimplifiedChinese(title).trim()
  const primaryArtist = normalizeArtistList(artist)[0] ?? ''
  return `${cleanTitle} ${primaryArtist}`.trim()
}

function parseSourcesParam(raw?: LyricSource[]): LyricSource[] {
  if (!raw?.length) return [...ALL_LYRIC_SOURCES]
  const valid = raw.filter((s) => ALL_LYRIC_SOURCES.includes(s))
  return valid.length > 0 ? Array.from(new Set(valid)) : [...ALL_LYRIC_SOURCES]
}

async function gatherRawCandidates(
  params: {
    title: string
    artist?: string
    album?: string
    duration?: number
    keyword?: string
    sources: LyricSource[]
    perPlatformLimit: number
  },
  deps: LyricSearchDeps,
): Promise<RawCandidate[]> {
  const searchQuery = params.keyword?.trim()
    ? toSimplifiedChinese(params.keyword.trim())
    : buildSearchKeyword(params.title, params.artist)
  if (!searchQuery) return []

  const tasks: Promise<RawCandidate[]>[] = []

  for (const source of params.sources) {
    if (source === 'lrclib') {
      tasks.push(
        (async () => {
          const collected: lrclib.LrclibRecord[] = []
          const seenIds = new Set<number>()
          const addRecord = (rec: lrclib.LrclibRecord | null) => {
            if (!rec || seenIds.has(rec.id)) return
            const synced = (rec.syncedLyrics ?? '').trim()
            const plain = (rec.plainLyrics ?? '').trim()
            if (!synced && !plain) return
            seenIds.add(rec.id)
            collected.push({ ...rec, syncedLyrics: synced, plainLyrics: plain })
          }

          const calls: Promise<unknown>[] = [
            deps.searchLrclib(searchQuery, params.perPlatformLimit).then((list) => {
              for (const item of list) addRecord(item)
            }),
          ]
          // 当存在原始歌名+歌手且不是自定义搜索词时，额外查一次 LRCLIB 精确匹配
          const cleanArtist = toSimplifiedChinese(params.artist?.trim() ?? '')
          if (!params.keyword?.trim() && cleanArtist) {
            calls.push(
              deps
                .getLrclibExact({
                  title: stripNoiseSuffixes(params.title) || params.title,
                  artist: cleanArtist,
                  album: params.album?.trim() || undefined,
                  duration: params.duration,
                })
                .then(addRecord),
            )
          }

          await Promise.allSettled(calls)
          return collected.map<RawCandidate>((rec) => ({
            source: 'lrclib',
            lyricId: String(rec.id),
            title: rec.trackName,
            artist: rec.artistName ? [rec.artistName] : [],
            album: rec.albumName,
            duration: rec.duration,
            inlineLyric: {
              lyric: rec.syncedLyrics.trim() || rec.plainLyrics.trim(),
              tlyric: '',
              romalrc: '',
              yrc: '',
            },
          }))
        })().catch((err) => {
          logger.warn('Lyric search failed on lrclib', { error: String(err).slice(0, 160) })
          return []
        }),
      )
      continue
    }

    if (PLATFORM_SOURCES.has(source)) {
      const platform = source as Exclude<LyricSource, 'lrclib'>
      tasks.push(
        deps
          .searchPlatform(platform, searchQuery, params.perPlatformLimit)
          .then((tracks) =>
            tracks
              .filter((t) => Boolean(t.lyricId || t.sourceId))
              .map<RawCandidate>((t) => ({
                source: platform,
                lyricId: t.lyricId || t.sourceId,
                title: t.title,
                artist: t.artist,
                album: t.album,
                duration: t.duration,
              })),
          )
          .catch((err) => {
            logger.warn(`Lyric search failed on ${platform}`, { error: String(err).slice(0, 160) })
            return []
          }),
      )
    }
  }

  const settled = await Promise.all(tasks)
  const deduped: RawCandidate[] = []
  const seenKeys = new Set<string>()
  for (const list of settled) {
    for (const item of list) {
      const key = `${item.source}:${item.lyricId}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      deduped.push(item)
    }
  }
  return deduped
}

/**
 * 并发检索多个歌词源，返回带预览行与特征标记的候选列表（供播放页临时切换浮层使用）。
 */
export async function searchLyricCandidates(
  req: LyricCandidatesRequest,
  deps: LyricSearchDeps = defaultDeps,
): Promise<LyricCandidate[]> {
  const sources = parseSourcesParam(req.sources)
  const limit = Math.max(1, Math.min(20, req.limit ?? 12))
  const cacheKey = JSON.stringify({
    t: req.title.trim().toLowerCase(),
    a: (req.artist ?? '').trim().toLowerCase(),
    d: Math.round(req.duration ?? 0),
    k: (req.keyword ?? '').trim().toLowerCase(),
    s: sources,
    l: limit,
  })
  const cached = candidatesCache.get(cacheKey)
  if (cached) return cached

  const rawList = await gatherRawCandidates(
    {
      title: req.title,
      artist: req.artist,
      album: req.album,
      duration: req.duration,
      keyword: req.keyword,
      sources,
      perPlatformLimit: 6,
    },
    deps,
  )

  if (rawList.length === 0) return []

  const scoringTitle = req.keyword?.trim() || req.title
  const scoringArtist = req.keyword?.trim() ? undefined : req.artist

  // 先按元数据打分，每个平台最多取前 4 条去拉预览（避免一口气请求过多歌词详情）
  const perSourceCount = new Map<LyricSource, number>()
  const preScored = rawList
    .map((cand) => ({
      cand,
      meta: scoreLyricCandidate({ title: scoringTitle, artist: scoringArtist, duration: req.duration }, cand),
    }))
    .sort((a, b) => b.meta.score - a.meta.score)
    .filter(({ cand }) => {
      const count = perSourceCount.get(cand.source) ?? 0
      if (count >= 4) return false
      perSourceCount.set(cand.source, count + 1)
      return true
    })
    .slice(0, 16)

  const limiter = pLimit(6)
  const enriched = await Promise.all(
    preScored.map(({ cand, meta }) =>
      limiter(async (): Promise<LyricCandidate | null> => {
        try {
          const payload = cand.inlineLyric ?? (await deps.getLyric(cand.source, cand.lyricId))
          const info = inspectLyricPayload(payload)
          if (info.isEmpty) return null
          return {
            source: cand.source,
            lyricId: cand.lyricId,
            title: cand.title,
            artist: cand.artist,
            album: cand.album,
            duration: cand.duration,
            hasSynced: info.hasSynced,
            hasWordByWord: info.hasWordByWord,
            hasTranslation: info.hasTranslation,
            previewLines: info.previewLines,
            score: meta.score,
          }
        } catch {
          return null
        }
      }),
    ),
  )

  const candidates = enriched
    .filter((c): c is LyricCandidate => c !== null)
    .sort((a, b) => {
      // 有时间轴永远排在纯文本前面
      if (a.hasSynced !== b.hasSynced) return a.hasSynced ? -1 : 1
      const scoreA = (a.score ?? 0) + (a.hasWordByWord ? 0.03 : 0) + (a.hasTranslation ? 0.02 : 0)
      const scoreB = (b.score ?? 0) + (b.hasWordByWord ? 0.03 : 0) + (b.hasTranslation ? 0.02 : 0)
      return scoreB - scoreA
    })
    .slice(0, limit)

  candidatesCache.set(cacheKey, candidates)
  return candidates
}

const SOURCE_TIE_PRIORITY: Record<LyricSource, number> = {
  netease: 4,
  kugou: 3,
  tencent: 2,
  lrclib: 1,
}

/**
 * 为无歌词曲目（如 YouTube Music / 本地音频 / 缺词曲目）自动匹配最可信的一份歌词。
 * 宁缺毋滥：时长差超过 6 秒、版本不匹配或综合分低于阈值时直接放弃，避免错配。
 */
export async function matchBestLyric(
  req: LyricMatchRequest,
  deps: LyricSearchDeps = defaultDeps,
): Promise<LyricMatchResponse> {
  const sources = ALL_LYRIC_SOURCES.filter((s) => s !== req.excludeSource)
  const cacheKey = JSON.stringify({
    t: normalizeMatchText(req.title),
    a: normalizeArtistList(req.artist).join(','),
    d: Math.round(req.duration ?? 0),
    e: req.excludeSource ?? '',
  })
  const cached = autoMatchCache.get(cacheKey)
  if (cached) return cached

  const rawList = await gatherRawCandidates(
    {
      title: req.title,
      artist: req.artist,
      album: req.album,
      duration: req.duration,
      sources,
      perPlatformLimit: 5,
    },
    deps,
  )

  const refHasTag = hasVersionTag(req.title)
  const qualified = rawList
    .map((cand) => ({
      cand,
      meta: scoreLyricCandidate({ title: req.title, artist: req.artist, duration: req.duration }, cand),
    }))
    .filter(({ cand, meta }) => {
      if (meta.titleSim < AUTO_MATCH_MIN_TITLE_SIM) return false
      if (meta.score < AUTO_MATCH_MIN_SCORE) return false
      if (meta.durationDiff !== null && meta.durationDiff > AUTO_MATCH_MAX_DURATION_DIFF_S) return false
      // 严禁把原版自动配成 Live / Remix / 翻唱 / 伴奏
      if (!refHasTag && hasVersionTag(cand.title)) return false
      return true
    })
    .sort((a, b) => {
      const diff = b.meta.score - a.meta.score
      if (Math.abs(diff) > 0.04) return diff
      // 分数极接近时，优先带逐词/翻译概率更高的源
      return SOURCE_TIE_PRIORITY[b.cand.source] - SOURCE_TIE_PRIORITY[a.cand.source]
    })
    .slice(0, 6)

  let plainFallback: LyricMatchResponse | null = null

  for (const { cand, meta } of qualified) {
    try {
      const payload = cand.inlineLyric ?? (await deps.getLyric(cand.source, cand.lyricId))
      const info = inspectLyricPayload(payload)
      if (info.isEmpty) continue

      const candidate: LyricCandidate = {
        source: cand.source,
        lyricId: cand.lyricId,
        title: cand.title,
        artist: cand.artist,
        album: cand.album,
        duration: cand.duration,
        hasSynced: info.hasSynced,
        hasWordByWord: info.hasWordByWord,
        hasTranslation: info.hasTranslation,
        previewLines: info.previewLines,
        score: meta.score,
      }

      if (info.hasSynced) {
        const res: LyricMatchResponse = { matched: candidate, lyric: payload }
        autoMatchCache.set(cacheKey, res)
        return res
      }

      if (!plainFallback) {
        plainFallback = { matched: candidate, lyric: payload }
      }
    } catch {
      /* 尝试下一候选 */
    }
  }

  const finalRes: LyricMatchResponse = plainFallback ?? { matched: null, lyric: null }
  autoMatchCache.set(cacheKey, finalRes)
  return finalRes
}
