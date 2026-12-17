import type { PlayMode, QueueOrderLikeInfo, Track } from '@music-together/shared'
import { LIMITS, orderQueueForPlayback } from '@music-together/shared'
import { roomRepo } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'
import { notifyRoomStateDirty } from './roomPersistenceNotifier.js'

function getQueueMaxSize(configuredMaxSize?: number): number {
  return Math.min(configuredMaxSize ?? LIMITS.QUEUE_MAX_SIZE, LIMITS.QUEUE_MAX_SIZE_MAX)
}

export function addTrack(roomId: string, track: Track): boolean {
  const room = roomRepo.get(roomId)
  if (!room) return false
  const maxSize = getQueueMaxSize(room.maxQueueSize)
  if (room.queue.length >= maxSize) return false
  room.queue.push(track)
  notifyRoomStateDirty()
  return true
}

/**
 * Add multiple tracks at once (from playlist import).
 * Respects QUEUE_MAX_SIZE — adds as many as fit.
 * @returns Number of tracks actually added.
 */
export function addBatchTracks(roomId: string, tracks: Track[]): number {
  const room = roomRepo.get(roomId)
  if (!room) return 0
  const maxSize = getQueueMaxSize(room.maxQueueSize)
  const available = maxSize - room.queue.length
  if (available <= 0) return 0
  const toAdd = tracks.slice(0, available)
  room.queue.push(...toAdd)
  if (toAdd.length > 0) notifyRoomStateDirty()
  return toAdd.length
}

/**
 * Insert a new track right after the current playing track.
 * If current track is missing from the queue (edge race), insert to the front.
 * @returns The index where the track was inserted, or -1 if the queue is full.
 */
export function insertAfterCurrent(roomId: string, track: Track): number {
  const room = roomRepo.get(roomId)
  if (!room) return -1
  const maxSize = getQueueMaxSize(room.maxQueueSize)
  if (room.queue.length >= maxSize) return -1

  const currentId = room.currentTrack?.id
  const currentIndex = currentId ? room.queue.findIndex((t) => t.id === currentId) : -1
  const insertIndex = currentIndex >= 0 ? currentIndex + 1 : 0
  room.queue.splice(insertIndex, 0, track)
  notifyRoomStateDirty()
  return insertIndex
}

export function removeTrack(roomId: string, trackId: string): void {
  const room = roomRepo.get(roomId)
  if (room) {
    const prevLength = room.queue.length
    room.queue = room.queue.filter((t) => t.id !== trackId)
    if (room.queue.length !== prevLength) notifyRoomStateDirty()
  }
}

export function clearQueue(roomId: string): void {
  const room = roomRepo.get(roomId)
  if (room && room.queue.length > 0) {
    room.queue = []
    notifyRoomStateDirty()
  }
}

export function reorderTracks(roomId: string, trackIds: string[]): void {
  const room = roomRepo.get(roomId)
  if (!room) return
  if (!Array.isArray(trackIds) || trackIds.length === 0) return

  const trackMap = new Map(room.queue.map((t) => [t.id, t]))
  const seen = new Set<string>()
  const reordered: Track[] = []
  for (const id of trackIds) {
    if (seen.has(id)) continue
    seen.add(id)
    const track = trackMap.get(id)
    if (track) reordered.push(track)
  }
  // Append any tracks that were NOT included in trackIds (prevent accidental drops)
  for (const track of room.queue) {
    if (!seen.has(track.id)) {
      reordered.push(track)
    }
  }
  room.queue = reordered
  notifyRoomStateDirty()
}

/**
 * Compute the next track **index** given a known previous-current-index and
 * whether the track at that index has already been removed from the queue.
 *
 * This is a lower-level helper used by auto-remove flows where the
 * currentTrack may have been deleted from the queue before computing the
 * successor.  It avoids the `getNextTrack` trap of searching for a
 * currentTrack that is no longer in the queue (which yields -1).
 *
 * @param prevIndex       Index of the track that just finished (before removal).
 * @param prevRemoved     Whether that track was removed from the queue.
 *
 * Returns the next index in the (possibly shorter) queue, or -1 if no
 * successor exists.
 */
