import { afterEach, describe, expect, it, vi } from 'vitest'
import { EVENTS, type Track } from '@music-together/shared'
import type { TypedServer } from '../middleware/types.js'
import { roomRepo } from '../repositories/roomRepository.js'
import type { RoomData } from '../repositories/types.js'

const musicProviderMocks = vi.hoisted(() => ({
  getStreamUrlResult: vi.fn(),
  getCover: vi.fn(),
}))

vi.mock('./musicProvider.js', () => ({
  musicProvider: musicProviderMocks,
}))

vi.mock('./roomLifecycleService.js', () => ({
  broadcastRoomList: vi.fn(),
}))

import { cleanupRoom, refreshCurrentTrackStreamUrl, resumeTrack } from './playerService.js'

const roomIds: string[] = []

function neteaseTrack(id = 'track-1', streamUrl = 'https://cdn.example.com/old.mp3'): Track {
  return {
    id,
    title: '余烬',
    artist: ['Artist'],
    album: 'Album',
    duration: 240,
    cover: '',
    source: 'netease',
    sourceId: '2739501337',
    urlId: '2739501337',
    streamUrl,
  }
}

function mountRoom(track: Track, playState: RoomData['playState']): RoomData {
  const roomId = `stream-refresh-room-${roomIds.length + 1}`
  const owner = { id: 'owner-1', nickname: 'Alice', role: 'owner' as const }
  const room: RoomData = {
    id: roomId,
    name: roomId,
    password: null,
    creatorId: owner.id,
    hostId: owner.id,
    adminUserIds: new Set(),
    audioQuality: 320,
    users: [owner],
    queue: [track],
    defaultQueue: [],
    currentTrack: track,
    playState,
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
  roomRepo.set(roomId, room)
  roomIds.push(roomId)
  return room
}

afterEach(() => {
  musicProviderMocks.getStreamUrlResult.mockReset()
  musicProviderMocks.getCover.mockReset()
  for (const roomId of roomIds.splice(0)) {
    cleanupRoom(roomId)
    roomRepo.delete(roomId)
  }
})

describe('playerService stream URL refresh on stuck playback / resume', () => {
  it('refreshes an online track with bypassCache and enforces per-room cooldown', async () => {
    const track = neteaseTrack()
    const room = mountRoom(track, { isPlaying: true, currentTime: 88, serverTimestamp: Date.now() })
    musicProviderMocks.getStreamUrlResult.mockResolvedValue({
      url: 'https://cdn.example.com/fresh-1.mp3',
    })

    const refreshed = await refreshCurrentTrackStreamUrl(room.id)
    expect(refreshed?.streamUrl).toBe('https://cdn.example.com/fresh-1.mp3')
    expect(room.currentTrack?.streamUrl).toBe('https://cdn.example.com/fresh-1.mp3')
    expect(room.queue[0]?.streamUrl).toBe('https://cdn.example.com/fresh-1.mp3')
    expect(musicProviderMocks.getStreamUrlResult).toHaveBeenCalledWith(
      'netease',
      '2739501337',
      320,
      undefined,
      { bypassCache: true },
    )

    // Immediate second call within cooldown must be skipped without hitting upstream
    const second = await refreshCurrentTrackStreamUrl(room.id)
    expect(second).toBeNull()
    expect(musicProviderMocks.getStreamUrlResult).toHaveBeenCalledTimes(1)
  })

  it('refreshes streamUrl and preserves live position when resumeTrack is invoked while already playing', async () => {
    const track = neteaseTrack()
    const startedAt = Date.now() - 88_000
    const room = mountRoom(track, { isPlaying: true, currentTime: 0, serverTimestamp: startedAt })
    musicProviderMocks.getStreamUrlResult.mockResolvedValue({
      url: 'https://cdn.example.com/fresh-resume.mp3',
    })

    const roomEmit = vi.fn()
    const io = { to: vi.fn(() => ({ emit: roomEmit })) } as unknown as TypedServer

    await resumeTrack(io, room.id)

    expect(musicProviderMocks.getStreamUrlResult).toHaveBeenCalledWith(
      'netease',
      '2739501337',
      320,
      undefined,
      { bypassCache: true },
    )
    expect(room.currentTrack?.streamUrl).toBe('https://cdn.example.com/fresh-resume.mp3')
    expect(room.playState.currentTime).toBeGreaterThanOrEqual(87)
    expect(roomEmit).toHaveBeenCalledWith(
      EVENTS.PLAYER_RESUME,
      expect.objectContaining({
        track: expect.objectContaining({
          id: track.id,
          streamUrl: 'https://cdn.example.com/fresh-resume.mp3',
        }),
        playState: expect.objectContaining({
          isPlaying: true,
        }),
      }),
    )
  })

  it('skips upstream refresh on a short normal pause/resume (< 2 minutes)', async () => {
    const track = neteaseTrack()
    const room = mountRoom(track, { isPlaying: false, currentTime: 42, serverTimestamp: Date.now() - 10_000 })

    const roomEmit = vi.fn()
    const io = { to: vi.fn(() => ({ emit: roomEmit })) } as unknown as TypedServer

    await resumeTrack(io, room.id)

    expect(musicProviderMocks.getStreamUrlResult).not.toHaveBeenCalled()
    expect(roomEmit).toHaveBeenCalledWith(
      EVENTS.PLAYER_RESUME,
      expect.objectContaining({
        track: undefined,
        playState: expect.objectContaining({ isPlaying: true, currentTime: 42 }),
      }),
    )
  })

  it('refreshes streamUrl when resuming after a long pause (>= 2 minutes)', async () => {
    const track = neteaseTrack()
    const room = mountRoom(track, { isPlaying: false, currentTime: 42, serverTimestamp: Date.now() - 150_000 })
    musicProviderMocks.getStreamUrlResult.mockResolvedValue({
      url: 'https://cdn.example.com/fresh-after-pause.mp3',
    })

    const roomEmit = vi.fn()
    const io = { to: vi.fn(() => ({ emit: roomEmit })) } as unknown as TypedServer

    await resumeTrack(io, room.id)

    expect(musicProviderMocks.getStreamUrlResult).toHaveBeenCalledTimes(1)
    expect(roomEmit).toHaveBeenCalledWith(
      EVENTS.PLAYER_RESUME,
      expect.objectContaining({
        track: expect.objectContaining({ streamUrl: 'https://cdn.example.com/fresh-after-pause.mp3' }),
        playState: expect.objectContaining({ isPlaying: true, currentTime: 42 }),
      }),
    )
  })
})
