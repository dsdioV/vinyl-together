export const SILENT_WAV_DATA_URI =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='

export interface AudioPlayerHandle {
  playing(): boolean
  seek(): number
  seek(time: number): void
  play(id?: number): number
  pause(id?: number): void
  rate(): number
  rate(rate: number): void
  volume(): number
  volume(vol: number): void
  fade(from: number, to: number, durationMs: number): void
  duration(): number
  load(): void
  unload(): void
  isUsable(): boolean
}

export interface PersistentAudioCallbacks {
  onLoad?: () => void
  onPlay?: () => void
  onPause?: () => void
  onEnd?: () => void
  onTimeUpdate?: (currentTime: number) => void
  onLoadError?: (error: MediaError | null) => void
  onPlayError?: (error: unknown) => void
}

const FADE_STEP_MS = 20

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.max(0, Math.min(1, value))
}

function createAudioElement(): HTMLAudioElement {
  const audio = document.createElement('audio')
  audio.preload = 'auto'
  return audio
}

/**
 * Owns a single persistent HTMLAudioElement reused across unlock and every
 * track transition. Mobile Firefox (GeckoView) and iOS Safari bind autoplay
 * and background playback permission to the gesture-unlocked `<audio>` node;
 * creating a new node per track drops that permission once the screen locks.
 */
export class PersistentAudioEngine {
  private readonly audio: HTMLAudioElement
  private activeToken = 0
  private fadeTimer: ReturnType<typeof setInterval> | null = null
  private detachListeners: (() => void) | null = null

  constructor(audioElement?: HTMLAudioElement) {
    this.audio = audioElement ?? createAudioElement()
    this.audio.preload = 'auto'
  }

  getElement(): HTMLAudioElement {
    return this.audio
  }

  private clearFade(): void {
    if (this.fadeTimer !== null) {
      clearInterval(this.fadeTimer)
      this.fadeTimer = null
    }
  }

  private clearListeners(): void {
    if (this.detachListeners) {
      this.detachListeners()
      this.detachListeners = null
    }
  }

  /**
   * Bless the persistent `<audio>` element inside a user gesture by playing a
   * tiny silent WAV. Leaves the element intact so subsequent `load()` calls
   * inherit the user-activation grant without allocating a new node.
   */
  async unlock(): Promise<void> {
    // If a real track has already been loaded on this element, do not disturb it.
    if (this.activeToken > 0) return

    this.audio.volume = 0
    this.audio.src = SILENT_WAV_DATA_URI
    try {
      const result = this.audio.play()
      if (result && typeof result.then === 'function') {
        await result
      }
    } catch {
      // Headless / restricted environments may reject; keep going cleanly.
    }

    // Only pause if no real track took ownership while awaiting play().
    if (this.activeToken === 0 && this.audio.src === SILENT_WAV_DATA_URI) {
      try {
        this.audio.pause()
      } catch {
        /* ignore */
      }
    }
  }

