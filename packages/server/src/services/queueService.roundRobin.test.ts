import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Track } from '@music-together/shared'
import { roomRepo } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'
import * as queueService from './queueService.js'

const createdRoomIds: string[] = []
let sequence = 0

function makeTrack(id: string, requestedBy?: string): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: ['Artist'],
    album: 'Album',
    duration: 180,
    cover: '',
    source: 'netease',
    sourceId: `source-${id}`,
    urlId: `url-${id}`,
    ...(requestedBy !== undefined ? { requestedBy } : {}),
  }
}

function mountRoom(overrides: Partial<RoomData> = {}): RoomData {
  sequence += 1
  const roomId = `queue-order-room-${sequence}`
  createdRoomIds.push(roomId)
  const room: RoomData = {
    id: roomId,
    name: roomId,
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
  roomRepo.set(roomId, room)
  return room
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const roomId of createdRoomIds.splice(0)) roomRepo.delete(roomId)
})

describe('queueService.orderQueueTracksForRoom', () => {
  it('round-robins real requesters when roundRobin + autoRemovePlayed are on', () => {
    const room = mountRoom({
      roundRobin: true,
      queue: [makeTrack('a1', 'A'), makeTrack('a2', 'A'), makeTrack('b1', 'B'), makeTrack('b2', 'B')],
    })

    expect(queueService.orderQueueTracksForRoom(room, room.queue).map((t) => t.id)).toEqual(['a1', 'b1', 'a2', 'b2'])
  })

  it('uses the earliest like timestamp and rotation as tie-breakers with songLikes on', () => {
    const room = mountRoom({
      roundRobin: true,
      songLikes: true,
      lastPlayedRequester: 'A',
      queue: [
        makeTrack('a1', 'A'),
        makeTrack('a2', 'A'),
        makeTrack('b1', 'B'),
        makeTrack('c1', 'C'),
        makeTrack('loose'),
      ],
      trackLikes: new Map([
        ['a1', new Set(['u1'])],
        ['a2', new Set(['u1', 'u2'])],
        ['b1', new Set(['u1'])],
        ['c1', new Set(['u1'])],
        ['loose', new Set(['u1', 'u2', 'u3'])],
      ]),
      trackLikeTimestamps: new Map([
        ['a1', 100],
        ['b1', 100],
        ['c1', 50],
      ]),
    })

    // a1/b1/c1 同为 1 赞且 round 0；c1 最早（50），a1 与 b1 同为 100 时
    // 轮转顺序 B → C → A 让 b1 先于 a1。a2 属 round 1，loose 无点歌人垫底。
    expect(queueService.orderQueueTracksForRoom(room, room.queue).map((t) => t.id)).toEqual([
      'c1',
      'b1',
      'a1',
      'a2',
      'loose',
    ])
  })

  it('does not enable roundRobin or songLikes while autoRemovePlayed is off', () => {
    const queue = [makeTrack('a1', 'A'), makeTrack('a2', 'A'), makeTrack('b1', 'B')]
    const room = mountRoom({
      roundRobin: true,
      songLikes: true,
      autoRemovePlayed: false,
      currentTrack: queue[0]!,
      queue,
      trackLikes: new Map([
        ['b1', new Set(['u1', 'u2', 'u3'])],
        ['a2', new Set(['u1'])],
      ]),
      trackLikeTimestamps: new Map([['a2', 1]]),
    })

    // Both flags are gated by autoRemovePlayed → original order copy.
    const ordered = queueService.orderQueueTracksForRoom(room, room.queue)
    expect(ordered.map((t) => t.id)).toEqual(['a1', 'a2', 'b1'])
    expect(ordered).not.toBe(room.queue)

    // Normal play-mode selection is used instead of priority selection.
    expect(queueService.getNextTrack(room.id)).toBe(queue[1])
    expect(queueService.getNextTrack(room.id, 'loop-all')).toBe(queue[1])
  })
})

