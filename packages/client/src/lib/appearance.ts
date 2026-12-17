/**
 * 外观（主题与背景）的纯数据与工具函数。
 *
 * CSS 中的主题 token 定义在 `index.css`，这里保存 UI 可枚举的元数据、
 * 背景预设及与 DOM 无关的校验/计算逻辑，便于单测与持久化层复用。
 */

// ---------------------------------------------------------------------------
// 主题
// ---------------------------------------------------------------------------

export const THEME_IDS = ['midnight', 'ocean', 'forest', 'sunset', 'lavender', 'sakura', 'daylight', 'matcha'] as const

export type ThemeId = (typeof THEME_IDS)[number]

export type ThemeMode = 'dark' | 'light'

export interface ThemePreview {
  background: string
  card: string
  foreground: string
  accent: string
  accentForeground: string
}

export interface ThemeMeta {
  id: ThemeId
  name: string
  description: string
  mode: ThemeMode
  /** 浏览器地址栏/状态栏使用的主题色 */
  browserColor: string
  preview: ThemePreview
}

export const DEFAULT_THEME_ID: ThemeId = 'midnight'

export const THEMES: readonly ThemeMeta[] = [
  {
    id: 'midnight',
    name: '午夜',
    description: '经典暗色，柔和蓝灰',
    mode: 'dark',
    browserColor: '#18181b',
    preview: {
      background: '#18181b',
      card: '#27272a',
      foreground: '#fafafa',
      accent: '#fafafa',
      accentForeground: '#27272a',
    },
  },
  {
    id: 'ocean',
    name: '深海',
    description: '静谧蓝调，清透青蓝',
    mode: 'dark',
    browserColor: '#0d1a2b',
    preview: {
      background: '#0d1a2b',
      card: '#172b42',
      foreground: '#f1f7fc',
      accent: '#67d5e8',
      accentForeground: '#0d1a2b',
    },
  },
  {
    id: 'forest',
    name: '森野',
    description: '墨绿林间，薄荷点缀',
    mode: 'dark',
    browserColor: '#101f18',
    preview: {
      background: '#101f18',
      card: '#1a2f24',
      foreground: '#f2f8f3',
      accent: '#7ed9a3',
      accentForeground: '#102018',
    },
  },
  {
    id: 'sunset',
    name: '落日',
    description: '暖棕余晖，琥珀金',
    mode: 'dark',
    browserColor: '#221a15',
    preview: {
      background: '#221a15',
      card: '#352920',
      foreground: '#fcf5ec',
      accent: '#ecb35e',
      accentForeground: '#2a1c10',
    },
  },
  {
    id: 'lavender',
    name: '薰衣草',
    description: '暗夜紫雾，温柔兰紫',
    mode: 'dark',
    browserColor: '#1d162a',
    preview: {
      background: '#1d162a',
      card: '#2d223f',
      foreground: '#f7f3ff',
      accent: '#c4a5f5',
      accentForeground: '#221632',
    },
  },
  {
    id: 'sakura',
    name: '樱花',
    description: '浅粉奶油，浪漫玫瑰',
    mode: 'light',
    browserColor: '#fbf2f4',
    preview: {
      background: '#fbf2f4',
      card: '#fffafb',
      foreground: '#2f1f27',
      accent: '#b93461',
      accentForeground: '#fff7f9',
    },
  },
  {
    id: 'daylight',
    name: '晴空',
    description: '清透浅色，明朗湛蓝',
    mode: 'light',
    browserColor: '#f3f7fc',
    preview: {
      background: '#f3f7fc',
      card: '#ffffff',
      foreground: '#182230',
      accent: '#2f6fce',
      accentForeground: '#f7fbff',
    },
  },
  {
    id: 'matcha',
    name: '抹茶',
    description: '奶绿浅色，自然清新',
    mode: 'light',
    browserColor: '#f3f6ed',
    preview: {
      background: '#f3f6ed',
      card: '#fcfdf8',
      foreground: '#202b21',
      accent: '#3d7d54',
      accentForeground: '#f8fcf7',
    },
  },
]

