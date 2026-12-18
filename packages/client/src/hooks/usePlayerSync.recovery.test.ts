// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EVENTS, type RoomState, type Track } from '@music-together/shared'
import type { AudioPlayerHandle } from '@/lib/persistentAudio'
import { usePlayerStore } from '@/stores/playerStore'
import { useRoomStore } from '@/stores/roomStore'

type SocketHandler = (...args: unknown[]) => void

const mockSocket = {
  handlers: new Map<string, Set<SocketHandler>>(),
  on(event: string, cb: SocketHandler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set())
    this.handlers.get(event)!.add(cb)
  },
  off(event: string, cb: SocketHandler) {
    this.handlers.get(event)?.delete(cb)
  },
  emit: vi.fn(),
  trigger(event: string, ...args: unknown[]) {
    for (const cb of this.handlers.get(event) ?? []) {
      cb(...args)
    }
  },
}

vi.mock('@/providers/socketContext', () => ({
  useSocketContext: () => ({ socket: mockSocket }),
}))

vi.mock('@/lib/clockSync', () => ({
  getServerTime: () => Date.now(),
  isCalibrated: () => false,
}))

import { usePlayerSync } from './usePlayerSync'

function onlineTrack(streamUrl: string): Track {
  return {
    id: 'track-yujin',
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

function makeRoom(track: Track): RoomState {
  return {
    id: 'Y3IQIR',
    name: 'Test Room',
    hasPassword: false,
    creatorId: 'owner-1',
    hostId: 'owner-1',
    audioQuality: 320,
    users: [{ id: 'owner-1', nickname: 'Alice', role: 'owner' }],
    queue: [track],
    defaultQueue: [],
    currentTrack: track,
    playState: { isPlaying: true, currentTime: 88, serverTimestamp: Date.now() },
    playMode: 'loop-all',
    autoRemovePlayed: true,
    songLikes: true,
    roundRobin: false,
    persistent: false,
    persistentTtlHours: 0,
    trackLikes: {},
    voteThreshold: 0.67,
    maxQueueSize: 200,
    playedHistory: [],
  }
}

function makeFakeHandle(usable: boolean): AudioPlayerHandle {
  return {
    playing: vi.fn(() => false),
    seek: vi.fn(() => 88) as unknown as AudioPlayerHandle['seek'],
    play: vi.fn(() => 1),
    pause: vi.fn(),
    rate: vi.fn(() => 1) as unknown as AudioPlayerHandle['rate'],
    volume: vi.fn(() => 1) as unknown as AudioPlayerHandle['volume'],
    fade: vi.fn(),
    duration: vi.fn(() => 240),
    load: vi.fn(),
    unload: vi.fn(),
    isUsable: vi.fn(() => usable),
  }
}

beforeEach(() => {
  mockSocket.handlers.clear()
  mockSocket.emit.mockReset()
  usePlayerStore.getState().reset()
  useRoomStore.getState().reset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('usePlayerSync stale stream & dead-player recovery', () => {
  it('reloads via loadTrack when PLAYER_RESUME carries a refreshed online streamUrl', () => {
    const oldTrack = onlineTrack('https://cdn.example.com/old.mp3')
    const freshTrack = onlineTrack('https://cdn.example.com/fresh.mp3')

    useRoomStore.getState().setRoom(makeRoom(oldTrack))
    usePlayerStore.getState().setCurrentTrack(oldTrack)
    usePlayerStore.getState().setDuration(240)

    const handle = makeFakeHandle(true)
    const howlRef = { current: handle }
    const soundIdRef = { current: 1 }
    const loadTrack = vi.fn()

    renderHook(() => usePlayerSync(howlRef, soundIdRef, loadTrack))

    act(() => {
      mockSocket.trigger(EVENTS.PLAYER_RESUME, {
        track: freshTrack,
        playState: {
          isPlaying: true,
          currentTime: 88,
          serverTimestamp: Date.now(),
          serverTimeToExecute: Date.now(),
        },
      })
    })

    expect(loadTrack).toHaveBeenCalledWith(freshTrack, 88, true)
    expect(handle.play).not.toHaveBeenCalled()
  })

  it('requests a refreshed stream instead of calling play() on a dead element with duration > 0', () => {
    const track = onlineTrack('https://cdn.example.com/stuck.mp3')

    useRoomStore.getState().setRoom(makeRoom(track))
    usePlayerStore.getState().setCurrentTrack(track)
    usePlayerStore.getState().setDuration(240) // loaded earlier before stalling mid-stream!

    const deadHandle = makeFakeHandle(false)
    const howlRef = { current: deadHandle }
    const soundIdRef = { current: 1 }
    const loadTrack = vi.fn()

    renderHook(() => usePlayerSync(howlRef, soundIdRef, loadTrack))

    act(() => {
      mockSocket.trigger(EVENTS.PLAYER_RESUME, {
        playState: {
          isPlaying: true,
          currentTime: 88,
          serverTimestamp: Date.now(),
          serverTimeToExecute: Date.now(),
        },
      })
    })

    expect(deadHandle.play).not.toHaveBeenCalled()
    expect(mockSocket.emit).toHaveBeenCalledWith(EVENTS.PLAYER_SYNC_REQUEST, {
      refreshStream: true,
      reason: 'resume_unusable',
    })
  })

  it('reloads via onSyncTrack when PLAYER_SYNC_RESPONSE returns a refreshed streamUrl for the same track', () => {
    const oldTrack = onlineTrack('https://cdn.example.com/old.mp3')
    const freshTrack = onlineTrack('https://cdn.example.com/fresh.mp3')

    useRoomStore.getState().setRoom(makeRoom(oldTrack))
    usePlayerStore.getState().setCurrentTrack(oldTrack)
    usePlayerStore.getState().setDuration(240)

    const handle = makeFakeHandle(true)
    const howlRef = { current: handle }
    const soundIdRef = { current: 1 }
    const loadTrack = vi.fn()
    const onSyncTrack = vi.fn()

    renderHook(() => usePlayerSync(howlRef, soundIdRef, loadTrack, { onSyncTrack }))

    act(() => {
      mockSocket.trigger(EVENTS.PLAYER_SYNC_RESPONSE, {
        track: freshTrack,
        currentTime: 90,
        isPlaying: true,
        serverTimestamp: Date.now(),
      })
    })

    expect(onSyncTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        track: freshTrack,
        currentTime: 90,
        isPlaying: true,
      }),
    )
  })
})