export function computeNextIndex(roomId: string, playMode: PlayMode, prevIndex: number, prevRemoved: boolean): number {
  const room = roomRepo.get(roomId)
  if (!room || room.queue.length === 0) return -1

  const len = room.queue.length
  const mode = playMode ?? room.playMode ?? 'sequential'

  switch (mode) {
    case 'loop-one':
      // After removing the only track the queue may be empty — handled above.
      // Otherwise return the first (or prev, since it's the same track).
      return prevRemoved && prevIndex < len ? prevIndex : 0 < len ? 0 : -1

    case 'loop-all': {
      if (prevRemoved) {
        // The element that was at prevIndex+1 is now at prevIndex.
        return prevIndex < len ? prevIndex : 0
      }
      const nextIndex = prevIndex + 1
      return nextIndex < len ? nextIndex : 0
    }

    case 'shuffle': {
      if (len === 1) return 0
      // Avoid the same index — but since we may have removed it, exclude
      // prevIndex (which may now point to a different track; statistically
      // harmless to exclude it for variety).
      const exclude = prevRemoved ? -1 : prevIndex
      const candidates: number[] = []
      for (let i = 0; i < len; i++) {
        if (i !== exclude) candidates.push(i)
      }
      if (candidates.length === 0) return 0
      return candidates[Math.floor(Math.random() * candidates.length)]
    }

    case 'sequential':
    default: {
      if (prevRemoved) {
        return prevIndex < len ? prevIndex : -1
      }
      const nextIndex = prevIndex + 1
      return nextIndex < len ? nextIndex : -1
    }
  }
}

function getLikeInfo(room: RoomData, trackId: string): QueueOrderLikeInfo | undefined {
  const likes = room.trackLikes.get(trackId)
  const likedAt = room.trackLikeTimestamps.get(trackId)
  if (!likes && likedAt === undefined) return undefined
  return { count: likes?.size ?? 0, likedAt }
}

/**
 * Order a room's queue for playback with the shared pure ordering function.
 *
 * Round-robin and like-priority only take effect while auto-remove is on:
 * without it the played track stays in the queue and would be picked again.
 */
export function orderQueueTracksForRoom(room: RoomData, tracks: readonly Track[]): Track[] {
  return orderQueueForPlayback(tracks, {
    roundRobin: room.roundRobin && room.autoRemovePlayed,
    songLikes: room.songLikes && room.autoRemovePlayed,
    lastPlayedRequester: room.lastPlayedRequester,
    roundRobinOrder: room.roundRobinOrder,
    getLikeInfo: (trackId) => getLikeInfo(room, trackId),
  })
}

/** Legacy like-only ordering (shuffle keeps its random pick inside the top-like group). */
export function getNextTrackByLikes(roomId: string, playMode?: PlayMode): Track | null {
  const room = roomRepo.get(roomId)
  if (!room || room.queue.length === 0) return null

  const mode = playMode ?? room.playMode ?? 'sequential'
  const ordered = orderQueueForPlayback(room.queue, {
    roundRobin: false,
    songLikes: true,
    getLikeInfo: (trackId) => getLikeInfo(room, trackId),
  })

  if (mode === 'shuffle') {
    const maxLikes = room.queue.reduce((max, t) => Math.max(max, room.trackLikes.get(t.id)?.size ?? 0), 0)
    const topGroup = ordered.filter((t) => (room.trackLikes.get(t.id)?.size ?? 0) === maxLikes)
    return topGroup[Math.floor(Math.random() * topGroup.length)] ?? null
  }

  return ordered[0] ?? null
}

