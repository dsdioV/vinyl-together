import {
  EVENTS,
  ERROR_CODE,
  queueAddBatchSchema,
  queueAddSchema,
  queueInsertAfterCurrentSchema,
  queueRemoveSchema,
  queueReorderSchema,
  defaultQueueAddSchema,
  defaultQueueAddRefsSchema,
  defaultQueueImportRefSchema,
  defaultQueueRemoveSchema,
  queueLikeSchema,
  queueUnlikeSchema,
  LIMITS,
} from '@music-together/shared'
import type { DefaultQueueDelta, DefaultQueueTrackRef, QueueTrackInput, Track } from '@music-together/shared'
import type { TypedServer, TypedSocket } from '../middleware/types.js'
import { createWithPermission } from '../middleware/withControl.js'
import { createWithRoom } from '../middleware/withRoom.js'
import { checkSocketRateLimit } from '../middleware/socketRateLimiter.js'
import * as chatService from '../services/chatService.js'
import * as playerService from '../services/playerService.js'
import * as queueService from '../services/queueService.js'
import { notifyRoomStateDirty } from '../services/roomPersistenceNotifier.js'
import { localAudioService } from '../services/localAudioService.js'
import { roomRepo } from '../repositories/roomRepository.js'
import { toDefaultQueueRef } from '../utils/defaultQueueRef.js'
import { musicProvider } from '../services/musicProvider.js'
import { logger } from '../utils/logger.js'

