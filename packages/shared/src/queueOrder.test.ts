import { describe, expect, it } from 'vitest'
import {
  advanceRoundRobinOrder,
  orderQueueForPlayback,
  type QueueOrderLikeInfo,
  type QueueOrderOptions,
} from './queueOrder.js'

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

  it('rotates fairly across 3 and 4 requesters across consecutive turns without starving later users', () => {
    function simulateFullPlayback(initial: TestTrack[]): string[] {
      let queue = [...initial]
      let roundRobinOrder: string[] | undefined
      let lastPlayedRequester: string | undefined
      const played: string[] = []

      let current = queue.shift()!
      played.push(current.id)
      while (queue.length > 0) {
        const finishedRequester = current.requestedBy?.trim()
        roundRobinOrder = advanceRoundRobinOrder(roundRobinOrder, queue, finishedRequester, lastPlayedRequester)
        if (finishedRequester) lastPlayedRequester = finishedRequester

        const ordered = orderQueueForPlayback(queue, options({ roundRobinOrder, lastPlayedRequester }))
        current = ordered[0]!
        played.push(current.id)
        queue = queue.filter((t) => t.id !== current.id)
      }
      return played
    }

    expect(
      simulateFullPlayback([
        track('a1', 'A'),
        track('a2', 'A'),
        track('a3', 'A'),
        track('b1', 'B'),
        track('b2', 'B'),
        track('c1', 'C'),
      ]),
    ).toEqual(['a1', 'b1', 'c1', 'a2', 'b2', 'a3'])

    expect(
      simulateFullPlayback([
        track('a1', 'A'),
        track('a2', 'A'),
        track('a3', 'A'),
        track('b1', 'B'),
        track('b2', 'B'),
        track('c1', 'C'),
        track('c2', 'C'),
        track('d1', 'D'),
      ]),
    ).toEqual(['a1', 'b1', 'c1', 'd1', 'a2', 'b2', 'c2', 'a3'])

    // Single-track requester (B) exits the queue after b1; cursor must still advance to C before A.
    expect(
      simulateFullPlayback([track('a1', 'A'), track('a2', 'A'), track('b1', 'B'), track('c1', 'C')]),
    ).toEqual(['a1', 'b1', 'c1', 'a2'])
  })

  it('cyclically rotates after lastPlayedRequester even without a persistent ring', () => {
    const queue = [track('a2', 'A'), track('a3', 'A'), track('b2', 'B'), track('c1', 'C')]
    // B finished -> C comes next, not A.
    expect(ids(orderQueueForPlayback(queue, options({ lastPlayedRequester: 'B' })))).toEqual(['c1', 'a2', 'b2', 'a3'])
  })

  it('degrades to queue order for a single requester when songLikes is off, and respects likes when songLikes is on', () => {
    const queue = [track('a1', 'A'), track('a2', 'A'), track('a3', 'A')]

    expect(ids(orderQueueForPlayback(queue, options()))).toEqual(['a1', 'a2', 'a3'])
    expect(
      ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likeMap({ a3: 99, a1: 1 }) }))),
    ).toEqual(['a3', 'a1', 'a2'])
  })
})

describe('orderQueueForPlayback round-robin with songLikes', () => {
  it('sorts by likes desc first, then round-robins tracks within the same like count', () => {
    const queue = [track('a1', 'A'), track('a2', 'A'), track('b1', 'B'), track('b2', 'B'), track('c1', 'C')]
    const likes = likeMap({
      a1: { count: 1, likedAt: 300 },
      // a2 has the most likes -> plays first regardless of round.
      a2: { count: 50, likedAt: 100 },
      b1: { count: 3, likedAt: 500 },
      b2: { count: 1, likedAt: 100 },
      c1: { count: 3, likedAt: 200 },
    })

    // 50 likes: a2; 3 likes (round-robin A->B->C): b1, c1; 1 like (round-robin): a1, b2.
    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'a2',
      'b1',
      'c1',
      'a1',
      'b2',
    ])
  })

  it('prevents one requester from hogging consecutive slots inside the same like tier', () => {
    const queue = [
      track('a1', 'A'),
      track('a2', 'A'),
      track('b1', 'B'),
      track('c1', 'C'),
    ]
    const likes = likeMap({
      a1: { count: 2, likedAt: 300 },
      a2: { count: 2, likedAt: 100 }, // earlier liked -> A's round 0 within 2-like tier
      b1: { count: 2, likedAt: 500 },
      c1: { count: 0 },
    })

    // 2-like tier: round 0 has a2 (A) and b1 (B), round 1 has a1 (A). Then 0-like tier: c1.
    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'a2',
      'b1',
      'a1',
      'c1',
    ])
    // If A just played, B goes first inside the 2-like tier.
    expect(
      ids(orderQueueForPlayback(queue, options({ songLikes: true, lastPlayedRequester: 'A', getLikeInfo: likes }))),
    ).toEqual(['b1', 'a2', 'a1', 'c1'])
  })

  it('uses rotation order after a requester just finished when likes tie', () => {
    const queue = [track('a1', 'A'), track('a2', 'A'), track('b1', 'B'), track('c1', 'C')]
    const likes = likeMap({ a1: 1, a2: 1, b1: 1, c1: 1 })

    expect(
      ids(orderQueueForPlayback(queue, options({ songLikes: true, lastPlayedRequester: 'A', getLikeInfo: likes }))),
    ).toEqual(['b1', 'c1', 'a1', 'a2'])
  })

  it('places requester-less tracks at the tail of their own like tier', () => {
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

    // 100 likes: a1, b1 (rotation A->B); then 4 likes: loose3 (t=100), loose2 (t=400); 2 likes: loose4; 1 like: loose1.
    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'a1',
      'b1',
      'loose3',
      'loose2',
      'loose4',
      'loose1',
    ])
  })

  it('respects higher likes on requester-less tracks while keeping 0-like ones at the very end', () => {
    const queue = [track('loose0'), track('a1', 'A'), track('looseHot'), track('a2', 'A')]
    const likes = likeMap({ looseHot: { count: 5, likedAt: 1 }, a1: { count: 1 } })

    expect(ids(orderQueueForPlayback(queue, options({ songLikes: true, getLikeInfo: likes })))).toEqual([
      'looseHot',
      'a1',
      'a2',
      'loose0',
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

    expect(roundRobin.map((t) => t.id)).toEqual(['a2', 'a1', 'b1'])
    expect(likesOnly.map((t) => t.id)).toEqual(['a2', 'a1', 'b1'])
    expect(queue).toEqual(snapshot)
    expect(queue).not.toBe(roundRobin)
    expect(queue).not.toBe(likesOnly)
  })
})