const THEME_MAP = Object.fromEntries(THEMES.map((theme) => [theme.id, theme])) as Record<ThemeId, ThemeMeta>

export function isThemeId(value: string): value is ThemeId {
  return (THEME_IDS as readonly string[]).includes(value)
}

export function getThemeMeta(id: ThemeId): ThemeMeta {
  return THEME_MAP[id] ?? THEME_MAP[DEFAULT_THEME_ID]
}

// ---------------------------------------------------------------------------
// 背景预设
// ---------------------------------------------------------------------------

export const GRADIENT_IDS = ['aurora', 'nebula', 'sunset', 'forest', 'ocean', 'galaxy', 'peach', 'mint'] as const

export type GradientId = (typeof GRADIENT_IDS)[number]

/** 播放器舞台前景（歌词、歌曲信息、控制按钮）在背景上的明暗色调 */
export type StageTone = 'light' | 'dark'

export interface GradientMeta {
  id: GradientId
  name: string
  description: string
  /** 完整的 CSS background 简写 */
  css: string
  /** 该渐变上文字应使用的明暗色调：light = 浅色文字，dark = 深色文字 */
  stageTone: StageTone
}

export const DEFAULT_GRADIENT_ID: GradientId = 'aurora'

export const GRADIENTS: readonly GradientMeta[] = [
  {
    id: 'aurora',
    name: '极光',
    description: '深蓝极光',
    css: 'radial-gradient(90% 120% at 8% 12%, #1d4ed8 0%, transparent 58%), radial-gradient(90% 100% at 92% 10%, #0891b2 0%, transparent 56%), radial-gradient(120% 120% at 55% 100%, #7c3aed 0%, transparent 62%), #071226',
    stageTone: 'light',
  },
  {
    id: 'nebula',
    name: '星云',
    description: '玫紫星云',
    css: 'radial-gradient(90% 110% at 18% 20%, #be185d 0%, transparent 55%), radial-gradient(100% 110% at 88% 16%, #0ea5e9 0%, transparent 52%), radial-gradient(110% 120% at 50% 100%, #4c1d95 0%, transparent 60%), #090718',
    stageTone: 'light',
  },
  {
    id: 'sunset',
    name: '暮光',
    description: '橙红晚霞',
    css: 'radial-gradient(100% 120% at 15% 15%, #f97316 0%, transparent 55%), radial-gradient(100% 110% at 88% 22%, #e11d48 0%, transparent 54%), radial-gradient(120% 120% at 46% 100%, #4c1d95 0%, transparent 62%), #1c0b1e',
    stageTone: 'light',
  },
  {
    id: 'forest',
    name: '林间',
    description: '暮色森林',
    css: 'radial-gradient(95% 120% at 14% 14%, #047857 0%, transparent 56%), radial-gradient(90% 110% at 88% 18%, #0f766e 0%, transparent 54%), radial-gradient(120% 120% at 50% 100%, #365314 0%, transparent 62%), #071510',
    stageTone: 'light',
  },
  {
    id: 'ocean',
    name: '潮汐',
    description: '蔚蓝深海',
    css: 'radial-gradient(100% 120% at 10% 14%, #0369a1 0%, transparent 56%), radial-gradient(95% 110% at 90% 20%, #0d9488 0%, transparent 54%), radial-gradient(120% 120% at 50% 100%, #1e3a8a 0%, transparent 62%), #07101f',
    stageTone: 'light',
  },
  {
    id: 'galaxy',
    name: '银河',
    description: '紫粉星河',
    css: 'radial-gradient(90% 120% at 12% 16%, #6d28d9 0%, transparent 56%), radial-gradient(95% 110% at 86% 14%, #db2777 0%, transparent 52%), radial-gradient(120% 120% at 50% 100%, #1d4ed8 0%, transparent 62%), #0a0719',
    stageTone: 'light',
  },
  {
    id: 'peach',
    name: '蜜桃',
    description: '柔粉蜜桃',
    css: 'radial-gradient(100% 120% at 12% 10%, #fecdd3 0%, transparent 56%), radial-gradient(95% 110% at 88% 16%, #fed7aa 0%, transparent 56%), radial-gradient(120% 120% at 50% 100%, #e9d5ff 0%, transparent 64%), #fff1f2',
    stageTone: 'dark',
  },
  {
    id: 'mint',
    name: '薄荷',
    description: '清透薄荷',
    css: 'radial-gradient(100% 120% at 12% 12%, #a7f3d0 0%, transparent 56%), radial-gradient(95% 110% at 88% 14%, #bae6fd 0%, transparent 56%), radial-gradient(120% 120% at 50% 100%, #fef3c7 0%, transparent 64%), #ecfdf5',
    stageTone: 'dark',
  },
]

