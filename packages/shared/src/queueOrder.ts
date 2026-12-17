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
  /** Requester who just finished playing; moved to the end of the rotation. */
  lastPlayedRequester?: string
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

function compareLikes<T extends QueueOrderTrack>(a: AnnotatedTrack<T>, b: AnnotatedTrack<T>): number {
  if (a.likes !== b.likes) return b.likes - a.likes
  // Missing timestamp counts as Infinity and sorts after every known time.
  if (a.likedAt !== b.likedAt) return a.likedAt < b.likedAt ? -1 : 1
  return a.originalIndex - b.originalIndex
}

/**
 * Order tracks for playback without mutating the input.
 *
 * Round-robin mode splits the queue into rounds: the first track each real
 * requester added is round 0, their second is round 1, and so on. Tracks with
 * no requester go to a separate tail bucket and never consume a round slot.
 * Rotation order is the requesters' first appearance in the current queue,
 * with `lastPlayedRequester` moved to the end.
 *
 * With `roundRobin: false` the legacy behaviour is preserved: optional
 * like-priority ordering, otherwise the original queue order.
 */
export function orderQueueForPlayback<T extends QueueOrderTrack>(
  tracks: readonly T[],
  options: QueueOrderOptions,
): T[] {
  if (tracks.length === 0) return []

  let annotated: AnnotatedTrack<T>[] = tracks.map((track, originalIndex) => {
    const likeInfo = options.getLikeInfo?.(track.id)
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
    annotated = [...annotated].sort(compareLikes)
    return annotated.map((entry) => entry.track)
  }

  // Rotation order: real requesters by first appearance, last played moved last.
  const rotation: string[] = []
  for (const entry of annotated) {
    if (entry.requester !== null && !rotation.includes(entry.requester)) {
      rotation.push(entry.requester)
    }
  }
  const lastPlayed = normalizeRequester(options.lastPlayedRequester)
  if (lastPlayed !== null) {
    const lastIndex = rotation.indexOf(lastPlayed)
    if (lastIndex >= 0) {
      rotation.splice(lastIndex, 1)
      rotation.push(lastPlayed)
    }
  }

  const roundsByRequester = new Map<string, number>()
  for (const entry of annotated) {
    if (entry.requester === null) continue
    const round = roundsByRequester.get(entry.requester) ?? 0
    entry.round = round
    roundsByRequester.set(entry.requester, round + 1)
    entry.rotationIndex = rotation.indexOf(entry.requester)
  }

  const withRequester = annotated.filter((entry) => entry.requester !== null)
  const withoutRequester = annotated.filter((entry) => entry.requester === null)

  withRequester.sort((a, b) => {
    if (a.round !== b.round) return a.round - b.round
    if (options.songLikes) {
      const likeOrder = compareLikes(a, b)
      // compareLikes falls back to original index, but rotation precedes it here.
      if (a.likes !== b.likes) return likeOrder
      if (a.likedAt !== b.likedAt) return likeOrder
    }
    if (a.rotationIndex !== b.rotationIndex) return a.rotationIndex - b.rotationIndex
    return a.originalIndex - b.originalIndex
  })

  withoutRequester.sort((a, b) => {
    if (options.songLikes) {
      const likeOrder = compareLikes(a, b)
      if (a.likes !== b.likes) return likeOrder
      if (a.likedAt !== b.likedAt) return likeOrder
    }
    return a.originalIndex - b.originalIndex
  })

  return [...withRequester, ...withoutRequester].map((entry) => entry.track)
}
