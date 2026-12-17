import { SERVER_URL } from '@/lib/config'
import { getTrackLyricKey, storage } from '@/lib/storage'
import { EMPTY_LYRIC_META, usePlayerStore, type LyricMeta, type LyricMode } from '@/stores/playerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { LyricLine as AMLLLyricLine } from '@applemusic-like-lyrics/core'
import { parseTTML, parseYrc } from '@/lib/amllParser'
import type { LyricCandidate, LyricQuerySource, LyricSource, Track } from '@music-together/shared'

/** 支持 TTML 在线逐词库的平台 → 文件夹映射 */
const TTML_FOLDER_MAP: Partial<Record<LyricQuerySource, string>> = {
  netease: 'ncm-lyrics',
  tencent: 'qq-lyrics',
}

/** 具备原生同步歌词接口的平台 */
const NATIVE_LYRIC_SOURCES = new Set<string>(['netease', 'tencent', 'kugou', 'bandcamp'])
const OVERRIDABLE_LYRIC_SOURCES = new Set<string>(['netease', 'tencent', 'kugou', 'lrclib'])

/** TTML 请求超时（ms） */
const TTML_TIMEOUT_MS = 8_000
const LRC_TIMESTAMP_RE = /\[\d{2}:\d{2}(?:\.\d{1,3})?\]/

export const LYRIC_SOURCE_LABELS: Record<LyricQuerySource | 'local', string> = {
  netease: '网易云',
  tencent: 'QQ音乐',
  kugou: '酷狗',
  lrclib: 'LRCLIB',
  bandcamp: 'Bandcamp',
  youtube: 'YouTube',
  bilibili: 'B站',
  local: '本地',
}

export interface ServerLyricPayload {
  lyric: string
  tlyric: string
  romalrc: string
  yrc: string
  wordByWord?: AMLLLyricLine[]
}

let activeController: AbortController | null = null

export function abortActiveLyricLoad(): void {
  activeController?.abort()
  activeController = null
}

function beginLyricLoad(): AbortController {
  abortActiveLyricLoad()
  const controller = new AbortController()
  activeController = controller
  return controller
}

export function isLyricSource(source: string | null | undefined): source is LyricSource {
  return typeof source === 'string' && OVERRIDABLE_LYRIC_SOURCES.has(source)
}

export function hasSyncedLrc(lyric: string | undefined): boolean {
  return Boolean(lyric && LRC_TIMESTAMP_RE.test(lyric))
}

function formatCandidateLabel(candidate: Pick<LyricCandidate, 'title' | 'artist'>): string {
  const artistStr = candidate.artist.filter(Boolean).join(' / ')
  return artistStr ? `${candidate.title} - ${artistStr}` : candidate.title
}

/**
 * 将 @applemusic-like-lyrics/lyric 的 LyricLine 转为 @applemusic-like-lyrics/core 的 LyricLine
 */
function toCoreLyricLines(
  lyricLines: ReturnType<typeof parseTTML>['lines'] | ReturnType<typeof parseYrc>,
): AMLLLyricLine[] {
  return lyricLines.map((line) => ({
    words: line.words.map((w) => ({
      word: w.word,
      startTime: w.startTime,
      endTime: w.endTime,
      romanWord: w.romanWord ?? '',
      obscene: false,
    })),
    translatedLyric: line.translatedLyric ?? '',
    romanLyric: line.romanLyric ?? '',
    startTime: line.startTime,
    endTime: line.endTime,
    isBG: line.isBG ?? false,
    isDuet: line.isDuet ?? false,
  }))
}

/** 解析 LRC 格式歌词为 {timeMs, text} 数组 */
function parseLRC(lrc: string): { timeMs: number; text: string }[] {
  const lines: { timeMs: number; text: string }[] = []
  const regex = /\[(\d{2}):(\d{2})(?:\.(\d{1,3}))?\](.*)/g
  let match
  while ((match = regex.exec(lrc)) !== null) {
    const minutes = parseInt(match[1], 10)
    const seconds = parseInt(match[2], 10)
    const ms = match[3] ? parseInt(match[3].padEnd(3, '0'), 10) : 0
    const timeMs = (minutes * 60 + seconds) * 1000 + ms
    const text = match[4].trim()
    if (text) lines.push({ timeMs, text })
  }
  return lines.sort((a, b) => a.timeMs - b.timeMs)
}

