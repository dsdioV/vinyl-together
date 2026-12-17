import type { LyricOverride, LyricSource, MusicSource } from '@music-together/shared'
import type { BackgroundImageSource, BackgroundMode, GradientId, ThemeId } from './appearance'
import {
  BACKGROUND_BLUR_RANGE,
  BACKGROUND_IMAGE_SOURCES,
  BACKGROUND_OVERLAY_RANGE,
  DEFAULT_BACKGROUND_BLUR,
  DEFAULT_BACKGROUND_COLOR,
  DEFAULT_BACKGROUND_MODE,
  DEFAULT_BACKGROUND_OVERLAY,
  DEFAULT_GRADIENT_ID,
  DEFAULT_THEME_ID,
  GRADIENT_IDS,
  THEME_IDS,
  isBackgroundMode,
  normalizeHexColor,
} from './appearance'

const PREFIX = 'mt-'

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(`${PREFIX}${key}`)
  } catch {
    return null
  }
}

function safeSet(key: string, value: string): void {
  try {
    localStorage.setItem(`${PREFIX}${key}`, value)
  } catch {
    // quota exceeded or blocked
  }
}

function safeRemove(key: string): void {
  try {
    localStorage.removeItem(`${PREFIX}${key}`)
  } catch {
    // blocked
  }
}

// ---------------------------------------------------------------------------
// JSON helpers (safe parse / stringify through the PREFIX system)
// ---------------------------------------------------------------------------

