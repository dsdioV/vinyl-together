/**
 * Playback queue ordering shared by real track transitions, next-track
 * prefetch, and the client queue preview. Keeping one pure implementation
 * guarantees the preview matches what the server will actually play.
 */

export interface QueueOrderTrack {
  id: string
  requestedBy?: string
}

export interface QueueOrderLikeInfo {
  count: number
  likedAt?: number
}

export interface QueueOrderOptions {
  roundRobin: boolean
  songLikes: boolean
  /** Requester who just finished playing; used when no explicit roundRobinOrder is tracked. */
  lastPlayedRequester?: string
  /**
   * Persistent requester rotation ring maintained by the room across track
   * transitions (including when a single-track requester leaves the queue).
   */
  roundRobinOrder?: readonly string[]
  getLikeInfo?: (trackId: string) => QueueOrderLikeInfo | undefined
}

interface AnnotatedTrack<T extends QueueOrderTrack> {
  track: T
  originalIndex: number
  /** Trimmed requester name, or null when the track has no real requester. */
  requester: string | null
  likes: number
  likedAt: number
  round: number
  rotationIndex: number
}

function normalizeRequester(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function collectQueueRequesters(tracks: readonly QueueOrderTrack[]): string[] {
  const requesters: string[] = []
  for (const track of tracks) {
    const requester = normalizeRequester(track.requestedBy)
    if (requester !== null && !requesters.includes(requester)) {
      requesters.push(requester)
    }
  }
  return requesters
}

/**
 * Advance the room's round-robin rotation ring after a track finishes playing.
 *
 * - Merges any previously tracked rotation order with requesters still present
 *   in `remainingTracks`.
 * - Moves `finishedRequester` to the end of the cycle (or performs a cyclic
 *   shift after `finishedRequester` when no prior ring existed).
 * - Prunes requesters with no remaining tracks so the ring stays bounded while
 *   preserving the next-in-line cursor even after a 1-track requester exits.
 */
export function advanceRoundRobinOrder(
  currentOrder: readonly string[] | undefined,
  remainingTracks: readonly QueueOrderTrack[],
  finishedRequester: string | undefined,
  fallbackLastPlayed?: string,
): string[] {
  const remainingRequesters = collectQueueRequesters(remainingTracks)
  if (remainingRequesters.length === 0) return []

  const remainingSet = new Set(remainingRequesters)
  const hadPriorOrder = Array.isArray(currentOrder) && currentOrder.some((r) => normalizeRequester(r) !== null)

  let order: string[] = []
  if (Array.isArray(currentOrder)) {
    for (const raw of currentOrder) {
      const normalized = normalizeRequester(raw)
      if (normalized !== null && !order.includes(normalized)) {
        order.push(normalized)
      }
    }
  }
  for (const requester of remainingRequesters) {
    if (!order.includes(requester)) {
      order.push(requester)
    }
  }

  const finished = normalizeRequester(finishedRequester) ?? (!hadPriorOrder ? normalizeRequester(fallbackLastPlayed) : null)
  if (finished !== null) {
    const finishedIndex = order.indexOf(finished)
    if (finishedIndex >= 0) {
      if (hadPriorOrder) {
        order.splice(finishedIndex, 1)
        order.push(finished)
      } else {
        order = [...order.slice(finishedIndex + 1), ...order.slice(0, finishedIndex + 1)]
      }
    }
  }

  return order.filter((requester) => remainingSet.has(requester))
}

function resolveRotation(
  tracks: readonly QueueOrderTrack[],
  roundRobinOrder: readonly string[] | undefined,
  lastPlayedRequester: string | undefined,
): string[] {
  const remainingRequesters = collectQueueRequesters(tracks)
  if (remainingRequesters.length === 0) return []

  const remainingSet = new Set(remainingRequesters)
  const prior: string[] = []
  if (Array.isArray(roundRobinOrder)) {
    for (const raw of roundRobinOrder) {
      const normalized = normalizeRequester(raw)
      if (normalized !== null && remainingSet.has(normalized) && !prior.includes(normalized)) {
        prior.push(normalized)
      }
    }
  }

  if (prior.length > 0) {
    for (const requester of remainingRequesters) {
      if (!prior.includes(requester)) prior.push(requester)
    }
    return prior
  }

  const lastPlayed = normalizeRequester(lastPlayedRequester)
  if (lastPlayed !== null) {
    const lastIndex = remainingRequesters.indexOf(lastPlayed)
    if (lastIndex >= 0) {
      return [...remainingRequesters.slice(lastIndex + 1), ...remainingRequesters.slice(0, lastIndex + 1)]
    }
  }

  return remainingRequesters
}

function compareLikes<T extends QueueOrderTrack>(a: AnnotatedTrack<T>, b: AnnotatedTrack<T>): number {
  if (a.likes !== b.likes) return b.likes - a.likes
  // Missing timestamp counts as Infinity and sorts after every known time.
  if (a.likedAt !== b.likedAt) return a.likedAt < b.likedAt ? -1 : 1
  return a.originalIndex - b.originalIndex
}

/**
 * Order tracks for playback without mutating the input.
 *
 * - `roundRobin: false`: legacy behaviour (optional like-priority ordering,
 *   otherwise original queue order).
 * - `roundRobin: true, songLikes: false`: fair cyclic round-robin across real
 *   requesters; tracks without a requester trail at the end.
 * - `roundRobin: true, songLikes: true`: likes descending first, then fair
 *   round-robin among tracks with the same like count (within a requester's
 *   same-like tracks, earliest liked takes the earlier round; tracks without a
 *   requester sit at the tail of their own like tier).
 */
export function orderQueueForPlayback<T extends QueueOrderTrack>(
  tracks: readonly T[],
  options: QueueOrderOptions,
): T[] {
  if (tracks.length === 0) return []

  const annotated: AnnotatedTrack<T>[] = tracks.map((track, originalIndex) => {
    const likeInfo = options.songLikes ? options.getLikeInfo?.(track.id) : undefined
    return {
      track,
      originalIndex,
      requester: normalizeRequester(track.requestedBy),
      likes: likeInfo?.count ?? 0,
      likedAt: likeInfo?.likedAt ?? Infinity,
      round: 0,
      rotationIndex: 0,
    }
  })

  if (!options.roundRobin) {
    if (!options.songLikes) return tracks.slice()
    return [...annotated].sort(compareLikes).map((entry) => entry.track)
  }

  const rotation = resolveRotation(tracks, options.roundRobinOrder, options.lastPlayedRequester)
  const rotationIndexByRequester = new Map<string, number>(rotation.map((requester, idx) => [requester, idx]))

  // Assign per-requester rounds within each like tier (single tier 0 when songLikes is off).
  // Within the same requester + like tier, earliest liked takes the earlier round.
  const buckets = new Map<string, AnnotatedTrack<T>[]>()
  for (const entry of annotated) {
    if (entry.requester === null) continue
    entry.rotationIndex = rotationIndexByRequester.get(entry.requester) ?? rotation.length
    const tierLikes = options.songLikes ? entry.likes : 0
    const bucketKey = `${tierLikes}\0${entry.requester}`
    const bucket = buckets.get(bucketKey)
    if (bucket) bucket.push(entry)
    else buckets.set(bucketKey, [entry])
  }

  for (const bucket of buckets.values()) {
    if (options.songLikes && bucket.length > 1) {
      bucket.sort((a, b) => {
        if (a.likedAt !== b.likedAt) return a.likedAt < b.likedAt ? -1 : 1
        return a.originalIndex - b.originalIndex
      })
    }
    bucket.forEach((entry, idx) => {
      entry.round = idx
    })
  }

  annotated.sort((a, b) => {
    if (options.songLikes && a.likes !== b.likes) {
      return b.likes - a.likes
    }
    const aHasRequester = a.requester !== null
    const bHasRequester = b.requester !== null
    if (aHasRequester !== bHasRequester) {
      return aHasRequester ? -1 : 1
    }
    if (aHasRequester) {
      if (a.round !== b.round) return a.round - b.round
      if (a.rotationIndex !== b.rotationIndex) return a.rotationIndex - b.rotationIndex
    }
    if (options.songLikes && a.likedAt !== b.likedAt) {
      return a.likedAt < b.likedAt ? -1 : 1
    }
    return a.originalIndex - b.originalIndex
  })

  return annotated.map((entry) => entry.track)
}