/**
 * 将 LRC 格式的辅助歌词（翻译/罗马音）按时间戳合并到 AMLL LyricLine 的指定字段。
 */
function mergeLRCIntoLines(lines: AMLLLyricLine[], lrc: string, field: 'translatedLyric' | 'romanLyric'): void {
  if (!lrc) return
  const parsed = parseLRC(lrc)
  if (parsed.length === 0) return

  const map = new Map<number, string>()
  for (const item of parsed) {
    map.set(Math.round(item.timeMs / 100), item.text)
  }

  const TOLERANCE_STEPS = 5
  for (const line of lines) {
    if (line[field]) continue

    const key = Math.round(line.startTime / 100)
    const exact = map.get(key)
    if (exact) {
      line[field] = exact
      continue
    }
    for (let offset = 1; offset <= TOLERANCE_STEPS; offset++) {
      const near = map.get(key + offset) ?? map.get(key - offset)
      if (near) {
        line[field] = near
        break
      }
    }
  }
}

async function tryFetchTtml(
  source: LyricQuerySource,
  songId: string | undefined,
  signal: AbortSignal,
): Promise<AMLLLyricLine[] | null> {
  const { ttmlEnabled, ttmlDbUrl } = useSettingsStore.getState()
  const folder = TTML_FOLDER_MAP[source]
  if (!ttmlEnabled || !folder || !songId) return null

  try {
    const ttmlUrl = ttmlDbUrl.replace('ncm-lyrics', folder).replace('%s', songId)
    const timeoutSignal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(TTML_TIMEOUT_MS) : null
    const SignalFactory = AbortSignal as typeof AbortSignal & {
      any?: (signals: AbortSignal[]) => AbortSignal
    }
    const ttmlSignal =
      timeoutSignal && typeof SignalFactory.any === 'function'
        ? SignalFactory.any([signal, timeoutSignal])
        : signal

    const ttmlRes = await fetch(ttmlUrl, { signal: ttmlSignal })
    if (!ttmlRes.ok) return null
    const ttmlText = await ttmlRes.text()
    if (!ttmlText.includes('<tt') && !ttmlText.includes('<?xml')) return null
    const parsed = parseTTML(ttmlText)
    return parsed.lines.length > 0 ? toCoreLyricLines(parsed.lines) : null
  } catch {
    return null
  }
}

async function fetchServerLyric(
  source: LyricQuerySource,
  lyricId: string,
  signal: AbortSignal,
): Promise<ServerLyricPayload | null> {
  try {
    const res = await fetch(
      `${SERVER_URL}/api/music/lyric?source=${source}&lyricId=${encodeURIComponent(lyricId)}`,
      { signal, credentials: 'include' },
    )
    if (!res.ok) return null
    return (await res.json()) as ServerLyricPayload
  } catch {
    return null
  }
}

function resolveWordByWord(
  ttmlLines: AMLLLyricLine[] | null,
  payload: ServerLyricPayload | null,
): AMLLLyricLine[] | null {
  if (ttmlLines && ttmlLines.length > 0) {
    if (payload?.tlyric) mergeLRCIntoLines(ttmlLines, payload.tlyric, 'translatedLyric')
    if (payload?.romalrc) mergeLRCIntoLines(ttmlLines, payload.romalrc, 'romanLyric')
    return ttmlLines
  }

  if (payload?.wordByWord?.length) {
    const cloned = payload.wordByWord.map((line) => ({ ...line }))
    mergeLRCIntoLines(cloned, payload.tlyric, 'translatedLyric')
    mergeLRCIntoLines(cloned, payload.romalrc, 'romanLyric')
    return cloned
  }

  if (payload?.yrc) {
    try {
      const parsed = parseYrc(payload.yrc)
      if (parsed.length > 0) {
        const amllLines = toCoreLyricLines(parsed)
        mergeLRCIntoLines(amllLines, payload.tlyric, 'translatedLyric')
        mergeLRCIntoLines(amllLines, payload.romalrc, 'romanLyric')
        return amllLines
      }
    } catch {
      // YRC 解析失败，回退 LRC
    }
  }

  return null
}

