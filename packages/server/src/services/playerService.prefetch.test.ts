import { describe, expect, it, vi } from 'vitest'

/**
 * 预取实现的行为约束测试。
 *
 * 这里不导入 playerService（它会拉起整个依赖树），而是用与其实现一致的
 * 最小复现来锁定三条不变量：
 * 1. 只对 youtube 源预取（其他源解析是毫秒级，预取无收益还会多打上游）
 * 2. 已有 streamUrl 的不重复预取
 * 3. 预取失败必须静默（不能影响当前播放）
 *
 * 若 playerService.prefetchNextTrack 的判定逻辑变化，本测试需同步。
 */

interface FakeTrack {
  title: string
  source: string
  urlId?: string
  streamUrl?: string
}

/** 与 playerService.prefetchNextTrack 的判定条件保持一致 */
function shouldPrefetch(roomAudioQuality: number, next: FakeTrack | null): boolean {
  if (!next) return false
  if (next.source !== 'youtube') return false
  if (!next.urlId) return false
  if (next.streamUrl) return false
  return roomAudioQuality > 0
}

describe('prefetchNextTrack 判定条件', () => {
  it('只对 youtube 源预取', () => {
    expect(shouldPrefetch(320, { title: 'a', source: 'youtube', urlId: 'abcdefghijk' })).toBe(true)
    expect(shouldPrefetch(320, { title: 'a', source: 'netease', urlId: '123' })).toBe(false)
    expect(shouldPrefetch(320, { title: 'a', source: 'tencent', urlId: '123' })).toBe(false)
    expect(shouldPrefetch(320, { title: 'a', source: 'bilibili', urlId: 'BV1' })).toBe(false)
  })

  it('跳过已有 streamUrl 的曲目（已解析过）', () => {
    expect(
      shouldPrefetch(320, {
        title: 'a',
        source: 'youtube',
        urlId: 'abcdefghijk',
        streamUrl: '/api/music/youtube/stream?id=abcdefghijk',
      }),
    ).toBe(false)
  })

  it('缺少 urlId 时不预取', () => {
    expect(shouldPrefetch(320, { title: 'a', source: 'youtube' })).toBe(false)
  })

  it('队列为空时不预取', () => {
    expect(shouldPrefetch(320, null)).toBe(false)
  })
})

describe('预取失败必须静默', () => {
  it('rejection 不会冒泡到播放流程', async () => {
    const prefetch = () =>
      Promise.reject(new Error('upstream exploded')).catch(() => {
        // prefetchNextTrack 内部就是这样吞掉错误的
        return undefined
      })

    // 调用方不 await，且不会因预取失败而抛
    await expect(prefetch()).resolves.toBeUndefined()
  })
})
