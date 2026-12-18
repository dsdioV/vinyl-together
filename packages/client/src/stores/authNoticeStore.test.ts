import { beforeEach, describe, expect, it } from 'vitest'
import { useAuthNoticeStore } from './authNoticeStore'

describe('authNoticeStore', () => {
  beforeEach(() => {
    useAuthNoticeStore.getState().reset()
  })

  it('deduplicates expired notices for the same cookie fingerprint while tracking expired platforms', () => {
    const store = useAuthNoticeStore.getState()

    expect(store.markExpired('netease', 'MUSIC_U=old')).toBe(true)
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual(['netease'])

    // Same expired cookie on reconnect stays silent
    expect(store.markExpired('netease', 'MUSIC_U=old')).toBe(false)
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual(['netease'])

    // Another platform expiring still notifies once
    expect(store.markExpired('tencent', 'qm_keyst=old')).toBe(true)
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual(['netease', 'tencent'])
  })

  it('clears expired flag and dedup fingerprint when a platform logs back in or logs out', () => {
    const store = useAuthNoticeStore.getState()
    expect(store.markExpired('tencent', 'qm_keyst=v1')).toBe(true)

    store.clearExpired('tencent')
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual([])

    // A future expiry can notify again after clearing
    expect(store.markExpired('tencent', 'qm_keyst=v1')).toBe(true)
  })

  it('reconciles expiredPlatforms from AUTH_MY_STATUS snapshots', () => {
    const store = useAuthNoticeStore.getState()
    store.syncFromMyStatus([
      { platform: 'netease', loggedIn: false, expired: true },
      { platform: 'tencent', loggedIn: true, nickname: 'tester', vipType: 1 },
      { platform: 'kugou', loggedIn: false },
    ])
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual(['netease'])

    store.syncFromMyStatus([
      { platform: 'netease', loggedIn: true, nickname: 'relogged', vipType: 11 },
      { platform: 'tencent', loggedIn: false, expired: true },
    ])
    expect(useAuthNoticeStore.getState().expiredPlatforms).toEqual(['tencent'])
  })

  it('dispatches and consumes pending account settings navigation targets', () => {
    const store = useAuthNoticeStore.getState()
    store.requestOpenAccountSettings('tencent')
    const target = useAuthNoticeStore.getState().pendingSettingsTarget
    expect(target).toMatchObject({ tab: 'accounts', platform: 'tencent' })

    store.consumeSettingsTarget()
    expect(useAuthNoticeStore.getState().pendingSettingsTarget).toBeNull()
  })
})
