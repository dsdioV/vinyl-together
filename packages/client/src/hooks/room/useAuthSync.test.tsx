// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { EVENTS } from '@music-together/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const handlers = new Map<string, Set<(...args: unknown[]) => void>>()
const mockSocket = {
  on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
    let set = handlers.get(event)
    if (!set) {
      set = new Set()
      handlers.set(event, set)
    }
    set.add(fn)
  }),
  off: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
    handlers.get(event)?.delete(fn)
  }),
}

function emitServerEvent(event: string, payload: unknown) {
  for (const fn of handlers.get(event) ?? []) {
    fn(payload)
  }
}

const toastMock = vi.hoisted(() => ({
  warning: vi.fn(),
  info: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  dismiss: vi.fn(),
}))

const storageMock = vi.hoisted(() => ({
  getAuthCookies: vi.fn(() => [{ platform: 'tencent' as const, cookie: 'qm_keyst=expired-token' }]),
  upsertAuthCookie: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/storage', () => ({ storage: storageMock }))
vi.mock('@/providers/socketContext', () => ({
  useSocketContext: () => ({ socket: mockSocket, isConnected: true, connectionState: 'connected' }),
}))

import { useAuthNoticeStore } from '@/stores/authNoticeStore'
import { useAuthSync } from './useAuthSync'

function Harness() {
  useAuthSync()
  return null
}

describe('useAuthSync', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    useAuthNoticeStore.getState().reset()
    storageMock.getAuthCookies.mockReturnValue([{ platform: 'tencent', cookie: 'qm_keyst=expired-token' }])
  })

  it('shows a gentle deduped toast with quick action to jump to Settings -> Accounts on expired cookie', () => {
    const { unmount } = render(<Harness />)

    emitServerEvent(EVENTS.AUTH_SET_COOKIE_RESULT, {
      success: false,
      message: '登录凭证已过期，请重新扫码登录',
      platform: 'tencent',
      reason: 'expired',
    })

    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual(['tencent'])
    expect(toastMock.warning).toHaveBeenCalledTimes(1)
    const [message, options] = toastMock.warning.mock.calls[0] as [
      string,
      { id: string; duration: number; action: { label: string; onClick: () => void } },
    ]
    expect(message).toContain('QQ 音乐')
    expect(options.id).toBe('auth-expired-tencent')
    expect(options.duration).toBeGreaterThan(0)
    expect(Number.isFinite(options.duration)).toBe(true)
    expect(options.action.label).toBe('去重新登录')

    // Clicking the action button requests Settings -> Accounts -> tencent
    options.action.onClick()
    expect(useAuthNoticeStore.getState().pendingSettingsTarget).toMatchObject({
      tab: 'accounts',
      platform: 'tencent',
    })

    // Reconnect auto-resend returning expired for the same cookie does not nag again
    emitServerEvent(EVENTS.AUTH_SET_COOKIE_RESULT, {
      success: false,
      message: '登录凭证已过期，请重新扫码登录',
      platform: 'tencent',
      reason: 'expired',
    })
    expect(toastMock.warning).toHaveBeenCalledTimes(1)

    unmount()
  })

  it('does not mark platform expired on transient validation error and clears notice after re-login', () => {
    const { unmount } = render(<Harness />)

    emitServerEvent(EVENTS.AUTH_SET_COOKIE_RESULT, {
      success: false,
      message: '暂时无法验证',
      platform: 'netease',
      reason: 'error',
    })
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual([])
    expect(toastMock.warning).not.toHaveBeenCalled()
    expect(toastMock.info).toHaveBeenCalledTimes(1)

    // Now expire tencent, then recover via successful login
    emitServerEvent(EVENTS.AUTH_SET_COOKIE_RESULT, {
      success: false,
      message: '登录凭证已过期',
      platform: 'tencent',
      reason: 'expired',
    })
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual(['tencent'])

    emitServerEvent(EVENTS.AUTH_SET_COOKIE_RESULT, {
      success: true,
      message: '已登录为 Alice',
      platform: 'tencent',
      cookie: 'qm_keyst=fresh-token',
      credentialVerified: true,
    })
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual([])
    expect(toastMock.dismiss).toHaveBeenCalledWith('auth-expired-tencent')

    unmount()
  })
})