function commitLyricToStore(params: {
  source: LyricQuerySource | 'local' | null
  lyricId: string | null
  mode: LyricMode
  persisted: boolean
  label?: string
  offsetMs?: number
  ttmlLines: AMLLLyricLine[] | null
  payload: ServerLyricPayload | null
}): void {
  const store = usePlayerStore.getState()
  const resolvedWordByWord = resolveWordByWord(params.ttmlLines, params.payload)
  const rawLyric = params.payload?.lyric ?? ''
  const rawTlyric = params.payload?.tlyric ?? ''
  const isWordByWord = Boolean(resolvedWordByWord?.length)
  const hasSynced = isWordByWord || hasSyncedLrc(rawLyric)
  const isPlainText = !hasSynced && rawLyric.trim().length > 0

  store.setTtmlLines(resolvedWordByWord)
  store.setLyric(rawLyric, rawTlyric)
  store.setLyricOffsetMs(params.offsetMs ?? 0)
  store.setLyricMeta({
    source: hasSynced || isPlainText ? params.source : null,
    lyricId: hasSynced || isPlainText ? params.lyricId : null,
    mode: hasSynced || isPlainText ? params.mode : 'none',
    isWordByWord,
    isPlainText,
    persisted: params.persisted,
    ...(params.label ? { label: params.label } : {}),
  })
  store.setLyricLoading(false)
}

function hasUsablePayload(ttmlLines: AMLLLyricLine[] | null, payload: ServerLyricPayload | null): {
  hasSynced: boolean
  hasAny: boolean
} {
  const hasWbw = Boolean(ttmlLines?.length || payload?.wordByWord?.length || payload?.yrc?.trim())
  const hasSynced = hasWbw || hasSyncedLrc(payload?.lyric)
  const hasAny = hasSynced || Boolean(payload?.lyric?.trim())
  return { hasSynced, hasAny }
}

/**
 * 加载曲目歌词：
 * 1. 本地已记住的单曲覆盖（如有）
 * 2. 原平台歌词优先（TTML + 原生 LRC/YRC/KRC）
 * 3. 原生缺失或仅纯文本时，若开启「自动跨平台匹配歌词」则调用 /api/music/lyric/match
 * 4. 仍无同步歌词时保留纯文本兜底
 */
