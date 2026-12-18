import {
  EVENTS,
  ERROR_CODE,
  defineAbilityFor,
  playerNextSchema,
  playerPlaySchema,
  playerSeekSchema,
  playerSetModeSchema,
  playerSyncRequestSchema,
  playerSyncSchema,
} from '@music-together/shared'
import type { TypedServer, TypedSocket } from '../middleware/types.js'
import { createWithPermission } from '../middleware/withControl.js'
import { createWithRoom } from '../middleware/withRoom.js'
import { checkSocketRateLimit } from '../middleware/socketRateLimiter.js'
import { roomRepo } from '../repositories/roomRepository.js'
import * as playerService from '../services/playerService.js'
import { notifyRoomStateDirty } from '../services/roomPersistenceNotifier.js'
import * as roomService from '../services/roomService.js'
import { estimateCurrentTime } from '../services/syncService.js'
import { logger } from '../utils/logger.js'

export function registerPlayerController(io: TypedServer, socket: TypedSocket) {
  const withPermission = createWithPermission(io)

  socket.on(
    EVENTS.PLAYER_PLAY,
    withPermission('play', 'Player', async (ctx, raw) => {
      if (!(await checkSocketRateLimit(ctx.socket))) return

      const parsed = playerPlaySchema.safeParse(raw === undefined ? {} : raw)
      if (!parsed.success) {
        ctx.socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '无效的播放请求' })
        return
      }

      const trackId = 'track' in parsed.data ? parsed.data.track.id : parsed.data.trackId
      const track = trackId
        ? ctx.room.queue.find((candidate) => candidate.id === trackId)
        : (ctx.room.currentTrack ?? ctx.room.queue[0])

      if (trackId && !track) {
        ctx.socket.emit(EVENTS.ROOM_ERROR, { code: ERROR_CODE.INVALID_DATA, message: '歌曲不在播放列表中' })
        return
      }
      if (!track) return

      // Resume: same track already loaded (including a restored paused track whose
      // ephemeral streamUrl was stripped on restart) → keep saved position
      if (!trackId && ctx.room.currentTrack?.id === track.id) {
        await playerService.resumeTrack(ctx.io, ctx.roomId, ctx.socket)
        return
      }

      await playerService.playTrackInRoom(ctx.io, ctx.roomId, track)
    }),
  )

  socket.on(
    EVENTS.PLAYER_PAUSE,
    withPermission('pause', 'Player', (ctx) => {
      playerService.pauseTrack(ctx.io, ctx.roomId, ctx.socket)
    }),
  )

  socket.on(
    EVENTS.PLAYER_SEEK,
    withPermission('seek', 'Player', (ctx, data) => {
      const parsed = playerSeekSchema.safeParse(data)
      if (!parsed.success) return
      playerService.seekTrack(ctx.io, ctx.roomId, parsed.data.currentTime, ctx.socket)
    }),
  )

  // Conductor (hostId) auto-next bypasses CASL — system behavior, not manual user action.
  // Non-conductor manual next still requires CASL permission check.
  const withRoom = createWithRoom(io)
  socket.on(
    EVENTS.PLAYER_NEXT,
    withRoom(async (ctx, raw) => {
      const isConductor = ctx.user.id === ctx.room.hostId
      if (!isConductor) {
        const ability = defineAbilityFor(ctx.user.role)
        if (!ability.can('next', 'Player')) {
          ctx.socket.emit(EVENTS.ROOM_ERROR, {
            code: ERROR_CODE.NO_PERMISSION,
            message: '你没有权限执行此操作',
          })
          return
        }
      }
      const parsed = playerNextSchema.safeParse(raw)
      const reason = parsed.success ? (parsed.data?.reason ?? 'unspecified') : 'unspecified'
      const current = ctx.room.currentTrack
      const positionSec = Number(estimateCurrentTime(ctx.roomId).toFixed(1))
      const logContext = {
        roomId: ctx.roomId,
        userId: ctx.user.id,
        isConductor,
        reason,
        trackId: current?.id,
        title: current?.title,
        source: current?.source,
        positionSec,
      }
      if (reason === 'stall_skip' || reason === 'load_error' || reason === 'unlock_timeout') {
        logger.warn(`Playback auto-skip (${reason}) for "${current?.title ?? 'none'}" in room ${ctx.roomId}`, logContext)
      } else {
        logger.info(`Playback next (${reason}) for "${current?.title ?? 'none'}" in room ${ctx.roomId}`, logContext)
      }
      await playerService.playNextTrackInRoom(ctx.io, ctx.roomId, ctx.room.playMode, { reason })
    }),
  )

  socket.on(
    EVENTS.PLAYER_PREV,
    withPermission('prev', 'Player', async (ctx) => {
      const current = ctx.room.currentTrack
      logger.info(`Playback prev for "${current?.title ?? 'none'}" in room ${ctx.roomId}`, {
        roomId: ctx.roomId,
        userId: ctx.user.id,
        trackId: current?.id,
        title: current?.title,
        source: current?.source,
        positionSec: Number(estimateCurrentTime(ctx.roomId).toFixed(1)),
      })
      await playerService.playPrevTrackInRoom(ctx.io, ctx.roomId)
    }),
  )

  socket.on(
    EVENTS.PLAYER_SET_MODE,
    withPermission('set-mode', 'Player', (ctx, data) => {
      const parsed = playerSetModeSchema.safeParse(data)
      if (!parsed.success) return
      ctx.room.playMode = parsed.data.mode
      notifyRoomStateDirty()
      // Broadcast updated room state so all clients see the new play mode
      ctx.io.to(ctx.roomId).emit(EVENTS.ROOM_STATE, roomService.toPublicRoomState(ctx.room))
      logger.info(`Play mode set to ${parsed.data.mode}`, {
        roomId: ctx.roomId,
      })
    }),
  )

  // ---------------------------------------------------------------------------
  // NTP clock synchronisation – reply instantly with server time
  // ---------------------------------------------------------------------------
  socket.on(EVENTS.NTP_PING, (data) => {
    try {
      // Store client-reported RTT for adaptive scheduling delay
      if (data?.lastRttMs != null && data.lastRttMs > 0 && data.lastRttMs <= 10_000) {
        roomRepo.setSocketRTT(socket.id, data.lastRttMs)
      }

      socket.emit(EVENTS.NTP_PONG, {
        clientPingId: data?.clientPingId ?? 0,
        serverTime: Date.now(),
      })
    } catch (err) {
      logger.error('NTP_PING handler error', err, { socketId: socket.id })
    }
  })

  // Conductor reports real playback position (keeps server-side playState accurate
  // for mid-song joiners and reconnection recovery — no forwarding to clients)
  socket.on(EVENTS.PLAYER_SYNC, (raw) => {
    try {
      const parsed = playerSyncSchema.safeParse(raw)
      if (!parsed.success) return
      const { currentTime } = parsed.data

      const mapping = roomRepo.getSocketMapping(socket.id)
      if (!mapping) return
      const room = roomRepo.get(mapping.roomId)
      if (!room) return
      // Only accept reports from the conductor
      if (room.hostId !== mapping.userId) return

      // Reject stale reports from a sleeping conductor: if the reported position is
      // far behind the server's estimate, the conductor likely just woke from sleep
      // and hasn't drift-corrected yet.  Accepting this would poison the server
      // state and cause all other clients to seek backwards.
      if (room.playState.isPlaying) {
        const estimated = estimateCurrentTime(mapping.roomId)
        if (!playerService.validateConductorReport(mapping.roomId, currentTime, estimated)) {
          logger.warn(`Rejected stale conductor sync report in room ${mapping.roomId}`, {
            roomId: mapping.roomId,
            userId: mapping.userId,
            trackId: room.currentTrack?.id,
            title: room.currentTrack?.title,
            reportedSec: Number(currentTime.toFixed(1)),
            estimatedSec: Number(estimated.toFixed(1)),
            driftSec: Number((estimated - currentTime).toFixed(1)),
          })
          return
        }
      }

      // Prefer hostServerTime (NTP-calibrated) to eliminate Host→Server
      // one-way network delay (~RTT/2) from estimateCurrentTime.
      // Fall back to Date.now() if missing or unreasonably far from server clock.
      const serverNow = Date.now()
      const timestamp =
        parsed.data.hostServerTime && Math.abs(parsed.data.hostServerTime - serverNow) < 10_000
          ? parsed.data.hostServerTime
          : serverNow
      room.playState = {
        ...room.playState,
        currentTime,
        serverTimestamp: timestamp,
      }
    } catch (err) {
      // Sync is best-effort; log but don't emit error to avoid noise
      logger.error('PLAYER_SYNC handler error', err, { socketId: socket.id })
    }
  })

  socket.on(EVENTS.PLAYER_SYNC_REQUEST, async (raw) => {
    try {
      const mapping = roomRepo.getSocketMapping(socket.id)
      if (!mapping) return
      const room = roomRepo.get(mapping.roomId)
      if (!room) return

      const parsed = playerSyncRequestSchema.safeParse(raw)
      if (parsed.success && parsed.data?.refreshStream && room.currentTrack) {
        const reason = parsed.data.reason ?? 'unspecified'
        logger.warn(`Playback stream refresh requested (${reason}) for "${room.currentTrack.title}" in room ${mapping.roomId}`, {
          roomId: mapping.roomId,
          userId: mapping.userId,
          reason,
          trackId: room.currentTrack.id,
          title: room.currentTrack.title,
          source: room.currentTrack.source,
          isPlaying: room.playState.isPlaying,
          positionSec: Number(estimateCurrentTime(mapping.roomId).toFixed(1)),
        })
        await playerService.refreshCurrentTrackStreamUrl(mapping.roomId, {
          reason,
          requestedBy: mapping.userId,
        })
      }

      const latestRoom = roomRepo.get(mapping.roomId)
      if (!latestRoom) return

      socket.emit(EVENTS.PLAYER_SYNC_RESPONSE, {
        currentTime: estimateCurrentTime(mapping.roomId),
        isPlaying: latestRoom.playState.isPlaying,
        serverTimestamp: Date.now(),
        // 客户端用它对账：弱网/后台冻结时可能漏收 PLAYER_PLAY，只靠位置校正无法发现"曲目错了"
        track: latestRoom.currentTrack,
      })
    } catch (err) {
      logger.error('PLAYER_SYNC_REQUEST handler error', err, {
        socketId: socket.id,
      })
    }
  })
}
