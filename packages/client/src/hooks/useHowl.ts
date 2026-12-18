import { useCallback, useEffect, useRef } from 'react'
import type { PlayerNextReason, Track } from '@music-together/shared'
import { usePlayerStore } from '@/stores/playerStore'
import {
  CURRENT_TIME_THROTTLE_MS,
  HOWL_UNMUTE_DELAY_SEEK_MS,
  HOWL_UNMUTE_DELAY_DEFAULT_MS,
  LOAD_COMPENSATION_THRESHOLD_S,
  MAX_LOAD_COMPENSATION_S,
} from '@/lib/constants'
import { toast } from 'sonner'
import { resolveLocalAudioMediaUrl } from '@/lib/utils'
import { getPersistentAudioEngine, type AudioPlayerHandle } from '@/lib/persistentAudio'
import type { LoadProgress } from '@/lib/playbackReconcile'
import {
  STALL_RECOVERY_RESET_PROGRESS_S,
  STALLED_TIMEOUT_MS,
  createStallTracker,
  decideStallRecovery,
  evaluatePlaybackStall,
  type StallTrackerState,
} from '@/lib/playbackStall'

/** Max wait (ms) for autoplay unlock recovery before giving up in foreground */
const PLAY_ERROR_TIMEOUT_MS = 3000

/** Delay between retries when onplay fails to fire after play().
 *  Retries continue until onplay fires or the track changes,
 *  so a temporary network issue won't cause the user to miss the song. */
const PLAY_START_RETRY_DELAY_MS = 2000

type LoadTrack = (track: Track, seekTo?: number, autoPlay?: boolean) => void

/**
 * streamUrl 是**服务端相对代理路径**的音源。
 *
 * 这些平台的音频必须经服务端拉流（CDN 校验 Referer / googlevideo 绑定解析 IP），
 * 客户端拿到的是 /api/music/... 相对路径，必须先解析到 SERVER_URL。
 *
 * ⚠️ 新增代理型音源时必须加进来，否则 dev 环境（前后端分离端口）会 404，
 * 而生产同源只是"碰巧能用"——属于隐性环境差异 bug。
 */
const RELATIVE_URL_SOURCES: ReadonlySet<Track['source']> = new Set([
  'local',
  'bilibili',
  'bandcamp',
  'youtube',
])

/**
 * Manages the room's persistent HTML5 audio playback with two-phase loading:
 * Phase 1: Reuse the single unlocked `<audio>` node with volume=0 (silent)
 * Phase 2: loadedmetadata → seek to target → fade-in unmute (or immediate unmute in background)
 */
