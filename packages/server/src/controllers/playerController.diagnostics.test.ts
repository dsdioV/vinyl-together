import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EVENTS, type Track } from '@music-together/shared'
import type { TypedServer, TypedSocket } from '../middleware/types.js'
import { roomRepo } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

const playerServiceMocks = vi.hoisted(() => ({
  playTrackInRoom: vi.fn(),
  resumeTrack: vi.fn(),
  pauseTrack: vi.fn(),
  seekTrack: vi.fn(),
  playNextTrackInRoom: vi.fn(),
  playPrevTrackInRoom: vi.fn(),
  validateConductorReport: vi.fn(() => true),
  refreshCurrentTrackStreamUrl: vi.fn(),
}))

vi.mock('../utils/logger.js', () => ({
  logger: loggerMocks,
}))

vi.mock('../services/playerService.js', () => playerServiceMocks)

import { registerPlayerController } from './playerController.js'

function makeTrack(): Track {
  return {
    id: 'track-diag-1',
    title: 'Still Alive',
    artist: ['Lisa Miskovsky'],
    album: 'Mirror Edge',
    duration: 274,
    cover: '',
    source: 'tencent',
    sourceId: 'mid-1',
    urlId: 'mid-1',
    streamUrl: 'https://cdn.example.com/still-alive.mp3',
  }
}

function createRoom(roomId: string, userId: string, track: Track): RoomData {
  return {
    id: roomId,
    name: roomId,
    password: null,
    creatorId: userId,
    hostId: userId,
    adminUserIds: new Set(),
    audioQuality: 320,
    users: [{ id: userId, nickname: 'Voidsd', role: 'owner' }],
    queue: [track],
    defaultQueue: [],
    currentTrack: track,
    playState: { isPlaying: true, currentTime: 65, serverTimestamp: Date.now() },
    playMode: 'loop-all',
    autoRemovePlayed: true,
    songLikes: true,
    roundRobin: false,
    persistent: false,
    persistentTtlHours: 0,
    trackLikes: new Map(),
    trackLikeTimestamps: new Map(),
    voteThreshold: 0.67,
    maxQueueSize: 200,
    playedHistory: [],
  }
}

describe('playerController playback diagnostic logs', () => {
  const roomId = 'diag-room-1'
  const userId = 'user-1'
  const socketId = 'sock-diag-1'
  let handlers: Map<string, (this: TypedSocket, ...args: unknown[]) => Promise<void> | void>
  let emitMock: ReturnType<typeof vi.fn>
  let mockSocket: TypedSocket

  beforeEach(() => {
    handlers = new Map()
    emitMock = vi.fn()
    const room = createRoom(roomId, userId, makeTrack())
    roomRepo.set(roomId, room)
    roomRepo.setSocketMapping(socketId, roomId, userId)

    mockSocket = {
      id: socketId,
      on: vi.fn((event: string, cb: (this: TypedSocket, ...args: unknown[]) => Promise<void> | void) => {
        handlers.set(event, cb)
      }),
      emit: emitMock,
    } as unknown as TypedSocket

    const io = {
      to: vi.fn(() => ({ emit: vi.fn() })),
    } as unknown as TypedServer

    registerPlayerController(io, mockSocket)
  })

  afterEach(() => {
    roomRepo.deleteSocketMapping(socketId)
    roomRepo.delete(roomId)
    vi.clearAllMocks()
  })

  it('logs a structured warning for abnormal auto-skip reasons on PLAYER_NEXT', async () => {
    const handler = handlers.get(EVENTS.PLAYER_NEXT)
    expect(handler).toBeTypeOf('function')

    await handler?.call(mockSocket, { reason: 'stall_skip' })

    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('stall_skip'),
      expect.objectContaining({
        roomId,
        userId,
        isConductor: true,
        reason: 'stall_skip',
        trackId: 'track-diag-1',
        title: 'Still Alive',
        source: 'tencent',
      }),
    )
    expect(playerServiceMocks.playNextTrackInRoom).toHaveBeenCalledWith(
      expect.anything(),
      roomId,
      'loop-all',
      { reason: 'stall_skip' },
    )
  })

  it('logs info (not warn) for normal track_end or omitted reason on PLAYER_NEXT', async () => {
    const handler = handlers.get(EVENTS.PLAYER_NEXT)
    await handler?.call(mockSocket, { reason: 'track_end' })
    await handler?.call(mockSocket, undefined)

    expect(loggerMocks.warn).not.toHaveBeenCalled()
    expect(loggerMocks.info).toHaveBeenCalledTimes(2)
    expect(loggerMocks.info).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('track_end'),
      expect.objectContaining({ roomId, reason: 'track_end', trackId: 'track-diag-1' }),
    )
    expect(loggerMocks.info).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('unspecified'),
      expect.objectContaining({ roomId, reason: 'unspecified', trackId: 'track-diag-1' }),
    )
  })

  it('logs structured warning on PLAYER_SYNC_REQUEST with refreshStream and stays silent on plain sync', async () => {
    const handler = handlers.get(EVENTS.PLAYER_SYNC_REQUEST)
    expect(handler).toBeTypeOf('function')

    // Plain periodic sync must not emit diagnostic log noise
    await handler?.(undefined)
    expect(loggerMocks.info).not.toHaveBeenCalled()
    expect(loggerMocks.warn).not.toHaveBeenCalled()
    expect(playerServiceMocks.refreshCurrentTrackStreamUrl).not.toHaveBeenCalled()
    expect(emitMock).toHaveBeenCalledWith(
      EVENTS.PLAYER_SYNC_RESPONSE,
      expect.objectContaining({ isPlaying: true }),
    )

    // Recovery refreshStream must emit structured room-scoped warning and forward reason
    await handler?.({ refreshStream: true, reason: 'stall_reload' })
    expect(loggerMocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('stall_reload'),
      expect.objectContaining({
        roomId,
        userId,
        reason: 'stall_reload',
        trackId: 'track-diag-1',
        title: 'Still Alive',
        source: 'tencent',
      }),
    )
    expect(playerServiceMocks.refreshCurrentTrackStreamUrl).toHaveBeenCalledWith(roomId, {
      reason: 'stall_reload',
      requestedBy: userId,
    })
  })
})