describe('queueService priority selection', () => {
  function mountRoundRobinShuffleRoom(): RoomData {
    const queue = [makeTrack('a1', 'A'), makeTrack('a2', 'A'), makeTrack('b1', 'B'), makeTrack('b2', 'B')]
    return mountRoom({
      roundRobin: true,
      playMode: 'shuffle',
      currentTrack: queue[0]!,
      queue,
      trackLikes: new Map([
        ['a2', new Set(['u1', 'u2', 'u3', 'u4'])],
        ['b2', new Set(['u1', 'u2', 'u3', 'u4', 'u5'])],
      ]),
    })
  }

  it('is deterministic under shuffle when roundRobin is on', () => {
    const room = mountRoundRobinShuffleRoom()
    vi.spyOn(Math, 'random').mockReturnValue(0.999)

    expect(queueService.getNextTrackByPriority(room.id)?.id).toBe('a1')
    expect(queueService.getNextTrack(room.id, 'shuffle')?.id).toBe('a1')
  })

  it('excludes a just-failed candidate when selecting a fallback', () => {
    const room = mountRoundRobinShuffleRoom()

    // Full order: a1, b1, a2, b2 (round 0 then round 1; rotation A → B).
    // The failed track is filtered out before ordering, so rounds/rotation are
    // derived from the remaining candidates only.
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle', 'a1')?.id).toBe('a2')
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle', 'b1')?.id).toBe('a1')
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle', 'a2')?.id).toBe('a1')
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle', 'b2')?.id).toBe('a1')
    // Never loops back to the just-failed track.
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle', 'a1')?.id).not.toBe('a1')
  })

  it('returns null when the only candidate is excluded', () => {
    const only = makeTrack('only', 'A')
    const room = mountRoom({ roundRobin: true, queue: [only], currentTrack: only })

    expect(queueService.getNextTrackByPriority(room.id)).toBe(only)
    expect(queueService.getNextTrackByPriority(room.id, undefined, 'only')).toBeNull()
  })

  it('keeps legacy like-mode shuffle random inside the highest-like group', () => {
    const queue = [makeTrack('low'), makeTrack('top1'), makeTrack('top2'), makeTrack('top3')]
    const room = mountRoom({
      songLikes: true,
      roundRobin: false,
      playMode: 'shuffle',
      queue,
      trackLikes: new Map([
        ['low', new Set(['u1'])],
        ['top1', new Set(['u1', 'u2'])],
        ['top2', new Set(['u1', 'u2'])],
        ['top3', new Set(['u1', 'u2'])],
      ]),
    })
    const random = vi.spyOn(Math, 'random')

    random.mockReturnValue(0)
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle')?.id).toBe('top1')
    random.mockReturnValue(0.5)
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle')?.id).toBe('top2')
    random.mockReturnValue(0.999)
    expect(queueService.getNextTrackByPriority(room.id, 'shuffle')?.id).toBe('top3')

    // getNextTrack delegates to the same legacy behavior in like mode.
    random.mockReturnValue(0.5)
    expect(queueService.getNextTrack(room.id, 'shuffle')?.id).toBe('top2')
  })

  it('keeps getNextTrackByLikes exported with legacy like ordering', () => {
    const queue = [makeTrack('a'), makeTrack('b'), makeTrack('c'), makeTrack('d')]
    const room = mountRoom({
      roundRobin: true, // even with round-robin on, the legacy likes-only API stays like-only
      songLikes: true,
      queue,
      trackLikes: new Map([
        ['b', new Set(['u1', 'u2'])],
        ['c', new Set(['u1', 'u2'])],
        ['d', new Set(['u1'])],
      ]),
      trackLikeTimestamps: new Map([
        ['b', 200],
        ['c', 100],
      ]),
    })

    // Likes desc: b/c (2) before d (1) before a (0). b/c tie → earlier timestamp c first.
    expect(queueService.getNextTrackByLikes(room.id)?.id).toBe('c')
    // Shuffle still picks within the top-like group {b, c}.
    vi.spyOn(Math, 'random').mockReturnValue(0.999)
    expect(['b', 'c']).toContain(queueService.getNextTrackByLikes(room.id, 'shuffle')?.id)
  })
})