const GRADIENT_MAP = Object.fromEntries(GRADIENTS.map((gradient) => [gradient.id, gradient])) as Record<
  GradientId,
  GradientMeta
>

export function isGradientId(value: string): value is GradientId {
  return (GRADIENT_IDS as readonly string[]).includes(value)
}

export function getGradientMeta(id: GradientId): GradientMeta {
  return GRADIENT_MAP[id] ?? GRADIENT_MAP[DEFAULT_GRADIENT_ID]
}

// ---------------------------------------------------------------------------
// 背景模式 / 图片源
// ---------------------------------------------------------------------------

export const BACKGROUND_MODES = ['album', 'gradient', 'image', 'solid'] as const

export type BackgroundMode = (typeof BACKGROUND_MODES)[number]

export const DEFAULT_BACKGROUND_MODE: BackgroundMode = 'album'

export const BACKGROUND_IMAGE_SOURCES = ['none', 'upload', 'url'] as const

export type BackgroundImageSource = (typeof BACKGROUND_IMAGE_SOURCES)[number]

export function isBackgroundMode(value: string): value is BackgroundMode {
  return (BACKGROUND_MODES as readonly string[]).includes(value)
}

export function isBackgroundImageSource(value: string): value is BackgroundImageSource {
  return (BACKGROUND_IMAGE_SOURCES as readonly string[]).includes(value)
}

export const DEFAULT_BACKGROUND_COLOR = '#09090b'

export const SOLID_COLOR_PRESETS: readonly { name: string; value: string }[] = [
  { name: '墨黑', value: '#09090b' },
  { name: '午夜蓝', value: '#0f172a' },
  { name: '松墨', value: '#0f1f18' },
  { name: '咖啡', value: '#24170f' },
  { name: '酒红', value: '#2a1019' },
  { name: '暮紫', value: '#1e1630' },
  { name: '雾白', value: '#eef2f7' },
  { name: '暖沙', value: '#f3e8dc' },
]

export const DEFAULT_BACKGROUND_BLUR = 6
export const DEFAULT_BACKGROUND_OVERLAY = 45

export const BACKGROUND_BLUR_RANGE = { min: 0, max: 30 } as const
export const BACKGROUND_OVERLAY_RANGE = { min: 15, max: 85 } as const

export const MAX_BACKGROUND_IMAGE_BYTES = 15 * 1024 * 1024

// ---------------------------------------------------------------------------
// 校验 / 格式化
// ---------------------------------------------------------------------------

/** 将 #RGB / #RRGGBB 规范化为小写 #rrggbb；非法输入返回 null */
export function normalizeHexColor(input: string): string | null {
  const trimmed = input.trim()
  const match = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed)
  if (!match) return null
  const hex = match[1].toLowerCase()
  if (hex.length === 3) {
    return `#${hex
      .split('')
      .map((ch) => ch + ch)
      .join('')}`
  }
  return `#${hex}`
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const normalized = normalizeHexColor(hex)
  if (!normalized) return null
  return {
    r: parseInt(normalized.slice(1, 3), 16),
    g: parseInt(normalized.slice(3, 5), 16),
    b: parseInt(normalized.slice(5, 7), 16),
  }
}

/** WCAG 相对亮度（sRGB） */
export function getRelativeLuminance(hex: string): number {
  const rgb = hexToRgb(hex)
  if (!rgb) return 0
  const channel = (value: number) => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b)
}

export const STAGE_LIGHT_TEXT = '#ffffff'
export const STAGE_DARK_TEXT = '#0b0b0f'

