import { afterEach, describe, expect, it } from 'vitest'
import { advanceRoundRobinOrder, type PlayMode, type Track } from '@music-together/shared'
import { roomRepo } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'
import * as queueService from './queueService.js'
import { pickUpcomingTrack } from './playerService.js'

/**
 * 预取目标选择的回归测试。
 *
 * 生产事故（已复现）：房间默认开启 like 模式（songLikes + autoRemovePlayed），
 * 此时真实「下一首」由优先排序选出，**与队列顺序无关**。早期预取实现自行按
 * 顺序猜下一首，预取到了当前曲目自己（Playing: 童年 → Prefetched: 童年），
 * 切歌依然要现解析。
 *
 * 这里的预取结果来自真实 playerService.pickUpcomingTrack，真实下一首来自真实
 * queueService（共享纯函数 orderQueueForPlayback），不再复制任何排序实现。
 */

const createdRoomIds: string[] = []
let roomSequence = 0

function makeTrack(id: string, requestedBy?: string): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: ['Test Artist'],
    album: 'Test Album',
    duration: 180,
    cover: '',
    source: 'youtube',
    sourceId: `source-${id}`,
    urlId: `vid-${id}`,
    ...(requestedBy !== undefined ? { requestedBy } : {}),
  }
}

function makeRoom(overrides: Partial<RoomData> = {}): RoomData {
  roomSequence += 1
  const roomId = `prefetch-room-${roomSequence}`
  createdRoomIds.push(roomId)
  return {
    id: roomId,
    name: 'Prefetch Test Room',
    password: null,
    creatorId: 'owner',
    hostId: 'owner',
    adminUserIds: new Set(),
    audioQuality: 320,
    users: [{ id: 'owner', nickname: 'owner', role: 'owner' }],
    queue: [],
    defaultQueue: [],
    currentTrack: null,
    playState: { isPlaying: false, currentTime: 0, serverTimestamp: Date.now() },
    playMode: 'sequential',
    autoRemovePlayed: true,
    songLikes: false,
    roundRobin: false,
    persistent: false,
    persistentTtlHours: 0,
    trackLikes: new Map(),
    trackLikeTimestamps: new Map(),
    voteThreshold: 0.67,
    maxQueueSize: 200,
    playedHistory: [],
    ...overrides,
  }
}

function likes(entries: Record<string, string[]>): Map<string, Set<string>> {
  return new Map(Object.entries(entries).map(([trackId, users]) => [trackId, new Set(users)]))
}

function likeTimes(entries: Record<string, number>): Map<string, number> {
  return new Map(Object.entries(entries))
}

/** 与 prefetchNextTrack 一致的「模拟队列」构造（已移除自动移出的当前曲目）。 */
function buildSimulatedQueue(room: RoomData): Track[] {
  const current = room.currentTrack
  if (!current) return room.queue
  const willAutoRemove = room.autoRemovePlayed && room.queue.some((t) => t.id === current.id)
  return willAutoRemove ? room.queue.filter((t) => t.id !== current.id) : room.queue
}

/**
 * 按真实 _executePlayNext 的顺序推进房间：先把刚播完歌曲的点歌人 trim 后写入
 * lastPlayedRequester（缺失保留原值），再自动移出当前曲目，最后按同一 playMode
 * 调用真实选曲函数。
 */
function simulateRealNext(room: RoomData, playMode: PlayMode = room.playMode): Track | null {
  roomRepo.set(room.id, room)
  const current = room.currentTrack
  const willAutoRemove = room.autoRemovePlayed && !!current && room.queue.some((t) => t.id === current!.id)
  if (willAutoRemove) room.queue = room.queue.filter((t) => t.id !== current!.id)

  const finishedRequester = current?.requestedBy?.trim()
  room.roundRobinOrder = advanceRoundRobinOrder(
    room.roundRobinOrder,
    room.queue,
    finishedRequester,
    room.lastPlayedRequester,
  )
  if (finishedRequester) room.lastPlayedRequester = finishedRequester

  const priorityMode = room.autoRemovePlayed && (room.roundRobin || room.songLikes)
  if (priorityMode) {
    const byPriority = queueService.getNextTrackByPriority(room.id, playMode)
    // getNextTrack 在 priority 模式下也必须委托给同一选择结果
    const viaGetNextTrack = queueService.getNextTrack(room.id, playMode)
    expect(viaGetNextTrack?.id ?? null).toBe(byPriority?.id ?? null)
    return byPriority
  }
  return queueService.getNextTrack(room.id, playMode)
}