function safeGetJSON<T>(key: string): T | null {
  const raw = safeGet(key)
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function safeSetJSON(key: string, value: unknown): void {
  safeSet(key, JSON.stringify(value))
}

/** Parse a float from storage, returning the fallback if invalid */
function safeFloat(key: string, fallback: number): number {
  const raw = safeGet(key)
  if (raw === null) return fallback
  const parsed = parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Parse an int from storage, returning the fallback if invalid */
function safeInt(key: string, fallback: number): number {
  const raw = safeGet(key)
  if (raw === null) return fallback
  const parsed = parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

/** Validate a string value is one of the allowed options */
function safeEnum<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const raw = safeGet(key) as T | null
  if (raw !== null && allowed.includes(raw)) return raw
  return fallback
}

const LYRIC_ANCHORS = ['top', 'center', 'bottom'] as const

/** 所有持久化设置项的默认值 — 供 store 层的 resettable 工厂使用 */
export const SETTING_DEFAULTS = {
  theme: DEFAULT_THEME_ID as ThemeId,
  backgroundMode: DEFAULT_BACKGROUND_MODE,
  backgroundGradient: DEFAULT_GRADIENT_ID,
  backgroundColor: DEFAULT_BACKGROUND_COLOR,
  backgroundBlur: DEFAULT_BACKGROUND_BLUR,
  backgroundOverlay: DEFAULT_BACKGROUND_OVERLAY,
  lyricAutoMatch: true,
  ttmlEnabled: true,
  ttmlDbUrl: 'https://amlldb.bikonoo.com/ncm-lyrics/%s.ttml',
  lyricAlignAnchor: 'center' as 'top' | 'center' | 'bottom',
  lyricAlignPosition: 0.4,
  lyricEnableSpring: true,
  lyricEnableBlur: false,
  lyricEnableScale: true,
  lyricFontWeight: 600,
  lyricFontSize: 90,
  lyricTranslationFontSize: 75,
  lyricRomanFontSize: 75,
  bgFps: 30,
  bgFlowSpeed: 2,
  bgRenderScale: 0.5,
} satisfies Record<string, unknown>

/** 桌面端旧版「纯黑背景」开关，读取新设置时做一次性兼容迁移 */
const LEGACY_PURE_BLACK_KEY = 'pureBlackBackground'

export const storage = {
  /** Persistent user identity — synced from server identity bootstrap */
  getUserId: (): string => {
    return safeGet('userId') ?? ''
  },
  setUserId: (id: string) => safeSet('userId', id),
  clearUserId: () => safeRemove('userId'),

  getNickname: () => safeGet('nickname') ?? '',
  setNickname: (v: string) => safeSet('nickname', v),

  getVolume: () => {
    const vol = safeFloat('volume', 0.8)
    return Math.max(0, Math.min(1, vol))
  },
  setVolume: (v: number) => safeSet('volume', String(v)),

  // Theme & appearance
  getTheme: (): ThemeId => safeEnum('theme', THEME_IDS, SETTING_DEFAULTS.theme),
  setTheme: (v: ThemeId) => safeSet('theme', v),

  // Lyric settings
  getLyricAlignAnchor: () => safeEnum('lyricAlignAnchor', LYRIC_ANCHORS, SETTING_DEFAULTS.lyricAlignAnchor),
  setLyricAlignAnchor: (v: (typeof LYRIC_ANCHORS)[number]) => safeSet('lyricAlignAnchor', v),

  getLyricAlignPosition: () => {
    const pos = safeFloat('lyricAlignPosition', SETTING_DEFAULTS.lyricAlignPosition)
    return Math.max(0, Math.min(1, pos))
  },
  setLyricAlignPosition: (v: number) => safeSet('lyricAlignPosition', String(v)),

  getLyricEnableSpring: () => safeGet('lyricEnableSpring') !== 'false',
  setLyricEnableSpring: (v: boolean) => safeSet('lyricEnableSpring', String(v)),

  getLyricEnableBlur: () => safeGet('lyricEnableBlur') === 'true',
  setLyricEnableBlur: (v: boolean) => safeSet('lyricEnableBlur', String(v)),

  getLyricEnableScale: () => safeGet('lyricEnableScale') !== 'false',
  setLyricEnableScale: (v: boolean) => safeSet('lyricEnableScale', String(v)),

  getLyricFontWeight: () => {
    const w = safeInt('lyricFontWeight', SETTING_DEFAULTS.lyricFontWeight)
    return Math.max(100, Math.min(900, w))
  },
  setLyricFontWeight: (v: number) => safeSet('lyricFontWeight', String(v)),

  getLyricFontSize: () => {
    const size = safeInt('lyricFontSize', SETTING_DEFAULTS.lyricFontSize)
    return Math.max(10, Math.min(200, size))
  },
  setLyricFontSize: (v: number) => safeSet('lyricFontSize', String(v)),

  getLyricTranslationFontSize: () => {
    const size = safeInt('lyricTranslationFontSize', SETTING_DEFAULTS.lyricTranslationFontSize)
    return Math.max(10, Math.min(200, size))
  },
  setLyricTranslationFontSize: (v: number) => safeSet('lyricTranslationFontSize', String(v)),

  getLyricRomanFontSize: () => {
    const size = safeInt('lyricRomanFontSize', SETTING_DEFAULTS.lyricRomanFontSize)
    return Math.max(10, Math.min(200, size))
  },
  setLyricRomanFontSize: (v: number) => safeSet('lyricRomanFontSize', String(v)),

  // 跨平台自动匹配歌词（默认开启，仅本地生效）
  getLyricAutoMatch: () => safeGet('lyricAutoMatch') !== 'false',
  setLyricAutoMatch: (v: boolean) => safeSet('lyricAutoMatch', String(v)),

  // 单曲本地歌词覆盖与偏移（仅对当前浏览器生效）
  getLyricOverride: (trackKey: string): LyricOverride | null => {
    if (!trackKey) return null
    const map = safeGetJSON<Record<string, LyricOverride>>('lyric-overrides') ?? {}
    const entry = map[trackKey]
    if (!entry || !isValidLyricOverride(entry)) return null
    return entry
  },
  saveLyricOverride: (trackKey: string, override: LyricOverride) => {
    if (!trackKey || !isValidLyricOverride(override)) return
    const map = safeGetJSON<Record<string, LyricOverride>>('lyric-overrides') ?? {}
    map[trackKey] = {
      source: override.source,
      lyricId: override.lyricId,
      offsetMs: Math.round(override.offsetMs),
      ...(override.label ? { label: override.label } : {}),
      savedAt: Date.now(),
    }
    safeSetJSON('lyric-overrides', pruneLyricOverrides(map))
  },
  removeLyricOverride: (trackKey: string) => {
    if (!trackKey) return
    const map = safeGetJSON<Record<string, LyricOverride>>('lyric-overrides') ?? {}
    if (!(trackKey in map)) return
    delete map[trackKey]
    safeSetJSON('lyric-overrides', map)
  },
  clearAllLyricOverrides: () => safeRemove('lyric-overrides'),

  // TTML 在线逐词歌词
  getTtmlEnabled: () => safeGet('ttmlEnabled') !== 'false', // 默认开启
  setTtmlEnabled: (v: boolean) => safeSet('ttmlEnabled', String(v)),

  getTtmlDbUrl: () => safeGet('ttmlDbUrl') || SETTING_DEFAULTS.ttmlDbUrl,
  setTtmlDbUrl: (v: string) => safeSet('ttmlDbUrl', v),

  // Background settings
  getBgFps: () => {
    const fps = safeInt('bgFps', SETTING_DEFAULTS.bgFps)
    return [15, 30, 60].includes(fps) ? fps : SETTING_DEFAULTS.bgFps
  },
  setBgFps: (v: number) => safeSet('bgFps', String(v)),

  getBgFlowSpeed: () => {
    const speed = safeFloat('bgFlowSpeed', SETTING_DEFAULTS.bgFlowSpeed)
    return Math.max(0.5, Math.min(5, speed))
  },
  setBgFlowSpeed: (v: number) => safeSet('bgFlowSpeed', String(v)),

  getBgRenderScale: () => {
    const scale = safeFloat('bgRenderScale', SETTING_DEFAULTS.bgRenderScale)
    return [0.25, 0.5, 0.75, 1].includes(scale) ? scale : SETTING_DEFAULTS.bgRenderScale
  },
  setBgRenderScale: (v: number) => safeSet('bgRenderScale', String(v)),

  // Background mode & presets
  getBackgroundMode: (): BackgroundMode => {
    const raw = safeGet('backgroundMode')
    if (raw !== null) return isBackgroundMode(raw) ? raw : SETTING_DEFAULTS.backgroundMode
    // 旧版只有「纯黑背景」开关：升级后等价为纯色黑底
    if (safeGet(LEGACY_PURE_BLACK_KEY) === 'true') return 'solid'
    return SETTING_DEFAULTS.backgroundMode
  },
  setBackgroundMode: (v: BackgroundMode) => safeSet('backgroundMode', v),

  getBackgroundGradient: (): GradientId =>
    safeEnum('backgroundGradient', GRADIENT_IDS, SETTING_DEFAULTS.backgroundGradient),
  setBackgroundGradient: (v: GradientId) => safeSet('backgroundGradient', v),

  getBackgroundColor: (): string => {
    const raw = safeGet('backgroundColor')
    if (raw !== null) return normalizeHexColor(raw) ?? SETTING_DEFAULTS.backgroundColor
    // 只有尚未写入任何新版背景模式时，旧「纯黑」开关才同时代表纯色值
    if (safeGet('backgroundMode') === null && safeGet(LEGACY_PURE_BLACK_KEY) === 'true') return '#000000'
    return SETTING_DEFAULTS.backgroundColor
  },
  setBackgroundColor: (v: string) => {
    const normalized = normalizeHexColor(v)
    if (normalized) safeSet('backgroundColor', normalized)
  },

  getBackgroundBlur: () => {
    const blur = safeFloat('backgroundBlur', SETTING_DEFAULTS.backgroundBlur)
    return Math.max(BACKGROUND_BLUR_RANGE.min, Math.min(BACKGROUND_BLUR_RANGE.max, blur))
  },
  setBackgroundBlur: (v: number) => safeSet('backgroundBlur', String(v)),

  getBackgroundOverlay: () => {
    const overlay = safeInt('backgroundOverlay', SETTING_DEFAULTS.backgroundOverlay)
    return Math.max(BACKGROUND_OVERLAY_RANGE.min, Math.min(BACKGROUND_OVERLAY_RANGE.max, overlay))
  },
  setBackgroundOverlay: (v: number) => safeSet('backgroundOverlay', String(v)),

  // 自定义背景图片：远程链接存 localStorage，上传图片存 IndexedDB（见 backgroundImageStore.ts）
  getBackgroundImageSource: (): BackgroundImageSource =>
    safeEnum('backgroundImageSource', BACKGROUND_IMAGE_SOURCES, 'none'),
  setBackgroundImageSource: (v: BackgroundImageSource) => safeSet('backgroundImageSource', v),

  getBackgroundImageUrl: (): string => safeGet('backgroundImageUrl') ?? '',
  setBackgroundImageUrl: (v: string) => {
    if (v) safeSet('backgroundImageUrl', v)
    else safeRemove('backgroundImageUrl')
  },

  // Auth cookie persistence
  getAuthCookies: (): StoredCookie[] => safeGetJSON<StoredCookie[]>('auth-cookies') ?? [],
  setAuthCookies: (cookies: StoredCookie[]) => safeSetJSON('auth-cookies', cookies),

  upsertAuthCookie: (platform: MusicSource, cookie: string) => {
    const list = (safeGetJSON<StoredCookie[]>('auth-cookies') ?? []).filter((c) => c.platform !== platform)
    list.push({ platform, cookie })
    safeSetJSON('auth-cookies', list)
  },

  removeAuthCookie: (platform: MusicSource) => {
    const list = (safeGetJSON<StoredCookie[]>('auth-cookies') ?? []).filter((c) => c.platform !== platform)
    safeSetJSON('auth-cookies', list)
  },

  hasAuthCookie: (platform: MusicSource): boolean => {
    const list = safeGetJSON<StoredCookie[]>('auth-cookies') ?? []
    return list.some((c) => c.platform === platform)
  },

  getRejoinToken: (roomId: string): string | null => {
    const data = safeGetJSON<StoredRejoinToken>('rejoin-token')
    if (!data) return null
    if (data.roomId !== roomId) return null
    if (data.expiresAt <= Date.now()) return null
    return data.token
  },
  setRejoinToken: (roomId: string, token: string, expiresAt: number) =>
    safeSetJSON('rejoin-token', { roomId, token, expiresAt } satisfies StoredRejoinToken),
  clearRejoinToken: (roomId?: string) => {
    const data = safeGetJSON<StoredRejoinToken>('rejoin-token')
    if (!data) return
    if (roomId && data.roomId !== roomId) return
    safeRemove('rejoin-token')
  },

  // 房间密码记忆（按房间号持久化；密码房间刷新后可自动填入，无需重复输入）
  getRoomPassword: (roomId: string): string | null => {
    if (!roomId) return null
    const map = safeGetJSON<Record<string, StoredRoomPassword>>('room-passwords') ?? {}
    const entry = map[roomId]
    return typeof entry?.password === 'string' && entry.password.length > 0 ? entry.password : null
  },
  rememberRoomPassword: (roomId: string, password: string) => {
    const trimmed = password.trim()
    if (!roomId || !trimmed) return
    const map = safeGetJSON<Record<string, StoredRoomPassword>>('room-passwords') ?? {}
    map[roomId] = { password: trimmed, savedAt: Date.now() }
    safeSetJSON('room-passwords', pruneRoomPasswords(map))
  },
  forgetRoomPassword: (roomId: string) => {
    if (!roomId) return
    const map = safeGetJSON<Record<string, StoredRoomPassword>>('room-passwords') ?? {}
    if (!(roomId in map)) return
    delete map[roomId]
    safeSetJSON('room-passwords', map)
  },
  forgetAllRoomPasswords: () => safeRemove('room-passwords'),

  // QQ 音乐浏览器中继（默认关闭）
  getQqRelayEnabled: () => safeGet('qqRelayEnabled') === 'true',
  setQqRelayEnabled: (v: boolean) => safeSet('qqRelayEnabled', String(v)),

  // 默认歌单浏览器存档（结构与校验由 lib/defaultQueueArchive.ts 负责，这里只存原始 JSON）
  getDefaultQueueSnapshot: (): unknown | null => safeGetJSON('dq-snapshot'),
  setDefaultQueueSnapshot: (value: unknown) => safeSetJSON('dq-snapshot', value),
}

/** 记住的房间密码上限（超过后淘汰最久未保存的记录） */
export const MAX_REMEMBERED_ROOM_PASSWORDS = 30

/** 单条房间密码记忆记录 */
export interface StoredRoomPassword {
  password: string
  savedAt: number
}

/**
 * 淘汰超出上限的房间密码记录，保留 savedAt 最新的 limit 条。
 * 纯函数，便于单测（不触碰 localStorage）。
 */
export function pruneRoomPasswords(
  map: Record<string, StoredRoomPassword>,
  limit: number = MAX_REMEMBERED_ROOM_PASSWORDS,
): Record<string, StoredRoomPassword> {
  const entries = Object.entries(map).filter(
    ([roomId, entry]) => roomId.length > 0 && typeof entry?.password === 'string' && entry.password.length > 0,
  )
  if (entries.length <= limit) return Object.fromEntries(entries)
  entries.sort((a, b) => (b[1].savedAt ?? 0) - (a[1].savedAt ?? 0))
  return Object.fromEntries(entries.slice(0, limit))
}

/** 本地单曲歌词覆盖记忆上限（超过后淘汰最久未保存的记录） */
export const MAX_LYRIC_OVERRIDES = 200

const VALID_LYRIC_SOURCES: ReadonlySet<LyricSource> = new Set(['netease', 'tencent', 'kugou', 'lrclib'])

function isValidLyricOverride(entry: unknown): entry is LyricOverride {
  if (!entry || typeof entry !== 'object') return false
  const o = entry as Partial<LyricOverride>
  return (
    typeof o.source === 'string' &&
    VALID_LYRIC_SOURCES.has(o.source as LyricSource) &&
    typeof o.lyricId === 'string' &&
    o.lyricId.length > 0 &&
    typeof o.offsetMs === 'number' &&
    Number.isFinite(o.offsetMs)
  )
}

/** 为曲目生成稳定的本地歌词记忆键（不依赖单次点歌的随机队列 ID） */
export function getTrackLyricKey(track: { source: string; sourceId?: string; assetId?: string; id: string }): string {
  const stableId = track.sourceId || track.assetId || track.id
  return `${track.source}:${stableId}`
}

/**
 * 淘汰超出上限的本地歌词覆盖记录，保留 savedAt 最新的 limit 条。
 * 纯函数，便于单测（不触碰 localStorage）。
 */
export function pruneLyricOverrides(
  map: Record<string, LyricOverride>,
  limit: number = MAX_LYRIC_OVERRIDES,
): Record<string, LyricOverride> {
  const entries = Object.entries(map).filter(([trackKey, entry]) => trackKey.length > 0 && isValidLyricOverride(entry))
  if (entries.length <= limit) return Object.fromEntries(entries)
  entries.sort((a, b) => (b[1].savedAt ?? 0) - (a[1].savedAt ?? 0))
  return Object.fromEntries(entries.slice(0, limit))
}

/** Shape stored in localStorage for auth cookies */
export interface StoredCookie {
  platform: MusicSource
  cookie: string
}

interface StoredRejoinToken {
  roomId: string
  token: string
  expiresAt: number
}
