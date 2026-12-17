// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_GRADIENT_ID,
  DEFAULT_THEME_ID,
  GRADIENTS,
  GRADIENT_IDS,
  SOLID_COLOR_PRESETS,
  STAGE_DARK_TEXT,
  STAGE_LIGHT_TEXT,
  THEMES,
  THEME_IDS,
  applyThemeToDocument,
  getActiveBackgroundImage,
  getGradientMeta,
  getReadableTextColor,
  getRelativeLuminance,
  getThemeMeta,
  hexToRgb,
  isBackgroundImageSource,
  isBackgroundMode,
  isGradientId,
  isThemeId,
  normalizeBackgroundImageUrl,
  normalizeHexColor,
  resolveStageAppearance,
  toCssBackgroundImage,
  validateBackgroundImageFile,
  type GradientId,
  type ThemeId,
} from './appearance'

afterEach(() => {
  document.documentElement.removeAttribute('data-theme')
  document.documentElement.style.colorScheme = ''
  document.head.innerHTML = ''
})

describe('appearance presets', () => {
  it('exposes unique theme and gradient ids with valid metadata', () => {
    expect(new Set(THEME_IDS).size).toBe(THEME_IDS.length)
    expect(new Set(GRADIENT_IDS).size).toBe(GRADIENT_IDS.length)
    expect(THEMES.map((t) => t.id)).toEqual([...THEME_IDS])
    expect(GRADIENTS.map((g) => g.id)).toEqual([...GRADIENT_IDS])
    expect(THEMES.some((t) => t.mode === 'dark')).toBe(true)
    expect(THEMES.some((t) => t.mode === 'light')).toBe(true)
    expect(GRADIENTS.some((g) => g.stageTone === 'light')).toBe(true)
    expect(GRADIENTS.some((g) => g.stageTone === 'dark')).toBe(true)
    for (const theme of THEMES) {
      expect(theme.name.length).toBeGreaterThan(0)
      expect(theme.preview.background).toMatch(/^#[0-9a-f]{6}$/i)
      expect(theme.browserColor).toMatch(/^#[0-9a-f]{6}$/i)
    }
    for (const gradient of GRADIENTS) {
      expect(gradient.css).toContain('gradient(')
    }
    expect(SOLID_COLOR_PRESETS.length).toBeGreaterThanOrEqual(6)
    for (const preset of SOLID_COLOR_PRESETS) {
      expect(normalizeHexColor(preset.value)).toBe(preset.value)
    }
  })

  it('validates ids and falls back to defaults for unknown values', () => {
    expect(isThemeId('ocean')).toBe(true)
    expect(isThemeId('unknown')).toBe(false)
    expect(isGradientId('peach')).toBe(true)
    expect(isGradientId('unknown')).toBe(false)
    expect(isBackgroundMode('image')).toBe(true)
    expect(isBackgroundMode('transparent')).toBe(false)
    expect(isBackgroundImageSource('upload')).toBe(true)
    expect(isBackgroundImageSource('remote')).toBe(false)

    expect(getThemeMeta('not-a-theme' as ThemeId).id).toBe(DEFAULT_THEME_ID)
    expect(getGradientMeta('not-a-gradient' as GradientId).id).toBe(DEFAULT_GRADIENT_ID)
  })
})

describe('color helpers', () => {
  it('normalizes 3/6 digit hex colors and rejects invalid input', () => {
    expect(normalizeHexColor('#abc')).toBe('#aabbcc')
    expect(normalizeHexColor('ABC')).toBe('#aabbcc')
    expect(normalizeHexColor('  #A1B2C3  ')).toBe('#a1b2c3')
    expect(normalizeHexColor('#12')).toBeNull()
    expect(normalizeHexColor('red')).toBeNull()
    expect(normalizeHexColor('#12345')).toBeNull()
    expect(normalizeHexColor('')).toBeNull()
    expect(normalizeHexColor('#gggggg')).toBeNull()
  })

  it('converts hex to rgb and computes relative luminance', () => {
    expect(hexToRgb('#fff')).toEqual({ r: 255, g: 255, b: 255 })
    expect(hexToRgb('#0f172a')).toEqual({ r: 15, g: 23, b: 42 })
    expect(hexToRgb('invalid')).toBeNull()
    expect(getRelativeLuminance('#ffffff')).toBeCloseTo(1, 5)
    expect(getRelativeLuminance('#000000')).toBe(0)
    expect(getRelativeLuminance('invalid')).toBe(0)
  })

  it('chooses readable stage text for solid backgrounds', () => {
    expect(getReadableTextColor('#000000')).toBe(STAGE_LIGHT_TEXT)
    expect(getReadableTextColor('#09090b')).toBe(STAGE_LIGHT_TEXT)
    expect(getReadableTextColor('#ffffff')).toBe(STAGE_DARK_TEXT)
    expect(getReadableTextColor('#eef2f7')).toBe(STAGE_DARK_TEXT)
    expect(getReadableTextColor('#f3e8dc')).toBe(STAGE_DARK_TEXT)
  })
})

describe('background validation helpers', () => {
  it('accepts only http/https image URLs', () => {
    expect(normalizeBackgroundImageUrl('https://example.com/bg.jpg')).toBe('https://example.com/bg.jpg')
    expect(normalizeBackgroundImageUrl('  http://example.com/a.png?x=1  ')).toBe('http://example.com/a.png?x=1')
    expect(normalizeBackgroundImageUrl('ftp://example.com/bg.jpg')).toBeNull()
    expect(normalizeBackgroundImageUrl('javascript:alert(1)')).toBeNull()
    expect(normalizeBackgroundImageUrl('data:image/png;base64,AAAA')).toBeNull()
    expect(normalizeBackgroundImageUrl('not a url')).toBeNull()
    expect(normalizeBackgroundImageUrl('')).toBeNull()
    expect(normalizeBackgroundImageUrl(`https://example.com/${'a'.repeat(5000)}.jpg`)).toBeNull()
  })

  it('validates file type and size limits', () => {
    expect(validateBackgroundImageFile({ type: 'image/png', size: 1024 })).toBeNull()
    expect(validateBackgroundImageFile({ type: 'IMAGE/JPEG', size: 1024 })).toBeNull()
    expect(validateBackgroundImageFile({ type: 'image/webp', size: 15 * 1024 * 1024 })).toBeNull()
    expect(validateBackgroundImageFile({ type: 'image/svg+xml', size: 1024 })).toContain('仅支持')
    expect(validateBackgroundImageFile({ type: 'text/html', size: 1024 })).toContain('仅支持')
    expect(validateBackgroundImageFile({ type: 'image/png', size: 0 })).toContain('为空')
    expect(validateBackgroundImageFile({ type: 'image/png', size: 15 * 1024 * 1024 + 1 })).toContain('15 MB')
  })

  it('escapes image URLs for CSS and picks the active image source', () => {
    expect(toCssBackgroundImage('https://example.com/a"b\\c.png')).toBe('url("https://example.com/a\\"b\\\\c.png")')
    expect(toCssBackgroundImage('data:image/png;base64,AA\nBB')).toBe('url("data:image/png;base64,AABB")')

    expect(
      getActiveBackgroundImage({ bgImageSource: 'none', bgImageUrl: 'https://x.test/a.png', bgImageData: 'data:x' }),
    ).toBe('')
    expect(
      getActiveBackgroundImage({
        bgImageSource: 'url',
        bgImageUrl: 'https://x.test/a.png',
        bgImageData: 'data:x',
      }),
    ).toBe('https://x.test/a.png')
    expect(
      getActiveBackgroundImage({ bgImageSource: 'upload', bgImageUrl: 'https://x.test/a.png', bgImageData: 'data:x' }),
    ).toBe('data:x')
  })
})

describe('stage appearance resolution', () => {
  const base = {
    themeId: 'midnight' as ThemeId,
    mode: 'album' as const,
    hasAlbumArt: true,
    hasImage: false,
    gradientId: 'aurora' as GradientId,
    solidColor: '#09090b',
  }

  it('uses light text over album fluid / custom images', () => {
    expect(resolveStageAppearance(base)).toEqual({ color: STAGE_LIGHT_TEXT, tone: 'light' })
    expect(resolveStageAppearance({ ...base, mode: 'image', hasImage: true })).toEqual({
      color: STAGE_LIGHT_TEXT,
      tone: 'light',
    })
  })

  it('falls back to the theme foreground when no artwork or image is available', () => {
    expect(resolveStageAppearance({ ...base, hasAlbumArt: false })).toEqual({
      color: 'var(--foreground)',
      tone: 'light',
    })
    expect(resolveStageAppearance({ ...base, themeId: 'sakura', mode: 'image', hasImage: false })).toEqual({
      color: 'var(--foreground)',
      tone: 'dark',
    })
  })

  it('adapts gradient tone to the preset and solid tone to color luminance', () => {
    expect(resolveStageAppearance({ ...base, mode: 'gradient', gradientId: 'nebula' })).toEqual({
      color: STAGE_LIGHT_TEXT,
      tone: 'light',
    })
    expect(resolveStageAppearance({ ...base, mode: 'gradient', gradientId: 'peach' })).toEqual({
      color: STAGE_DARK_TEXT,
      tone: 'dark',
    })
    expect(resolveStageAppearance({ ...base, mode: 'solid', solidColor: '#09090b' })).toEqual({
      color: STAGE_LIGHT_TEXT,
      tone: 'light',
    })
    expect(resolveStageAppearance({ ...base, mode: 'solid', solidColor: '#eef2f7' })).toEqual({
      color: STAGE_DARK_TEXT,
      tone: 'dark',
    })
  })
})

describe('applyThemeToDocument', () => {
  it('writes theme id, color scheme and meta tags to the document', () => {
    document.head.innerHTML =
      '<meta name="color-scheme" content="dark light" /><meta name="theme-color" content="#18181b" />'
    applyThemeToDocument('daylight')

    expect(document.documentElement.dataset.theme).toBe('daylight')
    expect(document.documentElement.style.colorScheme).toBe('light')
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('light')
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe('#f3f7fc')

    applyThemeToDocument('ocean')
    expect(document.documentElement.dataset.theme).toBe('ocean')
    expect(document.documentElement.style.colorScheme).toBe('dark')
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')).toBe('dark')
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe('#0d1a2b')
  })
})