export async function loadTrackLyric(track: Track): Promise<void> {
  const controller = beginLyricLoad()
  const { signal } = controller

  const store = usePlayerStore.getState()
  store.setTtmlLines(null)
  store.setLyric('', '')
  store.setLyricMeta(EMPTY_LYRIC_META)
  store.setLyricOffsetMs(0)
  store.setLyricLoading(true)

  const trackKey = getTrackLyricKey(track)

  // 1. 本地已保存的单曲歌词覆盖
  const saved = storage.getLyricOverride(trackKey)
  if (saved) {
    const [savedTtml, savedPayload] = await Promise.all([
      tryFetchTtml(saved.source, saved.lyricId, signal),
      fetchServerLyric(saved.source, saved.lyricId, signal),
    ])
    if (signal.aborted) return

    if (hasUsablePayload(savedTtml, savedPayload).hasAny) {
      commitLyricToStore({
        source: saved.source,
        lyricId: saved.lyricId,
        mode: 'manual',
        persisted: true,
        label: saved.label,
        offsetMs: saved.offsetMs,
        ttmlLines: savedTtml,
        payload: savedPayload,
      })
      return
    }
  }

  // 2. 原平台优先（netease / tencent / kugou / bandcamp）
  let nativePlainFallback: {
    source: LyricQuerySource
    lyricId: string
    payload: ServerLyricPayload
  } | null = null

  if (NATIVE_LYRIC_SOURCES.has(track.source)) {
    const nativeSource = track.source as LyricQuerySource
    const [nativeTtml, nativePayload] = await Promise.all([
      tryFetchTtml(nativeSource, track.sourceId, signal),
      track.lyricId ? fetchServerLyric(nativeSource, track.lyricId, signal) : Promise.resolve(null),
    ])
    if (signal.aborted) return

    const nativeCheck = hasUsablePayload(nativeTtml, nativePayload)
    if (nativeCheck.hasSynced) {
      commitLyricToStore({
        source: nativeSource,
        lyricId: track.lyricId || track.sourceId || null,
        mode: 'native',
        persisted: false,
        ttmlLines: nativeTtml,
        payload: nativePayload,
      })
      return
    }

    if (nativeCheck.hasAny && nativePayload) {
      nativePlainFallback = {
        source: nativeSource,
        lyricId: track.lyricId || track.sourceId || '',
        payload: nativePayload,
      }
    }
  }

  // 3. 跨平台自动匹配（需开启设置且有标题）
  const { lyricAutoMatch } = useSettingsStore.getState()
  if (lyricAutoMatch && track.title.trim()) {
    try {
      const params = new URLSearchParams({
        title: track.title,
        artist: track.artist.join(', '),
        album: track.album || '',
        duration: String(Math.round(track.duration || 0)),
      })
      if (track.source !== 'local' && NATIVE_LYRIC_SOURCES.has(track.source)) {
        params.set('excludeSource', track.source)
      }

      const res = await fetch(`${SERVER_URL}/api/music/lyric/match?${params.toString()}`, {
        signal,
        credentials: 'include',
      })
      if (signal.aborted) return

      if (res.ok) {
        const data = (await res.json()) as {
          matched: LyricCandidate | null
          lyric: ServerLyricPayload | null
        }

        if (data.matched && data.lyric) {
          const matchedTtml = await tryFetchTtml(data.matched.source, data.matched.lyricId, signal)
          if (signal.aborted) return

          const matchedCheck = hasUsablePayload(matchedTtml, data.lyric)
          if (matchedCheck.hasSynced) {
            commitLyricToStore({
              source: data.matched.source,
              lyricId: data.matched.lyricId,
              mode: 'auto-matched',
              persisted: false,
              label: formatCandidateLabel(data.matched),
              ttmlLines: matchedTtml,
              payload: data.lyric,
            })
            return
          }

          if (matchedCheck.hasAny && !nativePlainFallback) {
            commitLyricToStore({
              source: data.matched.source,
              lyricId: data.matched.lyricId,
              mode: 'auto-matched',
              persisted: false,
              label: formatCandidateLabel(data.matched),
              ttmlLines: null,
              payload: data.lyric,
            })
            return
          }
        }
      }
    } catch {
      if (signal.aborted) return
    }
  }

  if (signal.aborted) return

  // 4. 原生纯文本兜底或空状态
  if (nativePlainFallback) {
    commitLyricToStore({
      source: nativePlainFallback.source,
      lyricId: nativePlainFallback.lyricId,
      mode: 'native',
      persisted: false,
      ttmlLines: null,
      payload: nativePlainFallback.payload,
    })
    return
  }

  store.setLyricMeta(EMPTY_LYRIC_META)
  store.setLyricLoading(false)
}

/**
 * 手动切换到某个候选歌词（支持本次播放临时生效，或本地记住该曲目）。
 */
