// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Track } from '@music-together/shared'
import { resetPersistentAudioEngineForTest } from '@/lib/persistentAudio'
import { usePlayerStore } from '@/stores/playerStore'
import { STALLED_TIMEOUT_MS } from '@/lib/playbackStall'
import { useHowl } from './useHowl'

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
  },
}))

function sampleTrack(id = 'track-1'): Track {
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
    streamUrl: 'https://cdn.example.com/yujin.mp3',
  }
}

function createFakeAudio() {
  const audio = document.createElement('audio')
  let srcValue = ''
  let pausedValue = true
  let endedValue = false
  let readyStateValue = 4
  let currentTimeValue = 0
  let durationValue = 240

  Object.defineProperty(audio, 'src', {
    configurable: true,
    get: () => srcValue,
    set: (v: string) => {
      srcValue = v
    },
  })
  const origRemoveAttr = audio.removeAttribute.bind(audio)
  audio.removeAttribute = vi.fn((name: string) => {
    if (name === 'src') srcValue = ''
    origRemoveAttr(name)
  })
  Object.defineProperty(audio, 'paused', { configurable: true, get: () => pausedValue })
  Object.defineProperty(audio, 'ended', { configurable: true, get: () => endedValue })
  Object.defineProperty(audio, 'readyState', { configurable: true, get: () => readyStateValue })
  Object.defineProperty(audio, 'duration', { configurable: true, get: () => durationValue })
  Object.defineProperty(audio, 'currentTime', {
    configurable: true,
    get: () => currentTimeValue,
    set: (v: number) => {
      currentTimeValue = v
    },
  })

  const playSpy = vi.fn(() => {
    pausedValue = false
    endedValue = false
    return Promise.resolve()
  })
  const pauseSpy = vi.fn(() => {
    pausedValue = true
  })
  const loadSpy = vi.fn()
  audio.play = playSpy
  audio.pause = pauseSpy
  audio.load = loadSpy

  return {
    audio,
    playSpy,
    pauseSpy,
    loadSpy,
    setTime: (t: number) => {
      currentTimeValue = t
    },
    setReadyState: (r: number) => {
      readyStateValue = r
    },
    setDuration: (d: number) => {
      durationValue = d
    },
  }
}

describe('useHowl visibility-safe stall detection and local reload', () => {
  let rafQueue: FrameRequestCallback[] = []
  let nowMs = 1_000
  let visibility: DocumentVisibilityState = 'visible'

  beforeEach(() => {
    rafQueue = []
    nowMs = 1_000
    visibility = 'visible'
    usePlayerStore.getState().reset()

    vi.spyOn(performance, 'now').mockImplementation(() => nowMs)
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      rafQueue = []
    })
  })

  afterEach(() => {
    resetPersistentAudioEngineForTest()
    vi.restoreAllMocks()
  })

  function flushNextFrame(advanceMs: number) {
    nowMs += advanceMs
    const batch = rafQueue.splice(0)
    for (const cb of batch) cb(nowMs)
  }

  it('does not skip the track after returning from >8s in background', () => {
    const fake = createFakeAudio()
    resetPersistentAudioEngineForTest(fake.audio)
    const onTrackEnd = vi.fn()
    const { result } = renderHook(() => useHowl(onTrackEnd))

    act(() => {
      result.current.loadTrack(sampleTrack(), 0, true)
      fake.audio.dispatchEvent(new Event('loadedmetadata'))
      fake.setTime(88)
      fake.audio.dispatchEvent(new Event('play'))
    })

    // First foreground tick records seek=88 at t=1200
    act(() => flushNextFrame(200))

    // Screen locks / tab goes hidden for 20 seconds (rAF stops in background)
    act(() => {
      visibility = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      nowMs += 20_000
      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
    })

    // First foreground rAF after waking still sees seek=88 — must NOT skip!
    act(() => flushNextFrame(200))
    expect(onTrackEnd).not.toHaveBeenCalled()
  })

  it('attempts local reload before skipping on a genuine foreground mid-stream stall', () => {
    const fake = createFakeAudio()
    resetPersistentAudioEngineForTest(fake.audio)
    const onTrackEnd = vi.fn()
    const { result } = renderHook(() => useHowl(onTrackEnd))

    act(() => {
      result.current.loadTrack(sampleTrack(), 0, true)
      fake.audio.dispatchEvent(new Event('loadedmetadata'))
      fake.setTime(88)
      fake.audio.dispatchEvent(new Event('play'))
    })

    const initialLoadCalls = fake.loadSpy.mock.calls.length

    // Stall #1 in foreground (> STALLED_TIMEOUT_MS at seek=88) → local reload #1, NOT skip
    act(() => flushNextFrame(200))
    act(() => flushNextFrame(STALLED_TIMEOUT_MS + 500))
    expect(onTrackEnd).not.toHaveBeenCalled()
    expect(fake.loadSpy.mock.calls.length).toBeGreaterThan(initialLoadCalls)

    // Simulate reload #1 firing loadedmetadata + play, then stalling again at 88s → local reload #2
    act(() => {
      fake.audio.dispatchEvent(new Event('loadedmetadata'))
      fake.setTime(88)
      fake.audio.dispatchEvent(new Event('play'))
    })
    const afterReload1 = fake.loadSpy.mock.calls.length
    act(() => flushNextFrame(200))
    act(() => flushNextFrame(STALLED_TIMEOUT_MS + 500))
    expect(onTrackEnd).not.toHaveBeenCalled()
    expect(fake.loadSpy.mock.calls.length).toBeGreaterThan(afterReload1)

    // Simulate reload #2 still stalling → local reloads exhausted, now escalate to onTrackEnd()
    act(() => {
      fake.audio.dispatchEvent(new Event('loadedmetadata'))
      fake.setTime(88)
      fake.audio.dispatchEvent(new Event('play'))
    })
    act(() => flushNextFrame(200))
    act(() => flushNextFrame(STALLED_TIMEOUT_MS + 500))
    expect(onTrackEnd).toHaveBeenCalledTimes(1)
  })
})