/** 预取结果必须与真实下一首严格同 id。 */
function expectPrefetchMatchesRealNext(room: RoomData, playMode: PlayMode = room.playMode): Track | null {
  const predicted = pickUpcomingTrack(room, buildSimulatedQueue(room))
  const real = simulateRealNext(room, playMode)
  expect(predicted?.id ?? null).toBe(real?.id ?? null)
  return predicted
}

afterEach(() => {
  for (const roomId of createdRoomIds.splice(0)) roomRepo.delete(roomId)
})

describe('预取目标 == 真实下一首（共用真实选曲实现）', () => {
  it('like 模式下不会把当前曲目当成下一首', () => {
    const a = makeTrack('a', '点歌人甲')
    const b = makeTrack('b', '点歌人乙')
    const room = makeRoom({ queue: [a, b], currentTrack: a, songLikes: true, playMode: 'loop-all' })

    const next = expectPrefetchMatchesRealNext(room)

    expect(next?.id).not.toBe('a')
    expect(next?.id).toBe('b')
  })

  it('like 模式下优先选点赞最高的（可能与队列顺序不同）', () => {
    const a = makeTrack('a')
    const b = makeTrack('b')
    const c = makeTrack('c')
    const room = makeRoom({
      queue: [a, b, c],
      currentTrack: a,
      songLikes: true,
      trackLikes: likes({ c: ['u1', 'u2'] }),
    })

    const next = expectPrefetchMatchesRealNext(room)

    // 队列顺序是 b，但 c 点赞更多，真实播放会选 c —— 预取必须一致
    expect(next?.id).toBe('c')
  })

  it('队列只剩当前曲目时预取与真实下一首都为空', () => {
    const a = makeTrack('a')
    const room = makeRoom({ queue: [a], currentTrack: a, songLikes: true })

    expect(buildSimulatedQueue(room)).toHaveLength(0)
    expect(expectPrefetchMatchesRealNext(room)).toBeNull()
  })
})