/**
 * Priority selection for like mode and round-robin mode.
 *
 * - Round-robin on: deterministic order from the shared pure function
 *   (round → likes → earliest like → rotation → queue order). Shuffle never
 *   randomizes a round-robin pick.
 * - Legacy like mode (round-robin off): likes desc → earliest like → queue
 *   order; shuffle still randomly picks within the highest-like group.
 * - `excludeTrackId` skips a just-failed candidate during fallback.
 */
export function getNextTrackByPriority(roomId: string, playMode?: PlayMode, excludeTrackId?: string): Track | null {
  const room = roomRepo.get(roomId)
  if (!room) return null

  const candidates = excludeTrackId ? room.queue.filter((t) => t.id !== excludeTrackId) : room.queue
  if (candidates.length === 0) return null

  const mode = playMode ?? room.playMode ?? 'sequential'
  const roundRobin = room.roundRobin && room.autoRemovePlayed
  const ordered = orderQueueTracksForRoom(room, candidates)

  if (!roundRobin && room.songLikes && room.autoRemovePlayed && mode === 'shuffle') {
    // Legacy like mode keeps its random pick within the highest-like group.
    const maxLikes = candidates.reduce((max, t) => Math.max(max, room.trackLikes.get(t.id)?.size ?? 0), 0)
    const topGroup = ordered.filter((t) => (room.trackLikes.get(t.id)?.size ?? 0) === maxLikes)
    return topGroup[Math.floor(Math.random() * topGroup.length)] ?? null
  }

  return ordered[0] ?? null
}

/**
 * Get the next track based on the play mode.
 *
 * When priority mode is active (autoRemovePlayed on, and either roundRobin or
 * songLikes on), delegates to getNextTrackByPriority() which overrides the
 * normal play-mode behavior.
 *
 * - sequential: next in queue; null at end
 * - loop-all:   next in queue; wraps to first at end
 * - loop-one:   returns the current track itself
 * - shuffle:    random track from queue (excludes current; returns self if queue has 1 item)
 */
export function getNextTrack(roomId: string, playMode?: PlayMode): Track | null {
  const room = roomRepo.get(roomId)
  if (!room || room.queue.length === 0) return null

  // Priority mode overrides normal play-mode selection
  if (room.autoRemovePlayed && (room.roundRobin || room.songLikes)) {
    return getNextTrackByPriority(roomId, playMode)
  }

  const mode = playMode ?? room.playMode ?? 'sequential'

  const currentIndex = room.currentTrack ? room.queue.findIndex((t) => t.id === room.currentTrack!.id) : -1

  switch (mode) {
    case 'loop-one':
      // Replay the current track; fall back to next if current is gone
      if (room.currentTrack && currentIndex >= 0) return room.currentTrack
      return room.queue[0] ?? null

    case 'loop-all': {
      const nextIndex = currentIndex + 1
      return nextIndex < room.queue.length ? room.queue[nextIndex] : room.queue[0] // wrap to first
    }

    case 'shuffle': {
      if (room.queue.length === 1) return room.queue[0]
      // Pick a random track excluding the current one
      const candidates = room.queue.filter((_, i) => i !== currentIndex)
      return candidates[Math.floor(Math.random() * candidates.length)] ?? room.queue[0]
    }

    case 'sequential':
    default: {
      const nextIndex = currentIndex + 1
      return nextIndex < room.queue.length ? room.queue[nextIndex] : null
    }
  }
}

export function getPreviousTrack(roomId: string): Track | null {
  const room = roomRepo.get(roomId)
  if (!room || room.queue.length === 0) return null

  const currentIndex = room.currentTrack ? room.queue.findIndex((t) => t.id === room.currentTrack!.id) : -1

  // For loop-all, wrap to last track when at the beginning
  if (room.playMode === 'loop-all' && currentIndex <= 0) {
    return room.queue[room.queue.length - 1]
  }

  const prevIndex = currentIndex - 1
  return prevIndex >= 0 ? room.queue[prevIndex] : null
}
