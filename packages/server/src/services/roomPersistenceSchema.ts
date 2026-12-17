import * as z from 'zod/v4'
import {
  LIMITS,
  type AudioQuality,
  type ChatMessage,
  type DefaultQueueTrackRef,
  type PlayMode,
  type PlayedTrack,
  type Track,
} from '@music-together/shared'
import type { RoomData } from '../repositories/types.js'

export const ROOM_SNAPSHOT_VERSION = 1

const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/

const trackSourceSchema = z.enum(['netease', 'tencent', 'kugou', 'bilibili', 'bandcamp', 'youtube', 'local'])
const audioQualitySchema = z.union([z.literal(128), z.literal(192), z.literal(320), z.literal(999)])
const playModeSchema = z.enum(['sequential', 'loop-all', 'loop-one', 'shuffle'])

export const persistedTrackSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  artist: z.array(z.string()),
  album: z.string(),
  duration: z.number().finite().nonnegative(),
  cover: z.string(),
  source: trackSourceSchema,
  sourceId: z.string(),
  urlId: z.string(),
  mediaMid: z.string().optional(),
  bilibiliCid: z.number().int().positive().optional(),
  assetId: z.string().regex(SAFE_ID_REGEX).optional(),
  lyricId: z.string().optional(),
  picId: z.string().optional(),
  ytKind: z.enum(['music', 'video']).optional(),
  vip: z.boolean().optional(),
  requestedBy: z.string().optional(),
})

export const persistedDefaultQueueRefSchema = z.object({
  id: z.string().min(1),
  source: trackSourceSchema,
  sourceId: z.string(),
  title: z.string(),
  artist: z.array(z.string()),
  mediaMid: z.string().optional(),
  assetId: z.string().regex(SAFE_ID_REGEX).optional(),
})

export const persistedPlayedTrackSchema = z.object({
  track: persistedTrackSchema,
  playedAt: z.number().finite().nonnegative(),
  requestedBy: z.string().optional(),
})

export const persistedChatMessageSchema = z.object({
  id: z.string().min(1),
  userId: z.string(),
  nickname: z.string(),
  content: z.string(),
  timestamp: z.number().finite().nonnegative(),
  type: z.enum(['user', 'system']),
})

export const persistedLocalAudioAssetSchema = z.object({
  assetId: z.string().regex(SAFE_ID_REGEX),
  title: z.string(),
  artist: z.array(z.string()),
  album: z.string(),
  duration: z.number().finite().nonnegative(),
  uploadedByUserId: z.string(),
  uploadedByNickname: z.string(),
  createdAt: z.number().finite().nonnegative(),
  audioQuality: audioQualitySchema,
  primaryFormat: z.enum(['mp3', 'flac']),
  primaryMimeType: z.enum(['audio/mpeg', 'audio/flac']),
  hasFallback: z.boolean(),
  codec: z.string(),
  bitrate: z.number().finite().positive().optional(),
  originalFileName: z.string(),
  hasCover: z.boolean(),
})

export type PersistedLocalAudioAsset = z.infer<typeof persistedLocalAudioAssetSchema>

export const persistedRoomStateSchema = z.object({
  id: z.string().regex(SAFE_ID_REGEX),
  name: z.string().min(1),
  password: z.string().nullable(),
  creatorId: z.string().min(1),
  hostId: z.string().min(1),
  adminUserIds: z.array(z.string()),
  audioQuality: audioQualitySchema,
  queue: z.array(persistedTrackSchema),
  defaultQueue: z.array(persistedDefaultQueueRefSchema),
  currentTrack: persistedTrackSchema.nullable(),
  playState: z.object({
    currentTime: z.number().finite().nonnegative(),
  }),
  playMode: playModeSchema,
  autoRemovePlayed: z.boolean(),
  songLikes: z.boolean(),
  roundRobin: z.boolean(),
  lastPlayedRequester: z.string().optional(),
  roundRobinOrder: z.array(z.string()).optional(),
  persistent: z.boolean(),
  persistentTtlHours: z.number().finite().min(0).max(LIMITS.PERSISTENT_TTL_MAX_HOURS),
  /** null 表示写入快照时房间仍有在线成员；数值表示房间变空的时间戳 */
  emptySince: z.number().finite().nonnegative().nullable(),
  trackLikes: z.record(z.string(), z.array(z.string())),
  trackLikeTimestamps: z.record(z.string(), z.number().finite().nonnegative()),
  voteThreshold: z.number().finite().min(0.01).max(1),
  maxQueueSize: z.number().int().min(1).max(LIMITS.QUEUE_MAX_SIZE_MAX),
  playedHistory: z.array(persistedPlayedTrackSchema),
})