export async function applyManualLyric(
  track: Track,
  candidate: LyricCandidate,
  options: { persist: boolean; offsetMs?: number },
): Promise<boolean> {
  const controller = beginLyricLoad()
  const { signal } = controller

  const store = usePlayerStore.getState()
  store.setLyricLoading(true)

  const [ttmlLines, payload] = await Promise.all([
    tryFetchTtml(candidate.source, candidate.lyricId, signal),
    fetchServerLyric(candidate.source, candidate.lyricId, signal),
  ])
  if (signal.aborted) return false

  if (!hasUsablePayload(ttmlLines, payload).hasAny) {
    store.setLyricLoading(false)
    return false
  }

  const label = formatCandidateLabel(candidate)
  const offsetMs = options.offsetMs ?? 0
  const trackKey = getTrackLyricKey(track)

  if (options.persist) {
    storage.saveLyricOverride(trackKey, {
      source: candidate.source,
      lyricId: candidate.lyricId,
      offsetMs,
      label,
    })
  } else {
    storage.removeLyricOverride(trackKey)
  }

  commitLyricToStore({
    source: candidate.source,
    lyricId: candidate.lyricId,
    mode: 'manual',
    persisted: options.persist,
    label,
    offsetMs,
    ttmlLines,
    payload,
  })
  return true
}

/** 实时更新当前歌词时间偏移；若当前歌词已本地记住，则同步写回存储 */
export function updateTrackLyricOffset(track: Track | null, offsetMs: number): void {
  const clamped = Math.max(-30_000, Math.min(30_000, Math.round(offsetMs)))
  const store = usePlayerStore.getState()
  store.setLyricOffsetMs(clamped)

  if (!track) return
  const meta = store.lyricMeta
  if (meta.persisted && isLyricSource(meta.source) && meta.lyricId) {
    storage.saveLyricOverride(getTrackLyricKey(track), {
      source: meta.source,
      lyricId: meta.lyricId,
      offsetMs: clamped,
      label: meta.label,
    })
  }
}

/** 切换「记住这首歌的歌词设置」状态 */
export function setTrackLyricPersistence(track: Track, persist: boolean): boolean {
  const store = usePlayerStore.getState()
  const meta = store.lyricMeta
  const trackKey = getTrackLyricKey(track)

  if (!persist) {
    storage.removeLyricOverride(trackKey)
    store.setLyricMeta({ ...meta, persisted: false })
    return true
  }

  if (!isLyricSource(meta.source) || !meta.lyricId) {
    return false
  }

  storage.saveLyricOverride(trackKey, {
    source: meta.source,
    lyricId: meta.lyricId,
    offsetMs: store.lyricOffsetMs,
    label: meta.label,
  })
  store.setLyricMeta({ ...meta, persisted: true })
  return true
}

/** 清除单曲本地记忆并重新按默认逻辑（原生优先 → 自动匹配）加载歌词 */
export async function resetTrackLyric(track: Track): Promise<void> {
  storage.removeLyricOverride(getTrackLyricKey(track))
  await loadTrackLyric(track)
}

/** 获取候选歌词列表（供播放器内快速切换浮层调用） */
export async function fetchLyricCandidates(
  track: Track,
  options?: { keyword?: string; sources?: LyricSource[]; signal?: AbortSignal },
): Promise<LyricCandidate[]> {
  const params = new URLSearchParams({
    title: track.title,
    artist: track.artist.join(', '),
    album: track.album || '',
    duration: String(Math.round(track.duration || 0)),
  })
  if (options?.keyword?.trim()) {
    params.set('keyword', options.keyword.trim())
  }
  if (options?.sources && options.sources.length > 0) {
    params.set('sources', options.sources.join(','))
  }

  const res = await fetch(`${SERVER_URL}/api/music/lyric/candidates?${params.toString()}`, {
    signal: options?.signal,
    credentials: 'include',
  })
  if (!res.ok) return []
  const data = (await res.json()) as { candidates?: LyricCandidate[] }
  return data.candidates ?? []
}

export function formatLyricPillText(meta: LyricMeta, offsetMs: number): string {
  const sourceLabel = meta.source ? LYRIC_SOURCE_LABELS[meta.source] : null
  const parts: string[] = [sourceLabel ?? '歌词源']

  if (meta.isPlainText) {
    parts.push('纯文本')
  }

  if (offsetMs !== 0) {
    const sec = (offsetMs / 1000).toFixed(1)
    parts.push(`${offsetMs > 0 ? '+' : ''}${sec}s`)
  }

  return parts.join(' · ')
}
