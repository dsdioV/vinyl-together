import { create } from 'zustand'
import { storage, SETTING_DEFAULTS } from '@/lib/storage'
import type { BackgroundImageSource, BackgroundMode, GradientId, ThemeId } from '@/lib/appearance'
import { normalizeBackgroundImageUrl, normalizeHexColor, validateBackgroundImageFile } from '@/lib/appearance'
import {
  deleteBackgroundImage,
  loadBackgroundImage,
  readFileAsDataUrl,
  saveBackgroundImage,
} from '@/lib/backgroundImageStore'

// 重新导出供 UI 层使用
export { SETTING_DEFAULTS }

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

/** 默认值表的 key 类型 */
type SettingKey = keyof typeof SETTING_DEFAULTS

/** 从默认值表的 key 推导出 value 类型 */
type SettingValue<K extends SettingKey> = (typeof SETTING_DEFAULTS)[K]

/** 每个 resettable key 在 store 中生成的四个字段名 */
type ResettableFields<K extends string, V> = {
  [P in K]: V
} & {
  [P in `${K}Default`]: V
} & {
  [P in `set${Capitalize<K>}`]: (v: V) => void
} & {
  [P in `reset${Capitalize<K>}`]: () => void
}

/** 自定义背景图片的运行时状态与动作（上传图片存 IndexedDB，不放进 localStorage） */
interface BackgroundImageActions {
  bgImageSource: BackgroundImageSource
  /** 远程图片地址（持久化在 localStorage） */
  bgImageUrl: string
  /** 上传图片的 data URL（从 IndexedDB 读取后放在内存中） */
  bgImageData: string
  /** IndexedDB 启动读取只尝试一次 */
  bgImageLoaded: boolean
  /** 应用远程图片地址；返回是否通过校验 */
  setBgImageUrl: (url: string) => Promise<boolean>
  /** 读取并应用上传的图片；返回是否成功写入 IndexedDB（失败时仍在本会话生效） */
  uploadBgImage: (file: File) => Promise<{ persisted: boolean }>
  /** 启动时从 IndexedDB 恢复上传图片 */
  loadBgImageUpload: () => Promise<void>
  /** 移除自定义背景图片（上传与链接一并清除） */
  clearBgImage: () => Promise<void>
  /** 一键恢复全部外观默认值 */
  resetAppearance: () => Promise<void>
}

/** 合并所有 resettable key 的字段为完整 SettingsStore 类型 */
type SettingsStore = ResettableFields<'theme', ThemeId> &
  ResettableFields<'backgroundMode', BackgroundMode> &
  ResettableFields<'backgroundGradient', GradientId> &
  ResettableFields<'backgroundColor', string> &
  ResettableFields<'backgroundBlur', number> &
  ResettableFields<'backgroundOverlay', number> &
  ResettableFields<'lyricAutoMatch', boolean> &
  ResettableFields<'ttmlEnabled', boolean> &
  ResettableFields<'ttmlDbUrl', string> &
  ResettableFields<'lyricAlignAnchor', 'top' | 'center' | 'bottom'> &
  ResettableFields<'lyricAlignPosition', number> &
  ResettableFields<'lyricEnableSpring', boolean> &
  ResettableFields<'lyricEnableBlur', boolean> &
  ResettableFields<'lyricEnableScale', boolean> &
  ResettableFields<'lyricFontWeight', number> &
  ResettableFields<'lyricFontSize', number> &
  ResettableFields<'lyricTranslationFontSize', number> &
  ResettableFields<'lyricRomanFontSize', number> &
  ResettableFields<'bgFps', number> &
  ResettableFields<'bgFlowSpeed', number> &
  ResettableFields<'bgRenderScale', number> &
  BackgroundImageActions

// ---------------------------------------------------------------------------
// Store 实现
// ---------------------------------------------------------------------------

