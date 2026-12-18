import type { MusicSource, MyPlatformAuth } from '@music-together/shared'
import { create } from 'zustand'

export interface PendingSettingsTarget {
  tab: 'accounts'
  platform?: MusicSource
  nonce: number
}

interface AuthNoticeStore {
  /** 当前房间内已确认过期的个人平台凭证 */
  expiredPlatforms: MusicSource[]
  /** 本次会话中已弹过过期提醒的 cookie 指纹（按平台去重，避免重连反复弹窗） */
  notifiedExpiredCookies: Partial<Record<MusicSource, string>>
  /** 点击轻提示按钮后，通知 RoomPage 打开设置 → 账号并定位到指定平台 */
  pendingSettingsTarget: PendingSettingsTarget | null

  /**
   * 标记某平台凭证已过期。
   * 返回 true 表示这是该 cookie 首次检测到过期，应弹出一次轻提示；
   * 返回 false 表示已提示过（例如断线重连后再次自动恢复校验），本次保持静默。
   */
  markExpired: (platform: MusicSource, cookieFingerprint: string) => boolean
  /** 登录恢复或主动登出时清除该平台的过期提示与去重记录 */
  clearExpired: (platform: MusicSource) => void
  /** 与服务端下发的 AUTH_MY_STATUS 对账过期列表 */
  syncFromMyStatus: (statuses: MyPlatformAuth[]) => void
  /** 请求跳转到设置页的账号标签（可选定位到特定平台） */
  requestOpenAccountSettings: (platform?: MusicSource) => void
  consumeSettingsTarget: () => void
  reset: () => void
}

let settingsTargetSeq = 0

export const useAuthNoticeStore = create<AuthNoticeStore>((set, get) => ({
  expiredPlatforms: [],
  notifiedExpiredCookies: {},
  pendingSettingsTarget: null,

  markExpired: (platform, cookieFingerprint) => {
    const state = get()
    const alreadyNotified = state.notifiedExpiredCookies[platform] === cookieFingerprint
    const hasPlatform = state.expiredPlatforms.includes(platform)
    if (!hasPlatform || !alreadyNotified) {
      set({
        expiredPlatforms: hasPlatform ? state.expiredPlatforms : [...state.expiredPlatforms, platform],
        notifiedExpiredCookies: {
          ...state.notifiedExpiredCookies,
          [platform]: cookieFingerprint,
        },
      })
    }
    return !alreadyNotified
  },

  clearExpired: (platform) => {
    const state = get()
    const hasPlatform = state.expiredPlatforms.includes(platform)
    const hasNotified = platform in state.notifiedExpiredCookies
    if (!hasPlatform && !hasNotified) return
    const nextNotified = { ...state.notifiedExpiredCookies }
    delete nextNotified[platform]
    set({
      expiredPlatforms: state.expiredPlatforms.filter((p) => p !== platform),
      notifiedExpiredCookies: nextNotified,
    })
  },

  syncFromMyStatus: (statuses) => {
    const state = get()
    const expiredSet = new Set(state.expiredPlatforms)
    const nextNotified = { ...state.notifiedExpiredCookies }
    let changed = false

    for (const item of statuses) {
      if (item.loggedIn) {
        if (expiredSet.delete(item.platform)) changed = true
        if (item.platform in nextNotified) {
          delete nextNotified[item.platform]
          changed = true
        }
      } else if (item.expired) {
        if (!expiredSet.has(item.platform)) {
          expiredSet.add(item.platform)
          changed = true
        }
      } else if (expiredSet.delete(item.platform)) {
        changed = true
      }
    }

    if (changed) {
      set({
        expiredPlatforms: [...expiredSet],
        notifiedExpiredCookies: nextNotified,
      })
    }
  },

  requestOpenAccountSettings: (platform) => {
    settingsTargetSeq += 1
    set({
      pendingSettingsTarget: {
        tab: 'accounts',
        platform,
        nonce: settingsTargetSeq,
      },
    })
  },

  consumeSettingsTarget: () => {
    if (get().pendingSettingsTarget !== null) {
      set({ pendingSettingsTarget: null })
    }
  },

  reset: () => {
    set({
      expiredPlatforms: [],
      notifiedExpiredCookies: {},
      pendingSettingsTarget: null,
    })
  },
}))
