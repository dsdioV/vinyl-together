import { describe, expect, it } from 'vitest'
import { orderQueueForPlayback, type QueueOrderLikeInfo, type QueueOrderOptions } from './queueOrder.js'

interface TestTrack {
  id: string
  requestedBy?: string
  title?: string
}

function track(id: string, requestedBy?: string): TestTrack {
  return requestedBy === undefined ? { id } : { id, requestedBy }
}

function ids(tracks: readonly TestTrack[]): string[] {
  return tracks.map((t) => t.id)
}

function options(overrides: Partial<QueueOrderOptions> = {}): QueueOrderOptions {
  return { roundRobin: true, songLikes: false, ...overrides }
}

function likeMap(
  entries: Record<string, QueueOrderLikeInfo | number>,
): (trackId: string) => QueueOrderLikeInfo | undefined {
  return (trackId) => {
    const value = entries[trackId]
    if (value === undefined) return undefined
    return typeof value === 'number' ? { count: value } : value
  }
}

describe('orderQueueForPlayback round-robin', () => {
  it('interleaves multiple requesters round by round', () => {
    const queue = [
      track('a1', 'A'),
      track('b1', 'B'),
      track('a2', 'A'),
      track('c1', 'C'),
      track('b2', 'B'),
      track('a3', 'A'),
    ]

    expect(ids(orderQueueForPlayback(queue, options()))).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3'])
  })

  it('gives one requester with five tracks only one slot per round against B', () => {
    const queue = [
      track('a1', 'A'),
      track('a2', 'A'),
      track('a3', 'A'),
      track('a4', 'A'),
      track('a5', 'A'),
      track('b1', 'B'),
    ]

    expect(ids(orderQueueForPlayback(queue, options()))).toEqual(['a1', 'b1', 'a2', 'a3', 'a4', 'a5'])
  })

  it('moves the requester who just finished to the end of the rotation', () => {
    const queue = [
      track('a1', 'A'),
      track('a2', 'A'),
      track('a3', 'A'),
      track('b1', 'B'),
      track('b2', 'B'),
      track('c1', 'C'),
    ]

    // Without history: rotation is A → B → C.
    expect(ids(orderQueueForPlayback(queue, options()))).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3'])
    // A just played: rotation becomes B → C → A, so B gets the first slot.
    expect(ids(orderQueueForPlayback(queue, options({ lastPlayedRequester: 'A' })))).toEqual([
      'b1',
      'c1',
      'a1',
      'b2',
      'a2',
      'a3',
    ])
  })

  it('ignores a lastPlayedRequester who is not in the queue and trims names', () => {
    const queue = [track('a1', ' A '), track('b1', 'B'), track('a2', 'A')]

    expect(ids(orderQueueForPlayback(queue, options({ lastPlayedRequester: 'Ghost' })))).toEqual(['a1', 'b1', 'a2'])
    expect(ids(orderQueueForPlayback(queue, options({ lastPlayedRequester: ' A ' })))).toEqual(['b1', 'a1', 'a2'])
  })

  it('treats whitespace-only requestedBy as missing', () => {
    const queue = [track('ghost', '   '), track('a1', 'A'), track('empty', ''), track('b1', 'B'), track('ghost2', '\t')]

    expect(ids(orderQueueForPlayback(queue, options()))).toEqual(['a1', 'b1', 'ghost', 'empty', 'ghost2'])
  })

  it('puts tracks without a real requester last without consuming round slots', () => {
    const queue = [
      track('default1'),
      track('a1', 'A'),
      track('a2', 'A'),
      track('default2', '  '),
      track('b1', 'B'),
      track('a3', 'A'),
    ]

    // A's tracks stay rounds 0,1,2; the requester-less bucket trails them.
    expect(ids(orderQueueForPlayback(queue, options()))).toEqual(['a1', 'b1', 'a2', 'a3', 'default1', 'default2'])
  })

  it('degrades to queue order for a single requester', () => {
    const queue = [track('a1', 'A'), track('a2', 'A'), track('a3', 'A')]

    expect(ids(orderQueueForPlayback(queue, options()))).toEqual(['a1', 'a2', 'a3'])
    expect(
      ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likeMap({ a3: 99, a1: 1 }) }))),
    ).toEqual(['a1', 'a2', 'a3'])
  })
})