/** 首字母大写 */
function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export const useSettingsStore = create<SettingsStore>((set, get) => {
  /**
   * resettable 工厂：为每个 setting key 生成 4 个 store 字段
   *   key         → 当前值
   *   keyDefault  → 默认值（只读）
   *   setKey      → setter（持久化 + 更新 store）
   *   resetKey    → 恢复默认值
   */
  function resettable<K extends SettingKey>(
    key: K,
    load: () => SettingValue<K>,
    persist: (v: SettingValue<K>) => void,
  ): Record<string, unknown> {
    const defaultValue = SETTING_DEFAULTS[key]
    const initial = load()
    const cap = capitalize(key)

    const setValue = (v: SettingValue<K>) => {
      persist(v)
      set({ [key]: v } as Partial<SettingsStore>)
    }

    return {
      [key]: initial,
      [`${key}Default`]: defaultValue,
      [`set${cap}`]: setValue,
      [`reset${cap}`]: () => setValue(defaultValue),
    }
  }

  const defaultBgColor = SETTING_DEFAULTS.backgroundColor
  const setBgColor = (v: string) => {
    const normalized = normalizeHexColor(v)
    if (!normalized) return
    storage.setBackgroundColor(normalized)
    set({ backgroundColor: normalized })
  }

  return {
    // 主题与背景
    ...resettable('theme', storage.getTheme, storage.setTheme),
    ...resettable('backgroundMode', storage.getBackgroundMode, storage.setBackgroundMode),
    ...resettable('backgroundGradient', storage.getBackgroundGradient, storage.setBackgroundGradient),
    backgroundColor: storage.getBackgroundColor(),
    backgroundColorDefault: defaultBgColor,
    setBackgroundColor: setBgColor,
    resetBackgroundColor: () => setBgColor(defaultBgColor),
    ...resettable('backgroundBlur', storage.getBackgroundBlur, storage.setBackgroundBlur),
    ...resettable('backgroundOverlay', storage.getBackgroundOverlay, storage.setBackgroundOverlay),
    // 歌词
    ...resettable('lyricAutoMatch', storage.getLyricAutoMatch, storage.setLyricAutoMatch),
    ...resettable('ttmlEnabled', storage.getTtmlEnabled, storage.setTtmlEnabled),
    ...resettable('ttmlDbUrl', storage.getTtmlDbUrl, storage.setTtmlDbUrl),
    ...resettable('lyricAlignAnchor', storage.getLyricAlignAnchor, storage.setLyricAlignAnchor),
    ...resettable('lyricAlignPosition', storage.getLyricAlignPosition, storage.setLyricAlignPosition),
    ...resettable('lyricEnableSpring', storage.getLyricEnableSpring, storage.setLyricEnableSpring),
    ...resettable('lyricEnableBlur', storage.getLyricEnableBlur, storage.setLyricEnableBlur),
    ...resettable('lyricEnableScale', storage.getLyricEnableScale, storage.setLyricEnableScale),
    ...resettable('lyricFontWeight', storage.getLyricFontWeight, storage.setLyricFontWeight),
    ...resettable('lyricFontSize', storage.getLyricFontSize, storage.setLyricFontSize),
    ...resettable('lyricTranslationFontSize', storage.getLyricTranslationFontSize, storage.setLyricTranslationFontSize),
    ...resettable('lyricRomanFontSize', storage.getLyricRomanFontSize, storage.setLyricRomanFontSize),
    // 背景渲染参数
    ...resettable('bgFps', storage.getBgFps, storage.setBgFps),
    ...resettable('bgFlowSpeed', storage.getBgFlowSpeed, storage.setBgFlowSpeed),
    ...resettable('bgRenderScale', storage.getBgRenderScale, storage.setBgRenderScale),
    // 自定义背景图片
    bgImageSource: storage.getBackgroundImageSource(),
    bgImageUrl: storage.getBackgroundImageUrl(),
    bgImageData: '',
    bgImageLoaded: false,
    setBgImageUrl: async (rawUrl) => {
      const normalized = normalizeBackgroundImageUrl(rawUrl)
      if (!normalized) return false
      storage.setBackgroundImageUrl(normalized)
      storage.setBackgroundImageSource('url')
      set({ bgImageSource: 'url', bgImageUrl: normalized, bgImageData: '' })
      await deleteBackgroundImage()
      return true
    },
    uploadBgImage: async (file) => {
      const validationError = validateBackgroundImageFile(file)
      if (validationError) throw new Error(validationError)
      const dataUrl = await readFileAsDataUrl(file)
      const persisted = await saveBackgroundImage(dataUrl)
      storage.setBackgroundImageUrl('')
      storage.setBackgroundImageSource('upload')
      set({ bgImageSource: 'upload', bgImageData: dataUrl, bgImageUrl: '' })
      return { persisted }
    },
    loadBgImageUpload: async () => {
      if (get().bgImageLoaded) return
      set({ bgImageLoaded: true })
      if (get().bgImageSource !== 'upload') return
      const data = await loadBackgroundImage()
      if (get().bgImageSource !== 'upload') return
      if (data) {
        set({ bgImageData: data })
      } else {
        storage.setBackgroundImageSource('none')
        set({ bgImageSource: 'none' })
      }
    },
    clearBgImage: async () => {
      storage.setBackgroundImageUrl('')
      storage.setBackgroundImageSource('none')
      set({ bgImageSource: 'none', bgImageUrl: '', bgImageData: '' })
      await deleteBackgroundImage()
    },
    resetAppearance: async () => {
      const s = get()
      s.resetTheme()
      s.resetBackgroundMode()
      s.resetBackgroundGradient()
      s.resetBackgroundColor()
      s.resetBackgroundBlur()
      s.resetBackgroundOverlay()
      // 「恢复默认外观」同时还原专辑流体渲染参数
      s.resetBgFps()
      s.resetBgFlowSpeed()
      s.resetBgRenderScale()
      await s.clearBgImage()
    },
  } as SettingsStore
})