  load(src: string, callbacks: PersistentAudioCallbacks, options?: { volume?: number }): AudioPlayerHandle {
    this.clearFade()
    this.clearListeners()

    const token = ++this.activeToken
    const audio = this.audio

    try {
      audio.pause()
    } catch {
      /* ignore */
    }

    let loadNotified = false
    let pendingSeek: number | null = null

    const applySeek = (time: number) => {
      const raw = Number.isFinite(time) ? Math.max(0, time) : 0
      const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null
      const clamped = dur !== null ? Math.min(raw, dur) : raw
      if (audio.readyState === 0) {
        pendingSeek = clamped
        return
      }
      pendingSeek = null
      try {
        audio.currentTime = clamped
      } catch {
        pendingSeek = clamped
      }
    }

    const notifyLoad = () => {
      if (token !== this.activeToken || loadNotified) return
      loadNotified = true
      if (pendingSeek !== null) {
        const target = pendingSeek
        pendingSeek = null
        applySeek(target)
      }
      callbacks.onLoad?.()
    }

    const onLoadedMetadata = () => notifyLoad()
    const onCanPlay = () => notifyLoad()
    const onPlay = () => {
      if (token !== this.activeToken) return
      callbacks.onPlay?.()
    }
    const onPause = () => {
      if (token !== this.activeToken) return
      // Browser fires pause immediately before ended; skip spurious pause callback at track end.
      if (audio.ended) return
      callbacks.onPause?.()
    }
    const onEnded = () => {
      if (token !== this.activeToken) return
      callbacks.onEnd?.()
    }
    const onTimeUpdate = () => {
      if (token !== this.activeToken) return
      if (Number.isFinite(audio.currentTime)) {
        callbacks.onTimeUpdate?.(audio.currentTime)
      }
    }
    const onError = () => {
      if (token !== this.activeToken) return
      if (!audio.src) return
      callbacks.onLoadError?.(audio.error ?? null)
    }

    audio.addEventListener('loadedmetadata', onLoadedMetadata)
    audio.addEventListener('canplay', onCanPlay)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('timeupdate', onTimeUpdate)
    audio.addEventListener('error', onError)

    this.detachListeners = () => {
      audio.removeEventListener('loadedmetadata', onLoadedMetadata)
      audio.removeEventListener('canplay', onCanPlay)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('timeupdate', onTimeUpdate)
      audio.removeEventListener('error', onError)
    }

    audio.playbackRate = 1
    if (options?.volume !== undefined) {
      audio.volume = clampVolume(options.volume)
    }
    audio.src = src
    audio.load()

    const handle: AudioPlayerHandle = {
      playing: () => token === this.activeToken && !audio.paused && !audio.ended,
      seek: ((time?: number) => {
        if (time === undefined) {
          if (token !== this.activeToken) return 0
          return Number.isFinite(audio.currentTime) ? audio.currentTime : 0
        }
        if (token !== this.activeToken) return
        applySeek(time)
      }) as AudioPlayerHandle['seek'],
      play: () => {
        if (token !== this.activeToken) return token
        try {
          const result = audio.play()
          if (result && typeof result.catch === 'function') {
            result.catch((err: unknown) => {
              if (token !== this.activeToken) return
              const name =
                typeof err === 'object' && err !== null && 'name' in err
                  ? String((err as { name?: unknown }).name)
                  : ''
              if (name === 'AbortError') return
              callbacks.onPlayError?.(err)
            })
          }
        } catch (err) {
          if (token === this.activeToken) {
            callbacks.onPlayError?.(err)
          }
        }
        return token
      },
      pause: () => {
        if (token !== this.activeToken) return
        try {
          audio.pause()
        } catch {
          /* ignore */
        }
      },
      rate: ((nextRate?: number) => {
        if (nextRate === undefined) {
          return token === this.activeToken ? audio.playbackRate : 1
        }
        if (token !== this.activeToken) return
        audio.playbackRate = nextRate
      }) as AudioPlayerHandle['rate'],
      volume: ((nextVol?: number) => {
        if (nextVol === undefined) {
          return token === this.activeToken ? audio.volume : 0
        }
        if (token !== this.activeToken) return
        this.clearFade()
        audio.volume = clampVolume(nextVol)
      }) as AudioPlayerHandle['volume'],
      fade: (from: number, to: number, durationMs: number) => {
        if (token !== this.activeToken) return
        this.clearFade()
        const startVol = clampVolume(from)
        const targetVol = clampVolume(to)
        const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
        if (durationMs <= 0 || isHidden) {
          audio.volume = targetVol
          return
        }
        audio.volume = startVol
        const startTime = Date.now()
        this.fadeTimer = setInterval(() => {
          if (token !== this.activeToken) {
            this.clearFade()
            return
          }
          const progress = Math.min(1, (Date.now() - startTime) / durationMs)
          audio.volume = clampVolume(startVol + (targetVol - startVol) * progress)
          if (progress >= 1) {
            this.clearFade()
          }
        }, FADE_STEP_MS)
      },
      duration: () => {
        if (token !== this.activeToken) return 0
        return Number.isFinite(audio.duration) ? audio.duration : 0
      },
      load: () => {
        if (token !== this.activeToken) return
        loadNotified = false
        audio.load()
      },
      unload: () => {
        if (token !== this.activeToken) return
        this.activeToken++
        this.clearFade()
        this.clearListeners()
        try {
          audio.pause()
        } catch {
          /* ignore */
        }
        audio.removeAttribute('src')
        audio.load()
      },
      isUsable: () => {
        if (token !== this.activeToken) return false
        if (audio.error !== null) return false
        if (audio.networkState === 3) return false // NETWORK_NO_SOURCE
        return audio.readyState >= 2 // HAVE_CURRENT_DATA
      },
    }

    return handle
  }
}

let singletonEngine: PersistentAudioEngine | null = null

export function getPersistentAudioEngine(): PersistentAudioEngine {
  if (!singletonEngine) {
    singletonEngine = new PersistentAudioEngine()
  }
  return singletonEngine
}

export function resetPersistentAudioEngineForTest(audioElement?: HTMLAudioElement): void {
  singletonEngine = audioElement ? new PersistentAudioEngine(audioElement) : null
}