describe('orderQueueForPlayback round-robin with songLikes', () => {
  it('sorts by round first, then likes desc, then earliest like time', () => {
    const queue = [track('a1', 'A'), track('a2', 'A'), track('b1', 'B'), track('b2', 'B'), track('c1', 'C')]
    const likes = likeMap({
      a1: { count: 1, likedAt: 300 },
      // a2 has more likes but is in round 1, so it stays behind every round-0 track.
      a2: { count: 50, likedAt: 100 },
      b1: { count: 3, likedAt: 500 },
      b2: { count: 1, likedAt: 100 },
      c1: { count: 3, likedAt: 200 },
    })

    // Round 0: b1/c1 have 3 likes (c1 liked earlier → first), then a1 with 1.
    // Round 1: a2 has 50 likes, b2 has 1.
    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'c1',
      'b1',
      'a1',
      'a2',
      'b2',
    ])
  })

  it('breaks like-count ties by earliest like time, then rotation order, then original queue order', () => {
    const queue = [
      track('a1', 'A'),
      track('b1', 'B'),
      track('c1', 'C'),
      track('a2', 'A'),
      track('b2', 'B'),
      track('c2', 'C'),
    ]
    const likes = likeMap({
      // Round 0: c1 and a1 both have 2 likes; c1 was liked earlier.
      a1: { count: 2, likedAt: 900 },
      c1: { count: 2, likedAt: 100 },
      // b1 has 2 likes but no timestamp (Infinity) → after c1 and a1.
      b1: { count: 2 },
      // Round 1: all have 1 like and no timestamp → rotation order A, B, C.
      a2: { count: 1 },
      b2: { count: 1 },
      c2: { count: 1 },
    })

    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'c1',
      'a1',
      'b1',
      'a2',
      'b2',
      'c2',
    ])
  })

  it('uses rotation order after a requester just finished when likes tie', () => {
    const queue = [track('a1', 'A'), track('a2', 'A'), track('b1', 'B'), track('c1', 'C')]
    const likes = likeMap({ a1: 1, a2: 1, b1: 1, c1: 1 })

    expect(
      ids(orderQueueForPlayback(queue, options({ songLikes: true, lastPlayedRequester: 'A', getLikeInfo: likes }))),
    ).toEqual(['b1', 'c1', 'a1', 'a2'])
  })

  it('orders the requester-less tail bucket by likes, then earliest time, then original order', () => {
    const queue = [
      track('a1', 'A'),
      track('loose1'),
      track('loose2'),
      track('loose3'),
      track('loose4'),
      track('b1', 'B'),
    ]
    const likes = likeMap({
      a1: { count: 100, likedAt: 50 },
      b1: { count: 100, likedAt: 10 },
      loose1: { count: 1, likedAt: 500 },
      loose2: { count: 4, likedAt: 400 },
      loose3: { count: 4, likedAt: 100 },
      loose4: { count: 2 },
    })

    // Real requesters still occupy every round slot first; missing requester
    // tracks form a trailing bucket sorted only by likes/time/original order.
    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'b1',
      'a1',
      'loose3',
      'loose2',
      'loose4',
      'loose1',
    ])
  })

  it('puts the missing-requester bucket last even when its tracks are heavily liked', () => {
    const queue = [track('loose1'), track('a1', 'A'), track('loose2'), track('a2', 'A')]
    const likes = likeMap({ loose1: { count: 99, likedAt: 1 }, loose2: { count: 50 }, a1: { count: 1 } })

    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'a1',
      'a2',
      'loose1',
      'loose2',
    ])
  })
})

describe('orderQueueForPlayback legacy behaviour', () => {
  const queue = [track('a1', 'A'), track('b1', 'B'), track('loose1'), track('a2', 'A'), track('loose2')]

  it('returns a copy in original order when songLikes is off', () => {
    const result = orderQueueForPlayback(queue, { roundRobin: false, songLikes: false })
    expect(ids(result)).toEqual(['a1', 'b1', 'loose1', 'a2', 'loose2'])
    expect(result).not.toBe(queue)
  })

  it('sorts purely by likes desc, earliest time asc, original order when songLikes is on', () => {
    const likes = likeMap({
      a1: { count: 1, likedAt: 10 },
      b1: { count: 3, likedAt: 300 },
      loose1: { count: 3, likedAt: 100 },
      a2: { count: 3 },
      loose2: { count: 2, likedAt: 1 },
    })

    expect(ids(orderQueueForPlayback(queue, { roundRobin: false, songLikes: true, getLikeInfo: likes }))).toEqual([
      'loose1',
      'b1',
      'a2',
      'loose2',
      'a1',
    ])
  })

  it('ignores round-robin inputs such as lastPlayedRequester when disabled', () => {
    const likes = likeMap({ a2: { count: 5, likedAt: 1 }, a1: { count: 1 } })
    expect(
      ids(
        orderQueueForPlayback(queue, {
          roundRobin: false,
          songLikes: true,
          lastPlayedRequester: 'A',
          getLikeInfo: likes,
        }),
      ),
    ).toEqual(['a2', 'a1', 'b1', 'loose1', 'loose2'])
  })
})

describe('orderQueueForPlayback input safety', () => {
  it('returns an empty array for an empty queue', () => {
    expect(orderQueueForPlayback([], options())).toEqual([])
    expect(orderQueueForPlayback([], { roundRobin: false, songLikes: true })).toEqual([])
  })

  it('never mutates the input array or its tracks', () => {
    const queue = [track('a1', ' A '), track('b1', 'B'), track('a2', 'A')]
    const snapshot = queue.map((t) => ({ ...t }))
    const frozen = Object.freeze(queue.map((t) => Object.freeze({ ...t })))
    const likes = likeMap({ a2: { count: 9, likedAt: 1 }, a1: { count: 3, likedAt: 5 } })

    const roundRobin = orderQueueForPlayback(frozen, options({ songLikes: true, getLikeInfo: likes }))
    const likesOnly = orderQueueForPlayback(frozen, { roundRobin: false, songLikes: true, getLikeInfo: likes })

    expect(roundRobin.map((t) => t.id)).toEqual(['a1', 'b1', 'a2'])
    expect(likesOnly.map((t) => t.id)).toEqual(['a2', 'a1', 'b1'])
    expect(queue).toEqual(snapshot)
    expect(queue).not.toBe(roundRobin)
    expect(queue).not.toBe(likesOnly)
  })
})