describe('轮流点歌下预取与真实切歌同源', () => {
  it('A 刚播完时下一轮优先 B', () => {
    const a1 = makeTrack('a1', 'A')
    const a2 = makeTrack('a2', 'A')
    const a3 = makeTrack('a3', 'A')
    const b1 = makeTrack('b1', 'B')
    const c1 = makeTrack('c1', 'C')
    const room = makeRoom({
      queue: [a1, a2, a3, b1, c1],
      currentTrack: a1,
      roundRobin: true,
      playMode: 'shuffle', // 轮流点歌确定性，不受 shuffle 随机影响
    })

    const next = expectPrefetchMatchesRealNext(room)

    // 若忽略 lastPlayedRequester，A 的下一首 a2 会因轮转靠前被选中。
    expect(next?.id).toBe('b1')
  })

  it('A 连点 5 首 + B 点 1 首，每轮每人各一首', () => {
    const aTracks = ['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => makeTrack(id, 'A'))
    const b1 = makeTrack('b1', 'B')
    const room = makeRoom({
      queue: [aTracks[0]!, ...aTracks.slice(1), b1],
      currentTrack: aTracks[0]!,
      roundRobin: true,
    })

    // 移除已播的 a1 后：A 仍有 a2..a5，B 只有 b1；A 刚播完 → B 先。
    const next = expectPrefetchMatchesRealNext(room)
    expect(next?.id).toBe('b1')
  })

  it('同时开启点赞优先时按点赞数优先，同赞数内按轮次与轮转顺序排序', () => {
    const a1 = makeTrack('a1', 'A')
    const a2 = makeTrack('a2', 'A')
    const b1 = makeTrack('b1', 'B')
    const b2 = makeTrack('b2', 'B')
    const c1 = makeTrack('c1', 'C')
    const room = makeRoom({
      queue: [a1, a2, b1, b2, c1],
      currentTrack: a1,
      roundRobin: true,
      songLikes: true,
      playMode: 'shuffle',
      trackLikes: likes({
        a2: ['u1'],
        b1: ['u1', 'u2'],
        b2: ['u1', 'u2', 'u3', 'u4', 'u5'],
        c1: ['u1', 'u2'],
      }),
      trackLikeTimestamps: likeTimes({ a2: 100, b1: 300, b2: 50, c1: 100 }),
    })

    const next = expectPrefetchMatchesRealNext(room)

    // 点赞数绝对优先：b2（5 赞）排在 2 赞的 b1 / c1 之前
    expect(next?.id).toBe('b2')

    // 同为 2 赞时在同赞桶内按轮转顺序（A 刚播完 → B 在 C 之前），且同人多首时每人每轮各一首
    const tiedRoom = makeRoom({
      queue: [a1, a2, b1, c1],
      currentTrack: a1,
      roundRobin: true,
      songLikes: true,
      trackLikes: likes({ a2: ['u1', 'u2'], b1: ['u1', 'u2'], c1: ['u1', 'u2'] }),
      trackLikeTimestamps: likeTimes({ a2: 50, b1: 300, c1: 100 }),
    })
    expect(expectPrefetchMatchesRealNext(tiedRoom)?.id).toBe('b1')
  })

  it('同时开启点赞优先且点赞数/时间都相同时按轮转顺序，A 刚播完 B 优先', () => {
    const a1 = makeTrack('a1', 'A')
    const a2 = makeTrack('a2', 'A')
    const b1 = makeTrack('b1', 'B')
    const c1 = makeTrack('c1', 'C')
    const room = makeRoom({
      queue: [a1, a2, b1, c1],
      currentTrack: a1,
      roundRobin: true,
      songLikes: true,
      trackLikes: likes({ a2: ['u1'], b1: ['u1'], c1: ['u1'] }),
      trackLikeTimestamps: likeTimes({ a2: 100, b1: 100, c1: 100 }),
    })

    expect(expectPrefetchMatchesRealNext(room)?.id).toBe('b1')
  })

  it('缺失点歌人的曲目垫底，不抢占轮次也不影响真实顺序', () => {
    const loose = makeTrack('loose')
    const a1 = makeTrack('a1', 'A')
    const b1 = makeTrack('b1', 'B')
    const a2 = makeTrack('a2', 'A')
    const room = makeRoom({
      queue: [loose, a1, b1, a2],
      currentTrack: a1,
      roundRobin: true,
    })

    const next = expectPrefetchMatchesRealNext(room)

    // 移除 a1 后真实曲目只剩 b1（B）与 a2（A）；A 刚播完 → B 优先，loose 垫底。
    expect(next?.id).toBe('b1')
  })

  it('当前曲目没有点歌人时保留原 lastPlayedRequester 参与轮转', () => {
    const loose = makeTrack('loose')
    const a1 = makeTrack('a1', 'A')
    const a2 = makeTrack('a2', 'A')
    const b1 = makeTrack('b1', 'B')
    const room = makeRoom({
      queue: [a1, loose, a2, b1],
      currentTrack: loose,
      roundRobin: true,
      lastPlayedRequester: 'A',
    })

    const next = expectPrefetchMatchesRealNext(room)

    // 当前曲目 requestedBy 缺失 → 保留原值 A；A 排轮转末尾 → B 先于 A。
    expect(next?.id).toBe('b1')
    expect(room.lastPlayedRequester).toBe('A')
  })
})

describe('autoRemovePlayed 关闭时轮流点歌不生效（预取仍与真实一致）', () => {
  it('roundRobin 被忽略，按物理下一首选择', () => {
    const a = makeTrack('a', 'A')
    const b = makeTrack('b', 'B')
    const c = makeTrack('c', 'A')
    const room = makeRoom({
      queue: [a, b, c],
      currentTrack: a,
      roundRobin: true,
      songLikes: true,
      autoRemovePlayed: false,
      playMode: 'sequential',
    })

    const next = expectPrefetchMatchesRealNext(room)

    // 当前曲目仍在队列中；非 priority 模式取物理下一条 b。
    expect(next?.id).toBe('b')
    expect(room.queue.map((t) => t.id)).toEqual(['a', 'b', 'c'])
  })
})