export function useHowl(
  onTrackEnd: (reason?: PlayerNextReason) => void,
  options?: {
    /** Called when local stall recovery starts attempt #N (e.g. to request a fresh stream URL on attempt >= 2). */
    onStallReload?: (attempt: number) => void
  },
) {
  const onStallReloadRef = useRef(options?.onStallReload)
  useEffect(() => {
    onStallReloadRef.current = options?.onStallReload
  }, [options?.onStallReload])
  const howlRef = useRef<AudioPlayerHandle | null>(null)
  const soundIdRef = useRef<number | undefined>(undefined)
  const animFrameRef = useRef<number>(0)
  const syncReadyRef = useRef(false)
  const unmuteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const playErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const playStartRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const unlockCleanupRef = useRef<(() => void) | null>(null)
  const lastTimeUpdateRef = useRef(0)
  const stalledRef = useRef<StallTrackerState>(createStallTracker())
  const stallRecoveryRef = useRef<{ trackId: string; attempts: number; recoveredAtSeek: number | null }>({
    trackId: '',
    attempts: 0,
    recoveredAtSeek: null,
  })
  const preserveStallAttemptsForTrackIdRef = useRef<string | null>(null)
  const trackTitleRef = useRef<string>('')
  const retryRef = useRef(false)
  /** Whether the compatibility output has already been attempted for the current track. */
  const fallbackAttemptedRef = useRef(false)
  /** Internal reloads (retry/fallback) must keep the selected source. */
  const preserveFallbackForTrackRef = useRef<Track | null>(null)
  /** Set to true when the HTML5 Audio element fires the play event.
   *  Reset on each loadTrack; the retry timer checks this to decide if
   *  a reload is needed. */
  const playStartedRef = useRef(false)
  /** Ensures the retry-toast is shown only once per track. */
  const retryToastShownRef = useRef(false)
  /** Snapshot of the last loadTrack arguments for local retry. */
  const lastLoadParamsRef = useRef<{ track: Track; seekTo?: number; autoPlay: boolean } | null>(null)
  const loadTrackRef = useRef<LoadTrack | null>(null)
  /**
   * 当前曲目的加载进度（onload / onplay 是否触发）。
   * 供 usePlayer 的对账看门狗判断「媒体请求挂起、永远等不到 onload」的卡死状态 —
   * 这种状态下 onloaderror 也不会触发，必须由外部超时发现并重试。
   */
  const loadStateRef = useRef<LoadProgress | null>(null)

  // Use selectors for the one reactive value we need (volume sync effect)
  const volume = usePlayerStore((s) => s.volume)

  const clearPendingTimers = useCallback(() => {
    if (unmuteTimerRef.current) {
      clearTimeout(unmuteTimerRef.current)
      unmuteTimerRef.current = null
    }
    if (playErrorTimerRef.current) {
      clearTimeout(playErrorTimerRef.current)
      playErrorTimerRef.current = null
    }
    if (playStartRetryTimerRef.current) {
      clearTimeout(playStartRetryTimerRef.current)
      playStartRetryTimerRef.current = null
    }
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current)
      fallbackTimerRef.current = null
    }
    if (unlockCleanupRef.current) {
      unlockCleanupRef.current()
      unlockCleanupRef.current = null
    }
  }, [])

  // Throttled time update loop with visibility-safe stalled detection
  const startTimeUpdate = useCallback(() => {
    cancelAnimationFrame(animFrameRef.current)
    stalledRef.current = createStallTracker()
    const update = () => {
      if (howlRef.current && howlRef.current.playing()) {
        const now = performance.now()
        if (now - lastTimeUpdateRef.current >= CURRENT_TIME_THROTTLE_MS) {
          lastTimeUpdateRef.current = now
          const seekVal = howlRef.current.seek()
          usePlayerStore.getState().setCurrentTime(seekVal)

          const recovery = stallRecoveryRef.current
          if (
            recovery.recoveredAtSeek !== null &&
            seekVal - recovery.recoveredAtSeek >= STALL_RECOVERY_RESET_PROGRESS_S
          ) {
            recovery.attempts = 0
            recovery.recoveredAtSeek = null
          }

          const isVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
          const evaluation = evaluatePlaybackStall(stalledRef.current, {
            seek: seekVal,
            now,
            isVisible,
            timeoutMs: STALLED_TIMEOUT_MS,
          })
          stalledRef.current = evaluation.nextState

          if (evaluation.stalled) {
            const decision = decideStallRecovery(recovery.attempts)
            const params = lastLoadParamsRef.current
            if (decision.action === 'reload' && params) {
              recovery.attempts = decision.nextAttempts
              recovery.recoveredAtSeek = seekVal
              if (decision.nextAttempts === 1) {
                toast.info('播放卡顿，正在重新加载…')
              }
              console.warn(`Playback stalled at ${seekVal.toFixed(1)}s, local reload #${decision.nextAttempts}`)
              onStallReloadRef.current?.(decision.nextAttempts)
              preserveFallbackForTrackRef.current = params.track
              preserveStallAttemptsForTrackIdRef.current = params.track.id
              loadTrackRef.current?.(params.track, Math.max(0, seekVal), true)
              return
            }

            console.warn('Playback stalled after local recovery attempts, skipping track')
            toast.error('播放中断，已跳到下一首')
            onTrackEnd('stall_skip')
            return
          }
        }
      }
      animFrameRef.current = requestAnimationFrame(update)
    }
    animFrameRef.current = requestAnimationFrame(update)
  }, [onTrackEnd])

  const stopTimeUpdate = useCallback(() => {
    cancelAnimationFrame(animFrameRef.current)
  }, [])

  // Load and play a track on the persistent HTMLAudioElement
  const loadTrack = useCallback(
    (track: Track, seekTo?: number, autoPlay = true) => {
      clearPendingTimers()
      stopTimeUpdate()

      syncReadyRef.current = false
      soundIdRef.current = undefined
      trackTitleRef.current = track.title
      retryRef.current = false
      const preserveFallback = preserveFallbackForTrackRef.current === track
      preserveFallbackForTrackRef.current = null
      if (!preserveFallback) fallbackAttemptedRef.current = false
      const preserveStallAttempts = preserveStallAttemptsForTrackIdRef.current === track.id
      preserveStallAttemptsForTrackIdRef.current = null
      if (!preserveStallAttempts || stallRecoveryRef.current.trackId !== track.id) {
        stallRecoveryRef.current = { trackId: track.id, attempts: 0, recoveredAtSeek: null }
      }
      playStartedRef.current = false
      retryToastShownRef.current = false
      lastLoadParamsRef.current = { track, seekTo, autoPlay }

      // 记录本次加载的开始时刻：若 onload 一直不触发（弱网下请求挂起），
      // 对账看门狗会据此判定卡死并重试。
      const loadProgress: LoadProgress = {
        trackId: track.id,
        startedAt: Date.now(),
        loaded: false,
        playedOnce: false,
      }
      loadStateRef.current = loadProgress

      const initialUrl = track.streamUrl
      if (!initialUrl) {
        if (howlRef.current) {
          try {
            howlRef.current.unload()
          } catch {
            /* ignore */
          }
          howlRef.current = null
        }
        return
      }

      const selectedUrl =
        fallbackAttemptedRef.current && RELATIVE_URL_SOURCES.has(track.source) && track.fallbackStreamUrl
          ? track.fallbackStreamUrl
          : initialUrl
      // local / bilibili / bandcamp / youtube 的 streamUrl 是服务端相对代理路径，
      // 需解析到 SERVER_URL（dev 环境 client 5173 / server 3001 分离，不解析会 404）
      const streamUrl = RELATIVE_URL_SOURCES.has(track.source)
        ? (resolveLocalAudioMediaUrl(selectedUrl) ?? selectedUrl)
        : selectedUrl

      const loadStartTime = Date.now()
      const currentVolume = usePlayerStore.getState().volume
      const isHiddenOnLoad = typeof document !== 'undefined' && document.visibilityState === 'hidden'
      let firstPlayHandled = false

      const player = getPersistentAudioEngine().load(
        streamUrl,
        {
          onLoad: () => {
            if (howlRef.current !== player) return // Stale handle guard
            loadProgress.loaded = true
            const d = player.duration()
            if (Number.isFinite(d) && d > 0) {
              usePlayerStore.getState().setDuration(d)
            }
            if (autoPlay) {
              if (seekTo && seekTo > 0) {
                // Update store immediately so AMLL lyrics jump to correct position
                usePlayerStore.getState().setCurrentTime(seekTo)
                player.seek(seekTo)
              }
              soundIdRef.current = player.play()
              // If play doesn't fire within PLAY_START_RETRY_DELAY_MS, retry locally
              // without emitting any socket event.
              if (playStartRetryTimerRef.current) clearTimeout(playStartRetryTimerRef.current)
              playStartRetryTimerRef.current = setTimeout(() => {
                playStartRetryTimerRef.current = null
                if (howlRef.current !== player) return // stale — newer track loaded
                if (playStartedRef.current) return // play fired after all
                if (!retryToastShownRef.current) {
                  retryToastShownRef.current = true
                  toast.error('歌曲加载中，请稍候…')
                }
                console.warn('onload: onplay never fired, retrying...')
                const params = lastLoadParamsRef.current
                if (params) {
                  fallbackTimerRef.current = setTimeout(() => {
                    fallbackTimerRef.current = null
                    if (lastLoadParamsRef.current !== params) return
                    preserveFallbackForTrackRef.current = params.track
                    loadTrackRef.current?.(params.track, params.seekTo, params.autoPlay)
                  }, PLAY_START_RETRY_DELAY_MS)
                }
              }, PLAY_START_RETRY_DELAY_MS)

              const hiddenNow = typeof document !== 'undefined' && document.visibilityState === 'hidden'
              if (hiddenNow || isHiddenOnLoad) {
                // Background/lock-screen tabs throttle timers; unmute immediately
                // so the next track never plays silently while locked.
                player.volume(usePlayerStore.getState().volume)
                syncReadyRef.current = true
              } else {
                unmuteTimerRef.current = setTimeout(
                  () => {
                    unmuteTimerRef.current = null
                    if (howlRef.current === player) {
                      const latestVolume = usePlayerStore.getState().volume
                      player.fade(0, latestVolume, 200)
                      syncReadyRef.current = true
                    }
                  },
                  seekTo && seekTo > 0 ? HOWL_UNMUTE_DELAY_SEEK_MS : HOWL_UNMUTE_DELAY_DEFAULT_MS,
                )
              }
            } else {
              if (seekTo && seekTo > 0) player.seek(seekTo)
              player.volume(currentVolume)
              usePlayerStore.getState().setCurrentTime(seekTo ?? 0)
              syncReadyRef.current = true
            }
          },
          onPlay: () => {
            if (howlRef.current !== player) return
            if (playStartRetryTimerRef.current) {
              clearTimeout(playStartRetryTimerRef.current)
              playStartRetryTimerRef.current = null
            }
            if (playErrorTimerRef.current) {
              clearTimeout(playErrorTimerRef.current)
              playErrorTimerRef.current = null
            }
            if (unlockCleanupRef.current) {
              unlockCleanupRef.current()
              unlockCleanupRef.current = null
            }
            loadProgress.playedOnce = true
            playStartedRef.current = true
            if (!firstPlayHandled) {
              firstPlayHandled = true
              const elapsed = (Date.now() - loadStartTime) / 1000
              const seekTarget = (seekTo ?? 0) + Math.min(elapsed, MAX_LOAD_COMPENSATION_S)
              if ((seekTo && seekTo > 0) || elapsed > LOAD_COMPENSATION_THRESHOLD_S) {
                player.seek(seekTarget)
              }
            }
            usePlayerStore.getState().setIsPlaying(true)
            const dur = player.duration()
            if (Number.isFinite(dur) && dur > 0) {
              usePlayerStore.getState().setDuration(dur)
            }
            startTimeUpdate()
          },
          onPause: () => {
            if (howlRef.current !== player) return
            usePlayerStore.getState().setIsPlaying(false)
            stopTimeUpdate()
          },
          onEnd: () => {
            if (howlRef.current !== player) return
            usePlayerStore.getState().setIsPlaying(false)
            stopTimeUpdate()
            onTrackEnd('track_end')
          },
          onTimeUpdate: (currentTime) => {
            if (howlRef.current !== player) return
            // rAF pauses while hidden/locked; native timeupdate keeps store position current.
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
              usePlayerStore.getState().setCurrentTime(currentTime)
            }
          },
          onLoadError: (err) => {
            if (howlRef.current !== player) return
            if (!retryRef.current) {
              retryRef.current = true
              console.warn('Audio load error, retrying:', err?.message ?? err?.code)
              player.load()
              return
            }
            if (RELATIVE_URL_SOURCES.has(track.source) && track.fallbackStreamUrl && !fallbackAttemptedRef.current) {
              fallbackAttemptedRef.current = true
              retryRef.current = false
              console.warn('Local audio primary output failed; trying compatibility fallback:', err?.message ?? err?.code)
              toast.info(`「${track.title}」正在切换备用音源`)
              const params = lastLoadParamsRef.current
              if (params) {
                fallbackTimerRef.current = setTimeout(() => {
                  fallbackTimerRef.current = null
                  if (lastLoadParamsRef.current !== params) return
                  preserveFallbackForTrackRef.current = params.track
                  loadTrackRef.current?.(params.track, params.seekTo, params.autoPlay)
                }, 0)
              }
              return
            }
            retryRef.current = false
            console.error('Audio load error (after retry):', err?.message ?? err?.code)
            toast.error(`「${trackTitleRef.current}」加载失败，已跳到下一首`)
            onTrackEnd('load_error')
          },
          onPlayError: (err) => {
            if (howlRef.current !== player) return
            console.warn('Audio play rejected:', err)

            if (unlockCleanupRef.current) {
              unlockCleanupRef.current()
              unlockCleanupRef.current = null
            }

            const retryOnGesture = () => {
              if (howlRef.current !== player) return
              if (unlockCleanupRef.current) {
                unlockCleanupRef.current()
                unlockCleanupRef.current = null
              }
              if (playErrorTimerRef.current) {
                clearTimeout(playErrorTimerRef.current)
                playErrorTimerRef.current = null
              }
              player.play()
            }

            const onVisReturn = () => {
              if (document.visibilityState === 'visible') {
                retryOnGesture()
              }
            }

            window.addEventListener('pointerdown', retryOnGesture, { once: true })
            window.addEventListener('keydown', retryOnGesture, { once: true })
            window.addEventListener('touchend', retryOnGesture, { once: true })
            document.addEventListener('visibilitychange', onVisReturn)
            unlockCleanupRef.current = () => {
              window.removeEventListener('pointerdown', retryOnGesture)
              window.removeEventListener('keydown', retryOnGesture)
              window.removeEventListener('touchend', retryOnGesture)
              document.removeEventListener('visibilitychange', onVisReturn)
            }

            // Never skip the room's song solely because a hidden/locked tab rejected autoplay.
            const hiddenNow = typeof document !== 'undefined' && document.visibilityState === 'hidden'
            if (!hiddenNow) {
              if (playErrorTimerRef.current) clearTimeout(playErrorTimerRef.current)
              playErrorTimerRef.current = setTimeout(() => {
                playErrorTimerRef.current = null
                if (howlRef.current !== player || playStartedRef.current) return
                console.warn('Audio unlock timeout, skipping track')
                toast.error('播放失败，已跳到下一首')
                onTrackEnd('unlock_timeout')
              }, PLAY_ERROR_TIMEOUT_MS)
            }
          },
        },
        { volume: autoPlay && !isHiddenOnLoad ? 0 : currentVolume },
      )

      howlRef.current = player
      usePlayerStore.getState().setCurrentTrack(track)
    },
    [clearPendingTimers, onTrackEnd, startTimeUpdate, stopTimeUpdate],
  )

  // Retry timers are created inside loadTrack's callbacks. Keep a ref
  // to the latest callback so those timers do not close over a stale render.
  useEffect(() => {
    loadTrackRef.current = loadTrack
    return () => {
      if (loadTrackRef.current === loadTrack) loadTrackRef.current = null
    }
  }, [loadTrack])

  // Reset stall baseline whenever visibility changes so background/lock-screen
  // duration while rAF is paused is never charged against STALLED_TIMEOUT_MS.
  useEffect(() => {
    const onVisibilityChange = () => {
      stalledRef.current = createStallTracker()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  // Volume sync
  useEffect(() => {
    if (howlRef.current && syncReadyRef.current) {
      howlRef.current.volume(volume)
    }
  }, [volume])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      clearPendingTimers()
      if (howlRef.current) {
        try {
          howlRef.current.unload()
        } catch {
          /* ignore */
        }
        howlRef.current = null
      }
      preserveFallbackForTrackRef.current = null
      stopTimeUpdate()
    }
  }, [clearPendingTimers, stopTimeUpdate])

  return { howlRef, soundIdRef, loadTrack, loadStateRef }
}
