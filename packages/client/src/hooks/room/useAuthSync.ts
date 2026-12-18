import { useSocketContext } from '@/providers/socketContext'
import { useAuthNoticeStore } from '@/stores/authNoticeStore'
import { useRoomStore } from '@/stores/roomStore'
import { storage } from '@/lib/storage'
import { EVENTS } from '@music-together/shared'
import type { MusicSource, MyPlatformAuth } from '@music-together/shared'
import { useEffect, useRef } from 'react'
import { toast } from 'sonner'

const PLATFORM_NAMES: Record<MusicSource, string> = {
  netease: '网易云音乐',
  tencent: 'QQ 音乐',
  kugou: '酷狗音乐',
  bilibili: '哔哩哔哩',
  bandcamp: 'Bandcamp',
  youtube: 'YouTube',
}

/** 过期轻提示自动淡出时间（不长驻遮挡顶部，由设置入口小红点持续承接） */
const AUTH_EXPIRED_TOAST_DURATION_MS = 10_000

/**
 * Hook：认证结果处理（always-mounted 级别）
 *
 * 统一处理 AUTH_SET_COOKIE_RESULT 与 AUTH_MY_STATUS 事件：
 * 1. localStorage 持久化（成功时保存 cookie）
 * 2. Toast 轻提示（区分用户操作 vs 自动恢复；同一失效 cookie 按会话去重，不反复打扰）
 * 3. 同步过期平台状态到 authNoticeStore（驱动顶栏设置角标与快捷跳转）
 *
 * 设计决策：
 * - Cookie 只通过 useAuth.logout() 删除，本 hook 永不删除
 * - 自动恢复（auto-resend）成功时静默（避免进房间时 N 条 toast）
 * - 凭证过期时弹一次带「去重新登录」快捷入口的轻提示，淡出后由设置按钮角标温柔提醒
 */
export function useAuthSync() {
  const { socket } = useSocketContext()

  // 跟踪待处理的自动恢复请求数，用于静默成功 toast
  const pendingAutoResendRef = useRef(0)

  useEffect(() => {
    const onAuthCookieResult = (data: {
      success: boolean
      message: string
      platform?: MusicSource
      cookie?: string
      reason?: 'expired' | 'error' | 'no_token'
      credentialVerified?: boolean
    }) => {
      if (data.success) {
        // 持久化 cookie
        if (data.platform && data.cookie) {
          storage.upsertAuthCookie(data.platform, data.cookie)
        }

        // 凭证未被上游确认时明确提示，别让「待确认」看起来像「完全正常」
        if (data.credentialVerified === false && data.platform) {
          const name = PLATFORM_NAMES[data.platform] ?? data.platform
          toast.warning(`${name} 凭证未能确认，若播放异常请重新扫码登录`, {
            id: `auth-unverified-${data.platform}`,
          })
          if (pendingAutoResendRef.current > 0) pendingAutoResendRef.current--
          return
        }

        // 登录成功：清掉该平台遗留的「已过期 / 未能确认」提示与角标
        if (data.platform) {
          useAuthNoticeStore.getState().clearExpired(data.platform)
          toast.dismiss(`auth-expired-${data.platform}`)
          toast.dismiss(`auth-unverified-${data.platform}`)
        }

        // 自动恢复成功时静默，手动操作时弹 toast
        if (pendingAutoResendRef.current > 0) {
          pendingAutoResendRef.current--
        } else {
          toast.success(data.message)
        }
      } else if (data.platform) {
        const platform = data.platform
        const name = PLATFORM_NAMES[platform] ?? platform

        // 自动恢复失败时消费计数
        if (pendingAutoResendRef.current > 0) {
          pendingAutoResendRef.current--
        }

        if (data.reason === 'expired') {
          // 同一失效 cookie 仅提示一次（避免断线重连后反复弹窗），
          // 轻提示自动淡出后，由设置按钮的柔和圆点持续提示。
          const storedCookie =
            storage.getAuthCookies().find((entry) => entry.platform === platform)?.cookie ?? '__expired__'
          const shouldNotify = useAuthNoticeStore.getState().markExpired(platform, storedCookie)
          if (shouldNotify) {
            toast.warning(`${name} 登录已过期，重新扫码即可恢复 VIP 播放`, {
              id: `auth-expired-${platform}`,
              duration: AUTH_EXPIRED_TOAST_DURATION_MS,
              action: {
                label: '去重新登录',
                onClick: () => {
                  useAuthNoticeStore.getState().requestOpenAccountSettings(platform)
                },
              },
            })
          }
        } else if (data.reason === 'error') {
          toast.info(`${name} 登录状态暂时无法验证，将在下次进入房间时重试`, {
            id: `auth-error-${platform}`,
          })
        } else {
          // 手动操作失败
          toast.error(data.message)
        }
        // Cookie 永不删除 — 只有 useAuth.logout() 有权删除。
        // 过期时保留 Cookie 是刻意的：用户可能只是 musickey 到期，
        // 重新扫码前不必强制其从零操作；也避免误判导致凭证丢失。
      }
    }

    const onMyStatus = (statuses: MyPlatformAuth[]) => {
      useAuthNoticeStore.getState().syncFromMyStatus(statuses)
    }

    // 当收到 ROOM_STATE 时，useRoomState 会自动恢复 cookie
    // 此处记录即将到来的恢复结果数量，以便静默成功 toast
    const onRoomState = () => {
      const stored = storage.getAuthCookies()
      pendingAutoResendRef.current = stored.length
    }

    socket.on(EVENTS.AUTH_SET_COOKIE_RESULT, onAuthCookieResult)
    socket.on(EVENTS.AUTH_MY_STATUS, onMyStatus)
    socket.on(EVENTS.ROOM_STATE, onRoomState)

    // 如果组件挂载时已在房间中（如路由切换），也要初始化计数
    if (useRoomStore.getState().room) {
      const stored = storage.getAuthCookies()
      pendingAutoResendRef.current = stored.length
    }

    return () => {
      socket.off(EVENTS.AUTH_SET_COOKIE_RESULT, onAuthCookieResult)
      socket.off(EVENTS.AUTH_MY_STATUS, onMyStatus)
      socket.off(EVENTS.ROOM_STATE, onRoomState)
    }
  }, [socket])
}
