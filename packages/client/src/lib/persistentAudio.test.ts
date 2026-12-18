// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PersistentAudioEngine,
  SILENT_WAV_DATA_URI,
  getPersistentAudioEngine,
  resetPersistentAudioEngineForTest,
} from './persistentAudio'
import { isAudioUnlocked, resetAudioUnlockForTest, unlockAudio } from './audioUnlock'

function createFakeAudioElement() {
  const audio = document.createElement('audio')
  let srcValue = ''
  let pausedValue = true
  let endedValue = false
  let readyStateValue = 0
  let durationValue = Number.NaN
  let currentTimeValue = 0
  let networkStateValue = 1
  let errorValue: MediaError | null = null

  Object.defineProperty(audio, 'src', {
    configurable: true,
    get: () => srcValue,
    set: (val: string) => {
      srcValue = val
    },
  })
  const origRemoveAttribute = audio.removeAttribute.bind(audio)
  audio.removeAttribute = vi.fn((name: string) => {
    if (name === 'src') srcValue = ''
    origRemoveAttribute(name)
  })
  Object.defineProperty(audio, 'paused', {
    configurable: true,
    get: () => pausedValue,
  })
  Object.defineProperty(audio, 'ended', {
    configurable: true,
    get: () => endedValue,
  })
  Object.defineProperty(audio, 'readyState', {
    configurable: true,
    get: () => readyStateValue,
  })
  Object.defineProperty(audio, 'networkState', {
    configurable: true,
    get: () => networkStateValue,
  })
  Object.defineProperty(audio, 'error', {
    configurable: true,
    get: () => errorValue,
  })
  Object.defineProperty(audio, 'duration', {
    configurable: true,
    get: () => durationValue,
  })
  Object.defineProperty(audio, 'currentTime', {
    configurable: true,
    get: () => currentTimeValue,
    set: (val: number) => {
      if (readyStateValue === 0) {
        throw new DOMException('InvalidStateError', 'InvalidStateError')
      }
      currentTimeValue = val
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
    setReadyState: (state: number) => {
      readyStateValue = state
    },
    setDuration: (dur: number) => {
      durationValue = dur
    },
    setEnded: (ended: boolean) => {
      endedValue = ended
      if (ended) pausedValue = true
    },
    setNetworkState: (state: number) => {
      networkStateValue = state
    },
    setError: (err: MediaError | null) => {
      errorValue = err
    },
  }
}

afterEach(() => {
  resetAudioUnlockForTest()
  resetPersistentAudioEngineForTest()
  vi.restoreAllMocks()
})

describe('PersistentAudioEngine & unlockAudio', () => {
  it('unlocks and reuses the exact same HTMLAudioElement across multiple track loads', async () => {
    const fake = createFakeAudioElement()
    resetPersistentAudioEngineForTest(fake.audio)

    await unlockAudio()
    expect(isAudioUnlocked()).toBe(true)
    expect(fake.playSpy).toHaveBeenCalledTimes(1)
    expect(fake.audio.src).toBe(SILENT_WAV_DATA_URI)

    const engine = getPersistentAudioEngine()
    const handle1 = engine.load('https://cdn.example.com/track-1.mp3', {})
    expect(engine.getElement()).toBe(fake.audio)
    expect(fake.audio.src).toBe('https://cdn.example.com/track-1.mp3')

    const handle2 = engine.load('https://cdn.example.com/track-2.mp3', {})
    expect(engine.getElement()).toBe(fake.audio)
    expect(fake.audio.src).toBe('https://cdn.example.com/track-2.mp3')
    expect(handle1.isUsable()).toBe(false)
    fake.setReadyState(4)
    expect(handle2.isUsable()).toBe(true)
  })

  it('ignores stale events from an earlier track after switching sources', () => {
    const fake = createFakeAudioElement()
    const engine = new PersistentAudioEngine(fake.audio)
    const onEnd1 = vi.fn()
    const onEnd2 = vi.fn()

    const handle1 = engine.load('https://cdn.example.com/1.mp3', { onEnd: onEnd1 })
    engine.load('https://cdn.example.com/2.mp3', { onEnd: onEnd2 })
    fake.pauseSpy.mockClear()

    // Stale handle operations must not affect the newer track
    handle1.pause()
    expect(fake.pauseSpy).not.toHaveBeenCalled()

    fake.setEnded(true)
    fake.audio.dispatchEvent(new Event('ended'))

    expect(onEnd1).not.toHaveBeenCalled()
    expect(onEnd2).toHaveBeenCalledTimes(1)
  })

  it('preserves the blessed audio element across unload() and subsequent loads', () => {
    const fake = createFakeAudioElement()
    const engine = new PersistentAudioEngine(fake.audio)

    const handle1 = engine.load('https://cdn.example.com/1.mp3', {})
    handle1.unload()
    expect(fake.audio.src).toBe('')

    const handle2 = engine.load('https://cdn.example.com/2.mp3', {})
    expect(engine.getElement()).toBe(fake.audio)
    expect(fake.audio.src).toBe('https://cdn.example.com/2.mp3')
    fake.setReadyState(3)
    expect(handle2.isUsable()).toBe(true)
  })

  it('unmutes immediately during fade() when the tab is hidden', () => {
    const fake = createFakeAudioElement()
    const engine = new PersistentAudioEngine(fake.audio)
    const visSpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')

    const handle = engine.load('https://cdn.example.com/1.mp3', {}, { volume: 0 })
    expect(fake.audio.volume).toBe(0)

    handle.fade(0, 0.75, 200)
    expect(fake.audio.volume).toBe(0.75)

    visSpy.mockRestore()
  })

  it('reports NotAllowedError to onPlayError while ignoring AbortError from track switching', async () => {
    const fake = createFakeAudioElement()
    const engine = new PersistentAudioEngine(fake.audio)
    const onPlayError = vi.fn()

    fake.playSpy.mockRejectedValueOnce(new DOMException('blocked', 'NotAllowedError'))
    const handle = engine.load('https://cdn.example.com/1.mp3', { onPlayError })
    handle.play()
    await Promise.resolve()
    expect(onPlayError).toHaveBeenCalledTimes(1)

    fake.playSpy.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
    handle.play()
    await Promise.resolve()
    expect(onPlayError).toHaveBeenCalledTimes(1)
  })

  it('defers seek() called before loadedmetadata and applies it once metadata arrives', () => {
    const fake = createFakeAudioElement()
    const engine = new PersistentAudioEngine(fake.audio)
    const onLoad = vi.fn()

    const handle = engine.load('https://cdn.example.com/1.mp3', { onLoad })
    handle.seek(42.5)
    expect(fake.audio.currentTime).toBe(0)

    fake.setReadyState(1)
    fake.setDuration(200)
    fake.audio.dispatchEvent(new Event('loadedmetadata'))

    expect(fake.audio.currentTime).toBe(42.5)
    expect(onLoad).toHaveBeenCalledTimes(1)
  })
})
