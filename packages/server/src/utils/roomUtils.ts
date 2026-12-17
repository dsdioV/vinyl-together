import { LIMITS, type RoomState } from '@music-together/shared'
import type { RoomData } from '../repositories/types.js'

/** 将内部 RoomData 转为客户端可见的 RoomState（不含密码明文） */
export function toPublicRoomState(data: RoomData): RoomState {
  return {
    id: data.id,
    name: data.name,
    creatorId: data.creatorId,
    hostId: data.hostId,
    hasPassword: data.password !== null,
    audioQuality: data.audioQuality,
    users: data.users,
    queue: data.queue,
    currentTrack: data.currentTrack,
    playState: data.playState,
    playMode: data.playMode,
    defaultQueue: data.defaultQueue,
    autoRemovePlayed: data.autoRemovePlayed,
    songLikes: data.songLikes,
    roundRobin: data.roundRobin,
    lastPlayedRequester: data.lastPlayedRequester,
    ...(data.roundRobinOrder ? { roundRobinOrder: [...data.roundRobinOrder] } : {}),
    trackLikeTimestamps: Object.fromEntries(data.trackLikeTimestamps),
    persistent: data.persistent,
    persistentTtlHours: data.persistentTtlHours,
    voteThreshold: data.voteThreshold,
    maxQueueSize: Math.min(data.maxQueueSize, LIMITS.QUEUE_MAX_SIZE_MAX),
    playedHistory: data.playedHistory,
    trackLikes: Object.fromEntries(
      Array.from(data.trackLikes.entries()).map(([trackId, userIds]) => [trackId, Array.from(userIds)]),
    ),
  }
}

/** 仅 owner 可见的完整房间状态（含密码明文，用于设置面板展示） */
export function toPublicRoomStateForOwner(data: RoomData): RoomState {
  return {
    ...toPublicRoomState(data),
    password: data.password ?? null,
  }
}

/** 普通成员可见的房间状态（不含 defaultQueue，节省带宽） */
export function toPublicRoomStateForMember(data: RoomData): RoomState {
  return {
    ...toPublicRoomState(data),
    defaultQueue: [],
  }
}
