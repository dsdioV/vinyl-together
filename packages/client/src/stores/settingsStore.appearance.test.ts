// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_BACKGROUND_BLUR,
  DEFAULT_BACKGROUND_COLOR,
  DEFAULT_BACKGROUND_OVERLAY,
  DEFAULT_GRADIENT_ID,
  DEFAULT_THEME_ID,
} from '@/lib/appearance'

// Node 25 自带的全局 localStorage 占位在 jsdom 下不可用；换成内存实现
function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key) => (data.has(key) ? (data.get(key) as string) : null),
    key: (index) => Array.from(data.keys())[index] ?? null,
    removeItem: (key) => {
      data.delete(key)
    },
    setItem: (key, value) => {
      data.set(key, String(value))
    },
  }
}

const memoryStorage = createMemoryStorage()
Object.defineProperty(globalThis, 'localStorage', {
  value: memoryStorage,
  configurable: true,
  writable: true,
})

async function loadStore() {
  vi.resetModules()
  const mod = await import('./settingsStore')
  return mod.useSettingsStore
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  localStorage.clear()
})

describe('settingsStore appearance', () => {
  it('initializes with default theme and background settings', async () => {
    const store = await loadStore()
    const s = store.getState()

    expect(s.theme).toBe(DEFAULT_THEME_ID)
    expect(s.backgroundMode).toBe('album')
    expect(s.backgroundGradient).toBe(DEFAULT_GRADIENT_ID)
    expect(s.backgroundColor).toBe(DEFAULT_BACKGROUND_COLOR)
    expect(s.backgroundBlur).toBe(DEFAULT_BACKGROUND_BLUR)
    expect(s.backgroundOverlay).toBe(DEFAULT_BACKGROUND_OVERLAY)
    expect(s.bgImageSource).toBe('none')
    expect(s.bgImageUrl).toBe('')
    expect(s.bgImageData).toBe('')
  })

  it('persists theme, gradient, blur, overlay and normalized solid colors', async () => {
    const store = await loadStore()
    const s = store.getState()

    s.setTheme('forest')
    expect(store.getState().theme).toBe('forest')
    expect(localStorage.getItem('mt-theme')).toBe('forest')

    s.setBackgroundMode('gradient')
    expect(localStorage.getItem('mt-backgroundMode')).toBe('gradient')

    s.setBackgroundGradient('peach')
    expect(store.getState().backgroundGradient).toBe('peach')
    expect(localStorage.getItem('mt-backgroundGradient')).toBe('peach')

    s.setBackgroundBlur(12)
    s.setBackgroundOverlay(60)
    expect(store.getState().backgroundBlur).toBe(12)
    expect(localStorage.getItem('mt-backgroundBlur')).toBe('12')
    expect(store.getState().backgroundOverlay).toBe(60)
    expect(localStorage.getItem('mt-backgroundOverlay')).toBe('60')

    s.setBackgroundColor('ABC')
    expect(store.getState().backgroundColor).toBe('#aabbcc')
    expect(localStorage.getItem('mt-backgroundColor')).toBe('#aabbcc')

    // 非法色值被忽略，不覆盖已有设置
    s.setBackgroundColor('not-a-color')
    expect(store.getState().backgroundColor).toBe('#aabbcc')
    expect(localStorage.getItem('mt-backgroundColor')).toBe('#aabbcc')
  })

  it('validates and persists remote background image links', async () => {
    const store = await loadStore()
    const s = store.getState()

    expect(await s.setBgImageUrl('ftp://example.com/bg.jpg')).toBe(false)
    expect(store.getState().bgImageSource).toBe('none')
    expect(localStorage.getItem('mt-backgroundImageSource')).toBeNull()

    expect(await s.setBgImageUrl('https://example.com/bg.jpg')).toBe(true)
    expect(store.getState().bgImageSource).toBe('url')
    expect(store.getState().bgImageUrl).toBe('https://example.com/bg.jpg')
    expect(store.getState().bgImageData).toBe('')
    expect(localStorage.getItem('mt-backgroundImageSource')).toBe('url')
    expect(localStorage.getItem('mt-backgroundImageUrl')).toBe('https://example.com/bg.jpg')

    await store.getState().clearBgImage()
    expect(store.getState().bgImageSource).toBe('none')
    expect(store.getState().bgImageUrl).toBe('')
    expect(localStorage.getItem('mt-backgroundImageSource')).toBe('none')
    expect(localStorage.getItem('mt-backgroundImageUrl')).toBeNull()
  })

  it('reads uploaded images when IndexedDB is unavailable but still applies them in-session', async () => {
    const store = await loadStore()

    const invalidFile = new File(['plain text'], 'note.txt', { type: 'text/plain' })
    await expect(store.getState().uploadBgImage(invalidFile)).rejects.toThrow('仅支持')

    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'bg.png', { type: 'image/png' })
    const result = await store.getState().uploadBgImage(pngFile)
    expect(result.persisted).toBe(false)
    expect(result.applied).toBe(true)

    const state = store.getState()
    expect(state.bgImageSource).toBe('upload')
    expect(state.bgImageData.startsWith('data:image/png;base64,')).toBe(true)
    expect(state.bgImageUrl).toBe('')
    expect(localStorage.getItem('mt-backgroundImageSource')).toBe('upload')
    expect(localStorage.getItem('mt-backgroundImageUrl')).toBeNull()

    await store.getState().clearBgImage()
    expect(store.getState().bgImageSource).toBe('none')
    expect(store.getState().bgImageData).toBe('')
  })

  it('resets every appearance setting with resetAppearance', async () => {
    const store = await loadStore()
    const s = store.getState()
    s.setTheme('sakura')
    s.setBackgroundMode('solid')
    s.setBackgroundGradient('mint')
    s.setBackgroundColor('#f3e8dc')
    s.setBackgroundBlur(20)
    s.setBackgroundOverlay(70)
    s.setBgFps(60)
    s.setBgFlowSpeed(4.5)
    s.setBgRenderScale(1)
    await s.setBgImageUrl('https://example.com/bg.jpg')

    await store.getState().resetAppearance()
    const reset = store.getState()
    expect(reset.theme).toBe(DEFAULT_THEME_ID)
    expect(reset.backgroundMode).toBe('album')
    expect(reset.backgroundGradient).toBe(DEFAULT_GRADIENT_ID)
    expect(reset.backgroundColor).toBe(DEFAULT_BACKGROUND_COLOR)
    expect(reset.backgroundBlur).toBe(DEFAULT_BACKGROUND_BLUR)
    expect(reset.backgroundOverlay).toBe(DEFAULT_BACKGROUND_OVERLAY)
    expect(reset.bgFps).toBe(reset.bgFpsDefault)
    expect(reset.bgFlowSpeed).toBe(reset.bgFlowSpeedDefault)
    expect(reset.bgRenderScale).toBe(reset.bgRenderScaleDefault)
    expect(reset.bgImageSource).toBe('none')
    expect(reset.bgImageUrl).toBe('')
    expect(reset.bgImageData).toBe('')
    expect(localStorage.getItem('mt-theme')).toBe(DEFAULT_THEME_ID)
    expect(localStorage.getItem('mt-backgroundMode')).toBe('album')
    expect(localStorage.getItem('mt-backgroundImageUrl')).toBeNull()
  })
})