export const persistedRoomRecordSchema = z.object({
  room: persistedRoomStateSchema,
  chatHistory: z.array(persistedChatMessageSchema),
  localAudioAssets: z.array(persistedLocalAudioAssetSchema).optional(),
})

export const roomSnapshotFileSchema = z.object({
  version: z.literal(ROOM_SNAPSHOT_VERSION),
  savedAt: z.number().finite().nonnegative(),
  rooms: z.array(persistedRoomRecordSchema),
})

export type PersistedRoomState = z.infer<typeof persistedRoomStateSchema>
export type PersistedRoomRecord = z.infer<typeof persistedRoomRecordSchema>
export type RoomSnapshotFile = z.infer<typeof roomSnapshotFileSchema>

/**
 * Strip transient per-session playback URLs & expiry tokens before persistence
 * so restored tracks always re-resolve fresh stream URLs on resume.
 */
export function stripEphemeralTrackFields(track: Track): Track {
  const {
    streamUrl: _streamUrl,
    fallbackStreamUrl: _fallbackStreamUrl,
    localAudioAccessExpiresAt: _expiresAt,
    ...rest
  } = track
  return {
    ...rest,
    artist: [...rest.artist],
    // Local cover URLs embed signed tokens that expire; clear them so
    // refreshLocalTrack / localAudioService re-issues fresh signed URLs.
    cover: rest.source === 'local' ? '' : rest.cover,
  }
}

export function serializeRoomRecord(
  room: RoomData,
  chatHistory: ChatMessage[],
  localAudioAssets: PersistedLocalAudioAsset[],
  estimatedCurrentTime: number,
): PersistedRoomRecord {
  const safeCurrentTime =
    room.currentTrack && Number.isFinite(estimatedCurrentTime) && estimatedCurrentTime > 0
      ? room.currentTrack.duration > 0
        ? Math.min(estimatedCurrentTime, room.currentTrack.duration)
        : estimatedCurrentTime
      : 0

  const trackLikes: Record<string, string[]> = {}
  for (const [trackId, userIds] of room.trackLikes) {
    if (userIds.size > 0) {
      trackLikes[trackId] = Array.from(userIds)
    }
  }

  const trimmedChat =
    chatHistory.length > LIMITS.CHAT_HISTORY_MAX
      ? chatHistory.slice(chatHistory.length - LIMITS.CHAT_HISTORY_MAX)
      : [...chatHistory]

  const trimmedHistory: PlayedTrack[] =
    room.playedHistory.length > LIMITS.PLAYED_HISTORY_MAX_SIZE
      ? room.playedHistory.slice(-LIMITS.PLAYED_HISTORY_MAX_SIZE)
      : room.playedHistory

  // If the room currently has online users, emptySince MUST be null in the snapshot
  // so restart recovery grants a fresh grace/TTL window from boot time.
  const emptySince = room.users.length > 0 ? null : (room.emptySince ?? Date.now())

  return {
    room: {
      id: room.id,
      name: room.name,
      password: room.password,
      creatorId: room.creatorId,
      hostId: room.hostId,
      adminUserIds: Array.from(room.adminUserIds),
      audioQuality: room.audioQuality as AudioQuality,
      queue: room.queue.map(stripEphemeralTrackFields),
      defaultQueue: room.defaultQueue.map((ref) => ({ ...ref, artist: [...ref.artist] })),
      currentTrack: room.currentTrack ? stripEphemeralTrackFields(room.currentTrack) : null,
      playState: {
        currentTime: safeCurrentTime,
      },
      playMode: room.playMode as PlayMode,
      autoRemovePlayed: room.autoRemovePlayed,
      songLikes: room.songLikes,
      roundRobin: room.autoRemovePlayed ? room.roundRobin : false,
      ...(room.lastPlayedRequester ? { lastPlayedRequester: room.lastPlayedRequester } : {}),
      ...(room.roundRobinOrder ? { roundRobinOrder: [...room.roundRobinOrder] } : {}),
      persistent: room.persistent,
      persistentTtlHours: Math.min(Math.max(0, room.persistentTtlHours), LIMITS.PERSISTENT_TTL_MAX_HOURS),
      emptySince,
      trackLikes,
      trackLikeTimestamps: Object.fromEntries(room.trackLikeTimestamps),
      voteThreshold: room.voteThreshold,
      maxQueueSize: Math.min(room.maxQueueSize, LIMITS.QUEUE_MAX_SIZE_MAX),
      playedHistory: trimmedHistory.map((entry) => ({
        track: stripEphemeralTrackFields(entry.track),
        playedAt: entry.playedAt,
        ...(entry.requestedBy ? { requestedBy: entry.requestedBy } : {}),
      })),
    },
    chatHistory: trimmedChat,
    localAudioAssets,
  }
}

