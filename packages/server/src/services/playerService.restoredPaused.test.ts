import { afterEach, describe, expect, it, vi } from 'vitest'
import { EVENTS, type Track } from '@music-together/shared'
import type { TypedServer, TypedSocket } from '../middleware/types.js'
import { roomRepo } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'

const localAudioMocks = vi.hoisted(() => ({
  refreshTrack: vi.fn(),
}))

const musicProviderMocks = vi.hoisted(() => ({
  getStreamUrlResult: vi.fn(),
  getCover: vi.fn(),
}))

vi.mock('./localAudioService.js', () => ({
  localAudioService: localAudioMocks,
}))

vi.mock('./musicProvider.js', () => ({
  musicProvider: musicProviderMocks,
}))

vi.mock('./roomLifecycleService.js', () => ({
  broadcastRoomList: vi.fn(),
}))

import { cleanupRoom, resumeTrack, syncPlaybackToSocket } from './playerService.js'

const roomIds: string[] = []

function onlineTrack(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `Track ${id}`,
    artist: ['Artist'],
    album: 'Album',
    duration: 210,
    cover: 'https://example.com/cover.jpg',
    source: 'netease',
    sourceId: `sid-${id}`,
    urlId: `uid-${id}`,
    ...overrides,
  }
}

function mountRestoredRoom(currentTrack: Track | null, queue: Track[], currentTime = 72.5): RoomData {
  const roomId = `restored-room-${roomIds.length + 1}`
  const owner = { id: 'owner-1', nickname: 'Alice', role: 'owner' as const }
  const room: RoomData = {
    id: roomId,
    name: 'Restored Room',
    password: null,
    creatorId: owner.id,
    hostId: owner.id,
    adminUserIds: new Set(),
    audioQuality: 320,
    users: [owner],
    queue,
    defaultQueue: [],
    currentTrack,
    playState: {
      isPlaying: false,
      currentTime,
      serverTimestamp: Date.now(),
    },
    playMode: 'loop-all',
    autoRemovePlayed: true,
    songLikes: true,
    roundRobin: false,
    persistent: true,
    persistentTtlHours: 0,
    emptySince: null,
    restoredPaused: currentTrack !== null,
    trackLikes: new Map(),
    trackLikeTimestamps: new Map(),
    voteThreshold: 0.67,
    maxQueueSize: 200,
    playedHistory: [],
  }
  roomRepo.set(roomId, room)
  roomIds.push(roomId)
  return room
}

afterEach(() => {
  localAudioMocks.refreshTrack.mockReset()
  musicProviderMocks.getStreamUrlResult.mockReset()
  musicProviderMocks.getCover.mockReset()
  for (const roomId of roomIds.splice(0)) {
    cleanupRoom(roomId)
    roomRepo.delete(roomId)
  }
})

describe('playerService restored paused playback', () => {
  it('keeps a restored paused online track paused on rejoin without auto-playing queue[0]', async () => {
    const firstInQueue = onlineTrack('q-first')
    const restoredCurrent = onlineTrack('restored-current', { streamUrl: undefined })
    const room = mountRestoredRoom(restoredCurrent, [firstInQueue, restoredCurrent], 72.5)

    const roomEmit = vi.fn()
    const socketEmit = vi.fn()
    const io = { to: vi.fn(() => ({ emit: roomEmit })) } as unknown as TypedServer
    const socket = { id: 'sock-1', emit: socketEmit } as unknown as TypedSocket

    await syncPlaybackToSocket(io, socket, room.id, room)

    expect(musicProviderMocks.getStreamUrlResult).not.toHaveBeenCalled()
    expect(room.currentTrack?.id).toBe('restored-current')
    expect(room.playState.isPlaying).toBe(false)
    expect(room.playState.currentTime).toBe(72.5)
    expect(room.restoredPaused).toBe(true)
    expect(socketEmit).not.toHaveBeenCalled()
    expect(roomEmit).not.toHaveBeenCalled()
  })

  it('emits paused state for a restored paused local track instead of auto-resuming', async () => {
    const localCurrent: Track = {
      id: 'local-1',
      title: 'Local Song',
      artist: ['Alice'],
      album: 'Local',
      duration: 180,
      cover: '',
      source: 'local',
      sourceId: 'asset-1',
      urlId: 'asset-1',
      assetId: 'asset-1',
    }
    const refreshed: Track = {
      ...localCurrent,
      streamUrl: '/api/rooms/r/local-audio/assets/asset-1/stream?token=fresh',
      localAudioAccessExpiresAt: Date.now() + 86_400_000,
    }
    localAudioMocks.refreshTrack.mockReturnValue(refreshed)

    const room = mountRestoredRoom(localCurrent, [localCurrent], 45.2)
    const socketEmit = vi.fn()
    const io = { to: vi.fn(() => ({ emit: vi.fn() })) } as unknown as TypedServer
    const socket = { id: 'sock-2', emit: socketEmit } as unknown as TypedSocket

    await syncPlaybackToSocket(io, socket, room.id, room)

    expect(room.playState.isPlaying).toBe(false)
    expect(room.restoredPaused).toBe(true)
    expect(socketEmit).toHaveBeenCalledWith(
      EVENTS.PLAYER_PLAY,
      expect.objectContaining({
        track: refreshed,
        playState: expect.objectContaining({
          isPlaying: false,
          currentTime: 45.2,
        }),
      }),
    )
  })

  it('re-resolves streamUrl and resumes at saved currentTime when user clicks play on a restored track', async () => {
    const restoredCurrent = onlineTrack('restored-current', { streamUrl: undefined })
    const room = mountRestoredRoom(restoredCurrent, [restoredCurrent], 72.5)
    musicProviderMocks.getStreamUrlResult.mockResolvedValue({
      url: 'https://cdn.example.com/fresh.mp3',
    })

    const roomEmit = vi.fn()
    const io = { to: vi.fn(() => ({ emit: roomEmit })) } as unknown as TypedServer

    await resumeTrack(io, room.id)

    expect(musicProviderMocks.getStreamUrlResult).toHaveBeenCalledWith('netease', 'uid-restored-current', 320, undefined)
    expect(room.restoredPaused).toBe(false)
    expect(room.playState.isPlaying).toBe(true)
    expect(room.playState.currentTime).toBe(72.5)
    expect(room.currentTrack?.streamUrl).toBe('https://cdn.example.com/fresh.mp3')
    expect(roomEmit).toHaveBeenCalledWith(
      EVENTS.PLAYER_PLAY,
      expect.objectContaining({
        track: expect.objectContaining({
          id: 'restored-current',
          streamUrl: 'https://cdn.example.com/fresh.mp3',
        }),
        playState: expect.objectContaining({
          isPlaying: true,
          currentTime: 72.5,
        }),
      }),
    )
  })
})