describe('appearance persistence compatibility', () => {
  it('migrates the legacy pureBlackBackground switch to a solid black background', async () => {
    localStorage.setItem('mt-pureBlackBackground', 'true')
    const store = await loadStore()

    expect(store.getState().backgroundMode).toBe('solid')
    expect(store.getState().backgroundColor).toBe('#000000')

    // 新设置写入后以新设置为准，不再受旧开关影响
    store.getState().setBackgroundMode('album')
    store.getState().setBackgroundColor('#112233')
    const { storage } = await import('@/lib/storage')
    expect(storage.getBackgroundMode()).toBe('album')
    expect(storage.getBackgroundColor()).toBe('#112233')
  })

  it('safely falls back on corrupted stored values and clamps numeric ranges', async () => {
    localStorage.setItem('mt-theme', 'neon')
    localStorage.setItem('mt-backgroundMode', 'video')
    localStorage.setItem('mt-backgroundGradient', 'unknown')
    localStorage.setItem('mt-backgroundColor', 'oops')
    localStorage.setItem('mt-backgroundBlur', '99')
    localStorage.setItem('mt-backgroundOverlay', '1')
    localStorage.setItem('mt-backgroundImageSource', 'elsewhere')

    const store = await loadStore()
    const s = store.getState()
    expect(s.theme).toBe(DEFAULT_THEME_ID)
    expect(s.backgroundMode).toBe('album')
    expect(s.backgroundGradient).toBe(DEFAULT_GRADIENT_ID)
    expect(s.backgroundColor).toBe(DEFAULT_BACKGROUND_COLOR)
    expect(s.backgroundBlur).toBe(30)
    expect(s.backgroundOverlay).toBe(15)
    expect(s.bgImageSource).toBe('none')
  })

  it('does not leak legacy migration once an explicit new mode exists', async () => {
    localStorage.setItem('mt-pureBlackBackground', 'true')
    localStorage.setItem('mt-backgroundMode', 'gradient')
    const store = await loadStore()
    expect(store.getState().backgroundMode).toBe('gradient')
    expect(store.getState().backgroundColor).toBe(DEFAULT_BACKGROUND_COLOR)
  })
})