export function deserializeRoomData(persisted: PersistedRoomState, bootNow: number): RoomData {
  const trackLikes = new Map<string, Set<string>>()
  for (const [trackId, userIds] of Object.entries(persisted.trackLikes)) {
    if (userIds.length > 0) {
      trackLikes.set(trackId, new Set(userIds))
    }
  }

  const trackLikeTimestamps = new Map<string, number>(Object.entries(persisted.trackLikeTimestamps))
  const currentTrack: Track | null = persisted.currentTrack ? stripEphemeralTrackFields(persisted.currentTrack) : null

  // Rooms that had online users when snapshotted become empty at bootNow so
  // server downtime does not consume their reconnect grace period / TTL.
  // Rooms that were already empty keep their original emptySince timestamp.
  const emptySince = persisted.emptySince === null ? bootNow : persisted.emptySince

  return {
    id: persisted.id,
    name: persisted.name,
    password: persisted.password,
    creatorId: persisted.creatorId,
    hostId: persisted.creatorId,
    adminUserIds: new Set(persisted.adminUserIds),
    audioQuality: persisted.audioQuality,
    users: [],
    queue: persisted.queue.map(stripEphemeralTrackFields),
    defaultQueue: persisted.defaultQueue.map((ref): DefaultQueueTrackRef => ({ ...ref, artist: [...ref.artist] })),
    currentTrack,
    playState: {
      isPlaying: false,
      currentTime: currentTrack ? persisted.playState.currentTime : 0,
      serverTimestamp: bootNow,
    },
    playMode: persisted.playMode,
    autoRemovePlayed: persisted.autoRemovePlayed,
    songLikes: persisted.songLikes,
    roundRobin: persisted.autoRemovePlayed ? persisted.roundRobin : false,
    ...(persisted.lastPlayedRequester ? { lastPlayedRequester: persisted.lastPlayedRequester } : {}),
    ...(persisted.roundRobinOrder ? { roundRobinOrder: [...persisted.roundRobinOrder] } : {}),
    persistent: persisted.persistent,
    persistentTtlHours: persisted.persistentTtlHours,
    emptySince,
    restoredPaused: currentTrack !== null,
    trackLikes,
    trackLikeTimestamps,
    voteThreshold: persisted.voteThreshold,
    maxQueueSize: Math.min(persisted.maxQueueSize, LIMITS.QUEUE_MAX_SIZE_MAX),
    playedHistory: persisted.playedHistory.map((entry) => ({
      track: stripEphemeralTrackFields(entry.track),
      playedAt: entry.playedAt,
      ...(entry.requestedBy ? { requestedBy: entry.requestedBy } : {}),
    })),
  }
}

/**
 * Remove any local-audio track references whose underlying asset did not survive
 * restart recovery. Returns true if any track/ref was removed.
 */
export function pruneMissingLocalTracks(room: RoomData, validAssetIds: ReadonlySet<string>): boolean {
  let mutated = false

  const removedQueueIds: string[] = []
  const nextQueue = room.queue.filter((track) => {
    if (track.source !== 'local') return true
    if (track.assetId && validAssetIds.has(track.assetId)) return true
    removedQueueIds.push(track.id)
    return false
  })
  if (removedQueueIds.length > 0) {
    mutated = true
    room.queue = nextQueue
    for (const trackId of removedQueueIds) {
      room.trackLikes.delete(trackId)
      room.trackLikeTimestamps.delete(trackId)
    }
  }

  const nextDefaultQueue = room.defaultQueue.filter((ref) => {
    if (ref.source !== 'local') return true
    return Boolean(ref.assetId && validAssetIds.has(ref.assetId))
  })
  if (nextDefaultQueue.length !== room.defaultQueue.length) {
    mutated = true
    room.defaultQueue = nextDefaultQueue
  }

  if (room.currentTrack?.source === 'local') {
    const assetId = room.currentTrack.assetId
    if (!assetId || !validAssetIds.has(assetId)) {
      mutated = true
      room.trackLikes.delete(room.currentTrack.id)
      room.trackLikeTimestamps.delete(room.currentTrack.id)
      room.currentTrack = null
      room.playState = {
        ...room.playState,
        isPlaying: false,
        currentTime: 0,
      }
      room.restoredPaused = false
    }
  }

  const nextHistory = room.playedHistory.filter((entry) => {
    if (entry.track.source !== 'local') return true
    return Boolean(entry.track.assetId && validAssetIds.has(entry.track.assetId))
  })
  if (nextHistory.length !== room.playedHistory.length) {
    mutated = true
    room.playedHistory = nextHistory
  }

  return mutated
}
