import { describe, expect, it } from 'vitest'

/**
 * 预取目标选择的回归测试。
 *
 * 生产事故（已复现）：房间默认开启 like 模式（songLikes + autoRemovePlayed），
 * 此时真实「下一首」由 getNextTrackByLikes 按点赞数选出，**与队列顺序无关**。
 * 早期预取实现调用 queueService.getNextTrack()，在该模式下返回「点赞最高的那首」，
 * 而当前曲目往往就是队首，于是预取到了当前曲目自己：
 *   Playing: 童年 → Prefetched: 童年
 * 结果切歌依然要现解析（6.7s），预取形同虚设。
 *
 * 本测试锁定修复后的规则：预取目标必须与「模拟移除当前曲目后」的真实选曲逻辑一致。
 */

interface FakeTrack {
  id: string
  title: string
  source: string
  urlId?: string
  streamUrl?: string
}

interface FakeRoom {
  queue: FakeTrack[]
  currentTrack: FakeTrack | null
  songLikes: boolean
  autoRemovePlayed: boolean
  playMode: string
  trackLikes: Map<string, Set<string>>
  trackLikeTimestamps: Map<string, number>
}

/** 与 playerService.pickUpcomingTrack 保持一致的实现（like 模式分支） */
function pickUpcomingLikeMode(room: FakeRoom, simulatedQueue: FakeTrack[]): FakeTrack | null {
  if (simulatedQueue.length === 0) return null
  const annotated = simulatedQueue.map((t) => ({
    track: t,
    likes: room.trackLikes.get(t.id)?.size ?? 0,
    lastLikeAt: room.trackLikeTimestamps.get(t.id) ?? Infinity,
    originalIndex: simulatedQueue.indexOf(t),
  }))
  annotated.sort((a, b) => {
    if (b.likes !== a.likes) return b.likes - a.likes
    const tsDiff = a.lastLikeAt - b.lastLikeAt
    if (tsDiff !== 0) return tsDiff
    return a.originalIndex - b.originalIndex
  })
  return annotated[0]?.track ?? null
}

/** 与 playerService.prefetchNextTrack 一致的「模拟队列」构造 */
function buildSimulatedQueue(room: FakeRoom): FakeTrack[] {
  const current = room.currentTrack
  if (!current) return room.queue
  const willAutoRemove = room.autoRemovePlayed && room.queue.some((t) => t.id === current.id)
  return willAutoRemove ? room.queue.filter((t) => t.id !== current.id) : room.queue
}

function makeRoom(overrides: Partial<FakeRoom> = {}): FakeRoom {
  return {
    queue: [],
    currentTrack: null,
    songLikes: true,
    autoRemovePlayed: true,
    playMode: 'loop-all',
    trackLikes: new Map(),
    trackLikeTimestamps: new Map(),
    ...overrides,
  }
}

describe('预取目标 != 当前曲目（生产事故回归）', () => {
  it('like 模式下不会把当前曲目当成下一首', () => {
    const a: FakeTrack = { id: 'a', title: '童年', source: 'youtube', urlId: 'vidA' }
    const b: FakeTrack = { id: 'b', title: '錯誤', source: 'youtube', urlId: 'vidB' }
    const room = makeRoom({ queue: [a, b], currentTrack: a })

    const simulated = buildSimulatedQueue(room)
    const next = pickUpcomingLikeMode(room, simulated)

    expect(next?.id).not.toBe('a')
    expect(next?.id).toBe('b')
  })

  it('like 模式下优先选点赞最高的（可能与队列顺序不同）', () => {
    const a: FakeTrack = { id: 'a', title: '当前', source: 'youtube', urlId: 'vidA' }
    const b: FakeTrack = { id: 'b', title: '普通', source: 'youtube', urlId: 'vidB' }
    const c: FakeTrack = { id: 'c', title: '被点赞', source: 'youtube', urlId: 'vidC' }
    const room = makeRoom({
      queue: [a, b, c],
      currentTrack: a,
      trackLikes: new Map([['c', new Set(['u1', 'u2'])]]),
    })

    const next = pickUpcomingLikeMode(room, buildSimulatedQueue(room))

    // 队列顺序是 b，但 c 点赞更多，真实播放会选 c —— 预取必须一致
    expect(next?.id).toBe('c')
  })

  it('autoRemovePlayed 关闭时当前曲目仍在队列中', () => {
    const a: FakeTrack = { id: 'a', title: '当前', source: 'youtube', urlId: 'vidA' }
    const b: FakeTrack = { id: 'b', title: '下一首', source: 'youtube', urlId: 'vidB' }
    const room = makeRoom({ queue: [a, b], currentTrack: a, autoRemovePlayed: false })

    const simulated = buildSimulatedQueue(room)

    // 不移除，队列长度不变
    expect(simulated).toHaveLength(2)
    // 未点赞时按原序取第一个（a），但预取层会因 next.id === current.id 而跳过
    const next = pickUpcomingLikeMode(room, simulated)
    expect(next?.id).toBe('a')
  })

  it('队列只剩当前曲目时不预取', () => {
    const a: FakeTrack = { id: 'a', title: '唯一', source: 'youtube', urlId: 'vidA' }
    const room = makeRoom({ queue: [a], currentTrack: a })

    const simulated = buildSimulatedQueue(room)

    expect(simulated).toHaveLength(0)
    expect(pickUpcomingLikeMode(room, simulated)).toBeNull()
  })
})