/** 基于背景色亮度返回可读的前景色（深色或浅色） */
export function getReadableTextColor(background: string): string {
  return getRelativeLuminance(background) > 0.179 ? STAGE_DARK_TEXT : STAGE_LIGHT_TEXT
}

/**
 * 采用 http/https 的远程图片地址；空字符串或非法协议返回 null。
 * 不在这里处理 `data:` 上传图片（上传图片存 IndexedDB）。
 */
export function normalizeBackgroundImageUrl(input: string): string | null {
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > 4096) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.hostname) return null
    return url.href
  } catch {
    return null
  }
}

const ACCEPTED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
])

/** 校验上传图片，返回错误文案；通过时返回 null */
export function validateBackgroundImageFile(file: { type: string; size: number }): string | null {
  if (!ACCEPTED_IMAGE_TYPES.has(file.type.toLowerCase())) {
    return '仅支持 PNG、JPG、WebP、GIF、AVIF 或 BMP 格式的图片'
  }
  if (file.size <= 0) return '图片文件为空，请重新选择'
  if (file.size > MAX_BACKGROUND_IMAGE_BYTES) return '图片大小不能超过 15 MB'
  return null
}

/** 将图片地址安全地包成 CSS url()，避免引号/换行破坏内联样式 */
export function toCssBackgroundImage(src: string): string {
  const escaped = src
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]/g, '')
  return `url("${escaped}")`
}

/** 当前生效的自定义图片（上传的图片优先于远程链接，由 source 决定） */
export function getActiveBackgroundImage(input: {
  bgImageSource: BackgroundImageSource
  bgImageUrl: string
  bgImageData: string
}): string {
  if (input.bgImageSource === 'upload') return input.bgImageData
  if (input.bgImageSource === 'url') return input.bgImageUrl
  return ''
}

// ---------------------------------------------------------------------------
// 播放器舞台前景色计算
// ---------------------------------------------------------------------------

export interface StageAppearanceInput {
  themeId: ThemeId
  mode: BackgroundMode
  hasAlbumArt: boolean
  hasImage: boolean
  gradientId: GradientId
  solidColor: string
}

export interface StageAppearance {
  /** 可直接注入 `--stage-foreground` 的 CSS 颜色或 var() 表达式 */
  color: string
  tone: StageTone
}

/**
 * 播放器舞台的文字颜色由背景本身决定，而不是由页面主题决定：
 * - 专辑流体 / 自定义图片使用浅色文字；
 * - 渐变按预设明暗选择；
 * - 纯色按亮度自动选择黑/白；
 * - 没有实际背景时回退到当前主题的前景色。
 */
export function resolveStageAppearance(input: StageAppearanceInput): StageAppearance {
  const fallback = (): StageAppearance => ({
    color: 'var(--foreground)',
    tone: getThemeMeta(input.themeId).mode === 'dark' ? 'light' : 'dark',
  })

  switch (input.mode) {
    case 'album':
      return input.hasAlbumArt ? { color: STAGE_LIGHT_TEXT, tone: 'light' } : fallback()
    case 'image':
      return input.hasImage ? { color: STAGE_LIGHT_TEXT, tone: 'light' } : fallback()
    case 'gradient': {
      const gradient = getGradientMeta(input.gradientId)
      return gradient.stageTone === 'light'
        ? { color: STAGE_LIGHT_TEXT, tone: 'light' }
        : { color: STAGE_DARK_TEXT, tone: 'dark' }
    }
    case 'solid': {
      const color = getReadableTextColor(input.solidColor)
      return { color, tone: color === STAGE_LIGHT_TEXT ? 'light' : 'dark' }
    }
  }
}

// ---------------------------------------------------------------------------
// DOM 同步
// ---------------------------------------------------------------------------

/** 将主题写入 <html>，同步 color-scheme 与浏览器主题色 */
export function applyThemeToDocument(themeId: ThemeId): void {
  if (typeof document === 'undefined') return
  const meta = getThemeMeta(themeId)
  const root = document.documentElement
  root.dataset.theme = meta.id
  root.style.colorScheme = meta.mode
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', meta.mode)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', meta.browserColor)
}
