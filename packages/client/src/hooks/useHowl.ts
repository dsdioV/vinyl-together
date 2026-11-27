import { useCallback, useEffect, useRef } from 'react'
import { Howl } from 'howler'
import type { Track } from '@music-together/shared'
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
import { getHowlSourceFormats } from '@/lib/localAudioPlayback'
import type { LoadProgress } from '@/lib/playbackReconcile'

/** Max wait (ms) for Howler `unlock` event before giving up and skipping */
const PLAY_ERROR_TIMEOUT_MS = 3000

/** If playback reports playing() but currentTime doesn't advance for this
 *  many milliseconds, treat it as stalled (network drop mid-stream). */
const STALLED_TIMEOUT_MS = 8000

/** Delay between retries when onplay fails to fire after howl.play().
 *  Retries continue indefinitely until onplay fires or the track changes,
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
 * Manages a Howl audio instance with two-phase loading strategy:
 * Phase 1: Create Howl with volume=0 (silent)
 * Phase 2: onload → seek to target → delay → fade-in unmute
 */
export function useHowl(onTrackEnd: () => void) {
  const howlRef = useRef<Howl | null>(null)
  const soundIdRef = useRef<number | undefined>(undefined)
  const animFrameRef = useRef<number>(0)
  const syncReadyRef = useRef(false)
  const unmuteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const playErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastTimeUpdateRef = useRef(0)
  const stalledRef = useRef<{ lastSeek: number; since: number }>({ lastSeek: -1, since: 0 })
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

  // Throttled time update loop with stalled detection
  const startTimeUpdate = useCallback(() => {
    cancelAnimationFrame(animFrameRef.current)
    stalledRef.current = { lastSeek: -1, since: 0 }
    const update = () => {
      if (howlRef.current && howlRef.current.playing()) {
        const now = performance.now()
        if (now - lastTimeUpdateRef.current >= CURRENT_TIME_THROTTLE_MS) {
          lastTimeUpdateRef.current = now
          const seekVal = howlRef.current.seek() as number
          usePlayerStore.getState().setCurrentTime(seekVal)

          // Stalled detection: if currentTime hasn't moved for STALLED_TIMEOUT_MS
          // while playing() is true, the stream likely broke mid-playback.
          const st = stalledRef.current
          if (Math.abs(seekVal - st.lastSeek) < 0.05) {
            if (st.since > 0 && now - st.since > STALLED_TIMEOUT_MS) {
              console.warn('Playback stalled, skipping track')
              toast.error('播放中断，已跳到下一首')
              stalledRef.current = { lastSeek: -1, since: 0 }
              onTrackEnd()
              return
            }
            // still stalled but not timed out yet — keep since
          } else {
            // time moved — reset stalled tracker
            stalledRef.current = { lastSeek: seekVal, since: now }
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

  // Load and play a track
  const loadTrack = useCallback(
    (track: Track, seekTo?: number, autoPlay = true) => {
      if (unmuteTimerRef.current) {
        clearTimeout(unmuteTimerRef.current)
        unmuteTimerRef.current = null
      }
      // Clear any pending play-error timeout from the previous track so it
      // doesn't fire onTrackEnd() and skip the new track being loaded.
      if (playErrorTimerRef.current) {
        clearTimeout(playErrorTimerRef.current)
        playErrorTimerRef.current = null
      }

      if (howlRef.current) {
        try {
          howlRef.current.unload()
        } catch {
          /* ignore */
        }
        howlRef.current = null
        stopTimeUpdate()
      }

      syncReadyRef.current = false
      soundIdRef.current = undefined
      trackTitleRef.current = track.title
      retryRef.current = false
      const preserveFallback = preserveFallbackForTrackRef.current === track
      preserveFallbackForTrackRef.current = null
      if (!preserveFallback) fallbackAttemptedRef.current = false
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
      if (!initialUrl) return

      const selectedUrl =
        fallbackAttemptedRef.current && RELATIVE_URL_SOURCES.has(track.source) && track.fallbackStreamUrl
          ? track.fallbackStreamUrl
          : initialUrl
      // local / bilibili / bandcamp / youtube 的 streamUrl 是服务端相对代理路径，
      // 需解析到 SERVER_URL（dev 环境 client 5173 / server 3001 分离，不解析会 404）
      const streamUrl = RELATIVE_URL_SOURCES.has(track.source)
        ? (resolveLocalAudioMediaUrl(selectedUrl) ?? selectedUrl)
        : selectedUrl
      // Howler's format array is positional to `src`, not a codec preference
      // list. A single local URL therefore needs its actual generated format;
      // otherwise a WebView without FLAC support would reject even the MP3
      // primary/fallback before handing the URL to HTMLAudioElement.
      const format = getHowlSourceFormats(track, fallbackAttemptedRef.current)

      const loadStartTime = Date.now()
      const currentVolume = usePlayerStore.getState().volume

      const howl = new Howl({
        src: [streamUrl],
        html5: true,
        format,
        volume: 0,
        onload: () => {
          if (howlRef.current !== howl) return // Stale instance guard
          loadProgress.loaded = true
          const d = howl.duration()
          if (Number.isFinite(d) && d > 0) {
            usePlayerStore.getState().setDuration(d)
          }
          if (autoPlay) {
            if (seekTo && seekTo > 0) {
              // Update store immediately so AMLL lyrics jump to correct position
              usePlayerStore.getState().setCurrentTime(seekTo)
            }
            soundIdRef.current = howl.play()
            // If onplay doesn't fire within PLAY_START_RETRY_DELAY_MS, the
            // stream likely failed to start (network/routing issue on this
            // client).  Retry locally (re-load the Howl with the same URL) —
            // this does NOT emit any socket event, so other listeners in the
            // room are completely unaffected.  Retries continue indefinitely
            // until onplay fires or the track changes.
            const retryTimer = setTimeout(() => {
              if (howlRef.current !== howl) return // stale — newer track loaded
              if (playStartedRef.current) return // onplay fired after all
              if (!retryToastShownRef.current) {
                retryToastShownRef.current = true
                toast.error('歌曲加载中，请稍候…')
              }
              console.warn('onload: onplay never fired, retrying...')
              const params = lastLoadParamsRef.current
              if (params) {
                // Unload the current Howl so loadTrack starts fresh
                try {
                  howl.unload()
                } catch {
                  /* ignore */
                }
                if (howlRef.current === howl) howlRef.current = null
                setTimeout(() => {
                  if (lastLoadParamsRef.current !== params) return
                  preserveFallbackForTrackRef.current = params.track
                  loadTrackRef.current?.(params.track, params.seekTo, params.autoPlay)
                }, PLAY_START_RETRY_DELAY_MS)
              }
            }, PLAY_START_RETRY_DELAY_MS)
            // Cancel the retry timer if onplay fires normally
            howl.once('play', () => {
              clearTimeout(retryTimer)
              if (howlRef.current !== howl) return
              playStartedRef.current = true
              const elapsed = (Date.now() - loadStartTime) / 1000
              const seekTarget = (seekTo ?? 0) + Math.min(elapsed, MAX_LOAD_COMPENSATION_S)
              // seekTo > 0: must seek to correct position (+ loading compensation)
              // seekTo === 0: only compensate if loading took significant time
              if ((seekTo && seekTo > 0) || elapsed > LOAD_COMPENSATION_THRESHOLD_S) {
                howl.seek(seekTarget)
              }
            })
            unmuteTimerRef.current = setTimeout(
              () => {
                if (howlRef.current === howl) {
                  const latestVolume = usePlayerStore.getState().volume
                  howl.fade(0, latestVolume, 200) // Smooth fade-in with latest volume
                  syncReadyRef.current = true
                }
              },
              seekTo && seekTo > 0 ? HOWL_UNMUTE_DELAY_SEEK_MS : HOWL_UNMUTE_DELAY_DEFAULT_MS,
            )
          } else {
            if (seekTo && seekTo > 0) howl.seek(seekTo)
            howl.volume(currentVolume)
            usePlayerStore.getState().setCurrentTime(seekTo ?? 0)
            syncReadyRef.current = true
          }
        },
        onplay: () => {
          if (howlRef.current !== howl) return
          loadProgress.playedOnce = true
          playStartedRef.current = true
          usePlayerStore.getState().setIsPlaying(true)
          const dur = howl.duration()
          if (Number.isFinite(dur) && dur > 0) {
            usePlayerStore.getState().setDuration(dur)
          }
          startTimeUpdate()
        },
        onpause: () => {
          if (howlRef.current !== howl) return
          usePlayerStore.getState().setIsPlaying(false)
          stopTimeUpdate()
        },
        onend: () => {
          if (howlRef.current !== howl) return
          usePlayerStore.getState().setIsPlaying(false)
          stopTimeUpdate()
          onTrackEnd()
        },
        onloaderror: (_id, msg) => {
          // If a newer track has been loaded, this Howl is stale — ignore.
          if (howlRef.current !== howl) return
          if (!retryRef.current) {
            retryRef.current = true
            console.warn('Howl load error, retrying:', msg)
            howl.load()
            return
          }
          if (RELATIVE_URL_SOURCES.has(track.source) && track.fallbackStreamUrl && !fallbackAttemptedRef.current) {
            fallbackAttemptedRef.current = true
            retryRef.current = false
            console.warn('Local audio primary output failed; trying compatibility fallback:', msg)
            toast.info(`「${track.title}」正在切换备用音源`)
            try {
              howl.unload()
            } catch {
              /* ignore */
            }
            if (howlRef.current === howl) howlRef.current = null
            const params = lastLoadParamsRef.current
            if (params) {
              // Defer construction until Howler has released the failed
              // HTMLAudioElement, otherwise Safari can retain the old source.
              setTimeout(() => {
                if (lastLoadParamsRef.current !== params) return
                preserveFallbackForTrackRef.current = params.track
                loadTrackRef.current?.(params.track, params.seekTo, params.autoPlay)
              }, 0)
            }
            return
          }
          retryRef.current = false
          console.error('Howl load error (after retry):', msg)
          toast.error(`「${trackTitleRef.current}」加载失败，已跳到下一首`)
          onTrackEnd()
        },
        onplayerror: function (soundId: number) {
          // Try to recover via Howler unlock; give up after timeout
          if (playErrorTimerRef.current) clearTimeout(playErrorTimerRef.current)
          playErrorTimerRef.current = setTimeout(() => {
            playErrorTimerRef.current = null
            console.warn('Howl unlock timeout, skipping track')
            toast.error('播放失败，已跳到下一首')
            onTrackEnd()
          }, PLAY_ERROR_TIMEOUT_MS)
          howl.once('unlock', () => {
            if (howlRef.current !== howl) return // Already switched or unmounted
            if (playErrorTimerRef.current) {
              clearTimeout(playErrorTimerRef.current)
              playErrorTimerRef.current = null
            }
            howl.play(soundId)
          })
        },
      })

      howlRef.current = howl
      usePlayerStore.getState().setCurrentTrack(track)
    },
    [onTrackEnd, startTimeUpdate, stopTimeUpdate],
  )

  // Retry timers are created inside loadTrack's Howler callbacks. Keep a ref
  // to the latest callback so those timers do not close over a stale render.
  useEffect(() => {
    loadTrackRef.current = loadTrack
    return () => {
      if (loadTrackRef.current === loadTrack) loadTrackRef.current = null
    }
  }, [loadTrack])

  // Volume sync
  useEffect(() => {
    if (howlRef.current && syncReadyRef.current) {
      howlRef.current.volume(volume)
    }
  }, [volume])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (unmuteTimerRef.current) {
        clearTimeout(unmuteTimerRef.current)
        unmuteTimerRef.current = null
      }
      if (playErrorTimerRef.current) {
        clearTimeout(playErrorTimerRef.current)
        playErrorTimerRef.current = null
      }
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
  }, [stopTimeUpdate])

  return { howlRef, soundIdRef, loadTrack, loadStateRef }
}