export function registerQueueController(io: TypedServer, socket: TypedSocket) {
  const withPermission = createWithPermission(io)

  /**
   * Resolve a client queue payload to a server-owned Track.  Local tracks are
   * references only; metadata and signed URLs must come from the room-local
   * asset registry so a client cannot inject an arbitrary stream URL.
   */
  function canonicalizeTrack(input: QueueTrackInput, roomId: string, nickname: string): Track | null {
    if (input.source === 'local') {
      return localAudioService.buildTrack(roomId, input.assetId, nickname)
    }
    return { ...input, requestedBy: nickname }
  }

  function reportMissingLocalTrack(target: TypedSocket): void {
    target.emit(EVENTS.ROOM_ERROR, {
      code: ERROR_CODE.LOCAL_AUDIO_NOT_FOUND,
      message: '本地音频不存在或仍在处理中',
    })
  }

  /** 广播默认播放列表增量（仅 owner/admin 持有默认列表状态，成员不接收）。 */
  function broadcastDefaultQueueDelta(roomId: string, delta: DefaultQueueDelta) {
    const adminSids: string[] = []
    const room = roomRepo.get(roomId)
    if (!room) return
    for (const user of room.users) {
      const sid = roomRepo.getSocketIdForUser(roomId, user.id)
      if (!sid) continue
      if (user.role === 'owner' || user.role === 'admin') adminSids.push(sid)
    }
    if (adminSids.length > 0) {
      io.to(adminSids).emit(EVENTS.DEFAULT_QUEUE_DELTA, delta)
    }
  }

  socket.on(
    EVENTS.QUEUE_ADD,
    withPermission('add', 'Queue', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return
      const parsed = queueAddSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的歌曲数据' })
        return
      }
      const track = canonicalizeTrack(parsed.data.track, ctx.roomId, ctx.user.nickname)
      if (!track) {
        reportMissingLocalTrack(socket)
        return
      }

      const added = queueService.addTrack(ctx.roomId, track)
      if (!added) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.QUEUE_FULL, message: '播放队列已满' })
        return
      }
      io.to(ctx.roomId).emit(EVENTS.QUEUE_UPDATED, {
        type: 'insert',
        tracks: [track],
        atIndex: ctx.room.queue.length - 1,
      })

      // System message
      const msg = chatService.createSystemMessage(ctx.roomId, `${ctx.user.nickname} 点了一首「${track.title}」`)
      io.to(ctx.roomId).emit(EVENTS.CHAT_MESSAGE, msg)

      // If nothing was playing, auto-play this track.
      // Uses autoPlayIfEmpty which re-checks room.currentTrack inside the
      // per-room mutex, preventing concurrent QUEUE_ADD handlers from both
      // triggering playback.
      await playerService.autoPlayIfEmpty(io, ctx.roomId, track)

      logger.info(`Track added: ${track.title}`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.QUEUE_INSERT_AFTER_CURRENT,
    withPermission('add', 'Queue', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return
      const parsed = queueInsertAfterCurrentSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的歌曲数据' })
        return
      }
      const track = canonicalizeTrack(parsed.data.track, ctx.roomId, ctx.user.nickname)
      if (!track) {
        reportMissingLocalTrack(socket)
        return
      }

      const insertIndex = queueService.insertAfterCurrent(ctx.roomId, track)
      if (insertIndex < 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.QUEUE_FULL, message: '播放队列已满' })
        return
      }
      io.to(ctx.roomId).emit(EVENTS.QUEUE_UPDATED, { type: 'insert', tracks: [track], atIndex: insertIndex })

      // System message
      const msg = chatService.createSystemMessage(ctx.roomId, `${ctx.user.nickname} 置顶了一首「${track.title}」`)
      io.to(ctx.roomId).emit(EVENTS.CHAT_MESSAGE, msg)

      // If nothing was playing, auto-play this track.
      await playerService.autoPlayIfEmpty(io, ctx.roomId, track)

      logger.info(`Track inserted after current: ${track.title}`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.QUEUE_ADD_BATCH,
    withPermission('add', 'Queue', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return

      const rawTracks: unknown[] = Array.isArray(raw?.tracks) ? raw.tracks : []
      const playlistNameResult = queueAddBatchSchema.shape.playlistName.safeParse(raw?.playlistName)
      if (!playlistNameResult.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的歌单名称' })
        return
      }
      const playlistName = playlistNameResult.data

      if (rawTracks.length === 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '歌曲列表为空' })
        return
      }
      if (rawTracks.length > LIMITS.QUEUE_BATCH_MAX_SIZE) {
        socket.emit(EVENTS.ROOM_ERROR, {
          code: ERROR_CODE.INVALID_DATA,
          message: `单次最多添加 ${LIMITS.QUEUE_BATCH_MAX_SIZE} 首歌曲`,
        })
        return
      }

      // Per-track validation: skip individual invalid tracks instead of rejecting the batch
      const validTracks: Track[] = []
      let skipped = 0
      for (const t of rawTracks) {
        const check = queueAddSchema.safeParse({ track: t })
        if (check.success) {
          const canonical = canonicalizeTrack(check.data.track, ctx.roomId, ctx.user.nickname)
          if (canonical) validTracks.push(canonical)
          else skipped++
        } else {
          skipped++
          const issues = check.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).slice(0, 3)
          logger.warn('QUEUE_ADD_BATCH: skipping invalid track', {
            title: (t as any)?.title,
            sourceId: (t as any)?.sourceId,
            issues,
          })
        }
      }

      if (validTracks.length === 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的歌曲数据' })
        return
      }

      if (skipped > 0) {
        logger.warn(`QUEUE_ADD_BATCH: ${skipped}/${rawTracks.length} tracks skipped due to validation`, {
          roomId: ctx.roomId,
        })
      }

      const tracks = validTracks

      const addedCount = queueService.addBatchTracks(ctx.roomId, tracks)
      if (addedCount === 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.QUEUE_FULL, message: '播放队列已满' })
        return
      }
      const addedTracks = tracks.slice(0, addedCount)
      io.to(ctx.roomId).emit(EVENTS.QUEUE_UPDATED, {
        type: 'insert',
        tracks: addedTracks,
        atIndex: ctx.room.queue.length - addedCount,
      })

      const label = playlistName ? `歌单「${playlistName}」` : '歌单'
      const msg = chatService.createSystemMessage(
        ctx.roomId,
        `${ctx.user.nickname} 从${label}导入了 ${addedCount} 首歌`,
      )
      io.to(ctx.roomId).emit(EVENTS.CHAT_MESSAGE, msg)

      // Auto-play first added track if nothing is playing
      if (addedCount > 0) {
        await playerService.autoPlayIfEmpty(io, ctx.roomId, tracks[0])
      }

      logger.info(`Batch added ${addedCount} tracks from playlist`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.QUEUE_REMOVE,
    withPermission('remove', 'Queue', async (ctx, raw) => {
      const parsed = queueRemoveSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的移除请求' })
        return
      }
      const { trackId } = parsed.data
      const isCurrentTrack = ctx.room.currentTrack?.id === trackId

      queueService.removeTrack(ctx.roomId, trackId)
      io.to(ctx.roomId).emit(EVENTS.QUEUE_UPDATED, { type: 'remove', trackIds: [trackId] })

      // If the removed track was currently playing, skip to next or stop.
      // skipDebounce: removing current track must always advance, regardless
      // of how recently the last NEXT was triggered.
      if (isCurrentTrack) {
        await playerService.playNextTrackInRoom(io, ctx.roomId, ctx.room.playMode, { skipDebounce: true })
      }

      logger.info(`Track removed`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.QUEUE_REORDER,
    withPermission('reorder', 'Queue', (ctx, raw) => {
      const parsed = queueReorderSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的排序数据' })
        return
      }
      const { trackIds } = parsed.data
      queueService.reorderTracks(ctx.roomId, trackIds)
      io.to(ctx.roomId).emit(EVENTS.QUEUE_UPDATED, { type: 'reorder', trackIds })
      logger.info(`Queue reordered`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.QUEUE_CLEAR,
    withPermission('remove', 'Queue', async (ctx) => {
      queueService.clearQueue(ctx.roomId)
      io.to(ctx.roomId).emit(EVENTS.QUEUE_UPDATED, { type: 'clear' })

      // Stop playback via mutex-protected variant to prevent races with
      // concurrent autoPlayIfEmpty from a simultaneous QUEUE_ADD.
      await playerService.stopPlaybackSafe(io, ctx.roomId)

      // 主队列清空后，若配置了默认播放列表则随机取一首接续播放
      await playerService.playFromDefaultQueue(io, ctx.roomId)

      logger.info(`Queue cleared`, { roomId: ctx.roomId })
    }),
  )

  // -----------------------------------------------------------------------
  // Default queue (default playlist pool) — owner/admin only
  // -----------------------------------------------------------------------

  socket.on(
    EVENTS.DEFAULT_QUEUE_ADD,
    withPermission('add', 'DefaultQueue', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return
      const parsed = defaultQueueAddSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的歌曲数据' })
        return
      }
      if (ctx.room.defaultQueue.length >= LIMITS.DEFAULT_QUEUE_MAX_SIZE) {
        socket.emit(EVENTS.ROOM_ERROR, {
          code: ERROR_CODE.QUEUE_FULL,
          message: '默认播放列表已满',
        })
        return
      }
      const track = canonicalizeTrack(parsed.data.track, ctx.roomId, ctx.user.nickname)
      if (!track) {
        reportMissingLocalTrack(socket)
        return
      }

      const ref = toDefaultQueueRef(track)
      ctx.room.defaultQueue.push(ref)
      notifyRoomStateDirty()
      broadcastDefaultQueueDelta(ctx.roomId, { type: 'add', tracks: [ref] })

      const msg = chatService.createSystemMessage(
        ctx.roomId,
        `${ctx.user.nickname} 将「${track.title}」加入了默认播放列表`,
      )
      io.to(ctx.roomId).emit(EVENTS.CHAT_MESSAGE, msg)

      logger.info(`Default queue add: ${track.title}`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.DEFAULT_QUEUE_ADD_BATCH,
    withPermission('add', 'DefaultQueue', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return
      const rawTracks: unknown[] = Array.isArray(raw?.tracks) ? raw.tracks : []

      if (rawTracks.length === 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '歌曲列表为空' })
        return
      }
      if (rawTracks.length > LIMITS.QUEUE_BATCH_MAX_SIZE) {
        socket.emit(EVENTS.ROOM_ERROR, {
          code: ERROR_CODE.INVALID_DATA,
          message: `单次最多添加 ${LIMITS.QUEUE_BATCH_MAX_SIZE} 首歌曲`,
        })
        return
      }

      const remainingCapacity = LIMITS.DEFAULT_QUEUE_MAX_SIZE - ctx.room.defaultQueue.length
      if (remainingCapacity <= 0) {
        socket.emit(EVENTS.ROOM_ERROR, {
          code: ERROR_CODE.QUEUE_FULL,
          message: '默认播放列表已满',
        })
        return
      }

      // Per-track validation: skip individual invalid tracks instead of rejecting the batch
      const validTracks: Track[] = []
      let skipped = 0
      for (const t of rawTracks) {
        const check = queueAddSchema.safeParse({ track: t })
        if (check.success) {
          const canonical = canonicalizeTrack(check.data.track, ctx.roomId, ctx.user.nickname)
          if (canonical) validTracks.push(canonical)
          else skipped++
        } else {
          skipped++
          const issues = check.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).slice(0, 3)
          logger.warn('DEFAULT_QUEUE_ADD_BATCH: skipping invalid track', {
            title: (t as any)?.title,
            sourceId: (t as any)?.sourceId,
            issues,
          })
        }
      }

      if (validTracks.length === 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的歌曲数据' })
        return
      }

      if (skipped > 0) {
        logger.warn(`DEFAULT_QUEUE_ADD_BATCH: ${skipped}/${rawTracks.length} tracks skipped due to validation`, {
          roomId: ctx.roomId,
        })
      }

      const tracks = validTracks.slice(0, remainingCapacity)
      const refs = tracks.map(toDefaultQueueRef)

      ctx.room.defaultQueue.push(...refs)
      notifyRoomStateDirty()
      broadcastDefaultQueueDelta(ctx.roomId, { type: 'add', tracks: refs })

      const msg = chatService.createSystemMessage(
        ctx.roomId,
        `${ctx.user.nickname} 添加了 ${tracks.length} 首歌到默认播放列表`,
      )
      io.to(ctx.roomId).emit(EVENTS.CHAT_MESSAGE, msg)

      logger.info(`Default queue batch add: ${tracks.length} tracks`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.DEFAULT_QUEUE_ADD_REFS,
    withPermission('add', 'DefaultQueue', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return
      const rawRefs: unknown[] = Array.isArray(raw?.refs) ? raw.refs : []

      if (rawRefs.length === 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '歌曲列表为空' })
        return
      }
      if (rawRefs.length > LIMITS.QUEUE_BATCH_MAX_SIZE) {
        socket.emit(EVENTS.ROOM_ERROR, {
          code: ERROR_CODE.INVALID_DATA,
          message: `单次最多添加 ${LIMITS.QUEUE_BATCH_MAX_SIZE} 首歌曲`,
        })
        return
      }

      const remainingCapacity = LIMITS.DEFAULT_QUEUE_MAX_SIZE - ctx.room.defaultQueue.length
      if (remainingCapacity <= 0) {
        socket.emit(EVENTS.ROOM_ERROR, {
          code: ERROR_CODE.QUEUE_FULL,
          message: '默认播放列表已满',
        })
        return
      }

      // Per-ref validation: skip individual invalid refs instead of rejecting the batch
      let skipped = 0
      const validRefs: DefaultQueueTrackRef[] = []
      for (const ref of rawRefs) {
        const check = defaultQueueImportRefSchema.safeParse(ref)
        if (check.success) validRefs.push(check.data)
        else skipped++
      }
      if (validRefs.length === 0) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的歌曲数据' })
        return
      }
      if (skipped > 0) {
        logger.warn(`DEFAULT_QUEUE_ADD_REFS: ${skipped}/${rawRefs.length} refs skipped due to validation`, {
          roomId: ctx.roomId,
        })
      }

      // 幂等导入：与现有条目按 id 与 source:sourceId 双重判重（批内同样生效）。
      // ref.id 沿用存档中的稳定 ID，重复导入同一份存档时整批 no-op。
      const existingIds = new Set(ctx.room.defaultQueue.map((ref) => ref.id))
      const existingKeys = new Set(ctx.room.defaultQueue.map((ref) => `${ref.source}:${ref.sourceId}`))
      const accepted: DefaultQueueTrackRef[] = []
      let duplicates = 0
      for (const ref of validRefs) {
        if (existingIds.has(ref.id) || existingKeys.has(`${ref.source}:${ref.sourceId}`)) {
          duplicates++
          continue
        }
        if (accepted.length >= remainingCapacity) break
        existingIds.add(ref.id)
        existingKeys.add(`${ref.source}:${ref.sourceId}`)
        accepted.push(ref)
      }
      if (accepted.length === 0) {
        logger.info(`DEFAULT_QUEUE_ADD_REFS: all ${validRefs.length} refs duplicated, nothing to add`, {
          roomId: ctx.roomId,
        })
        return
      }

      ctx.room.defaultQueue.push(...accepted)
      // 存档恢复发生在容器启动/registry 清空之后。把引用携带的可信（schema 已校验）
      // mediaMid 写回注册表，让随后解析默认列表条目时无需再次依赖进程内缓存。
      musicProvider.registerRefMediaMids(accepted)
      notifyRoomStateDirty()
      broadcastDefaultQueueDelta(ctx.roomId, { type: 'add', tracks: accepted })

      const msg = chatService.createSystemMessage(
        ctx.roomId,
        duplicates > 0
          ? `${ctx.user.nickname} 恢复了 ${accepted.length} 首歌到默认播放列表（跳过 ${duplicates} 首重复）`
          : `${ctx.user.nickname} 恢复了 ${accepted.length} 首歌到默认播放列表`,
      )
      io.to(ctx.roomId).emit(EVENTS.CHAT_MESSAGE, msg)

      logger.info(`Default queue add refs: ${accepted.length} refs (${duplicates} duplicates)`, {
        roomId: ctx.roomId,
      })
    }),
  )

  socket.on(
    EVENTS.DEFAULT_QUEUE_REMOVE,
    withPermission('remove', 'DefaultQueue', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return
      const parsed = defaultQueueRemoveSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的移除请求' })
        return
      }
      const { trackId } = parsed.data

      const prevLength = ctx.room.defaultQueue.length
      ctx.room.defaultQueue = ctx.room.defaultQueue.filter((t) => t.id !== trackId)
      if (ctx.room.defaultQueue.length !== prevLength) notifyRoomStateDirty()
      broadcastDefaultQueueDelta(ctx.roomId, { type: 'remove', trackIds: [trackId] })

      logger.info(`Default queue remove`, { roomId: ctx.roomId })
    }),
  )

  // -----------------------------------------------------------------------
  // Song likes — anyone in the room can like/unlike tracks
  // -----------------------------------------------------------------------

  socket.on(
    EVENTS.QUEUE_LIKE,
    createWithRoom(io)(async (ctx, raw) => {
      const parsed = queueLikeSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的点赞请求' })
        return
      }
      const { trackId } = parsed.data

      // Track must exist in queue or be currently playing
      const inQueue = ctx.room.queue.some((t) => t.id === trackId)
      const isCurrent = ctx.room.currentTrack?.id === trackId
      if (!inQueue && !isCurrent) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '歌曲不在播放列表中' })
        return
      }

      // Get or create the like set for this track
      let likeSet = ctx.room.trackLikes.get(trackId)
      if (!likeSet) {
        likeSet = new Set()
        ctx.room.trackLikes.set(trackId, likeSet)
      }

      // Already liked — no-op (idempotent)
      if (likeSet.has(ctx.user.id)) return

      likeSet.add(ctx.user.id)
      // 记录最早点赞时间：已有点赞的曲目保留首个时间戳，仅取消到无人点赞后才清空
      if (!ctx.room.trackLikeTimestamps.has(trackId)) {
        ctx.room.trackLikeTimestamps.set(trackId, Date.now())
      }
      notifyRoomStateDirty()

      // Broadcast updated likes to all room members
      _broadcastLikes(io, ctx.roomId, ctx.room)

      logger.info(`Track liked: ${trackId} by ${ctx.user.nickname}`, { roomId: ctx.roomId })
    }),
  )

  socket.on(
    EVENTS.QUEUE_UNLIKE,
    createWithRoom(io)(async (ctx, raw) => {
      const parsed = queueUnlikeSchema.safeParse(raw)
      if (!parsed.success) {
        socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的取消点赞请求' })
        return
      }
      const { trackId } = parsed.data

      const likeSet = ctx.room.trackLikes.get(trackId)
      if (!likeSet || !likeSet.has(ctx.user.id)) return // Not liked — no-op

      likeSet.delete(ctx.user.id)

      // Clean up empty sets
      if (likeSet.size === 0) {
        ctx.room.trackLikes.delete(trackId)
        ctx.room.trackLikeTimestamps.delete(trackId)
      }
      notifyRoomStateDirty()

      // Broadcast updated likes
      _broadcastLikes(io, ctx.roomId, ctx.room)

      logger.info(`Track unliked: ${trackId} by ${ctx.user.nickname}`, { roomId: ctx.roomId })
    }),
  )
}

/** Serialize trackLikes / trackLikeTimestamps Maps → Records and broadcast to the room */
function _broadcastLikes(
  io: TypedServer,
  roomId: string,
  room: { trackLikes: Map<string, Set<string>>; trackLikeTimestamps: Map<string, number> },
): void {
  const trackLikes: Record<string, string[]> = {}
  for (const [trackId, userIds] of room.trackLikes) {
    trackLikes[trackId] = Array.from(userIds)
  }
  io.to(roomId).emit(EVENTS.QUEUE_LIKES_UPDATED, {
    trackLikes,
    trackLikeTimestamps: Object.fromEntries(room.trackLikeTimestamps),
  })
}
