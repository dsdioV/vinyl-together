import { getServerTime, isCalibrated } from '@/lib/clockSync'
import {
  CONDUCTOR_REPORT_INTERVAL_MS,
  CONDUCTOR_REPORT_FAST_INTERVAL_MS,
  CONDUCTOR_REPORT_FAST_DURATION_MS,
  MAX_NETWORK_DELAY_S,
  SYNC_REQUEST_INTERVAL_MS,
  SYNC_HARD_SEEK_THRESHOLD_S,
  SYNC_INITIAL_WINDOW_MS,
} from '@/lib/constants'
import { storage } from '@/lib/storage'
import { useSocketContext } from '@/providers/socketContext'
import { usePlayerStore } from '@/stores/playerStore'
import { useRoomStore } from '@/stores/roomStore'
import type { ScheduledPlayState, Track } from '@music-together/shared'
import { EVENTS } from '@music-together/shared'
import { useEffect, useRef, type RefObject } from 'react'
import { shouldReloadLocalAudioOnResume } from '@/lib/localAudioPlayback'
import type { AudioPlayerHandle } from '@/lib/persistentAudio'
import {
  shouldExecuteScheduledImmediately,
  shouldReloadOnRefreshedStream,
} from '@/lib/playbackReconcile'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Compute the delay (ms) until `serverTimeToExecute`, using our
 * NTP-calibrated clock.  Returns 0 if the time has already passed.
 * Falls back to 0 (immediate execution) when NTP is not yet calibrated
 * to avoid wildly inaccurate scheduling from uncorrected local clocks.
 */
function scheduleDelay(serverTimeToExecute: number): number {
  if (!isCalibrated()) return 0
  return Math.max(0, serverTimeToExecute - getServerTime())
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/**
 * Manages playback sync via **event-driven Scheduled Execution**
 * with **lazy drift correction**:
 *
 *   |drift| < 5s  → no correction (smooth playback priority)
 *   |drift| ≥ 5s  → hard seek to expected position (after 2 confirmations)
 *
 * The high threshold (5s) is deliberate — in a casual-listening scenario,
 * a few seconds of drift is far less disruptive than seek-induced
 * rebuffering.  Tighter synchronisation is provided by the initial
 * PLAYER_PLAY/SEEK events which carry a serverTimeToExecute for
 * coordinated execution.
 *
 * New tracks also get an initial no-sync window (SYNC_INITIAL_WINDOW_MS)
 * during which all SYNC_RESPONSE messages are ignored, giving the audio
 * buffer time to stabilise.
 */
export function usePlayerSync(
  howlRef: RefObject<AudioPlayerHandle | null>,
  soundIdRef: RefObject<number | undefined>,
  loadTrack: (track: Track, seekTo?: number, autoPlay?: boolean) => void,
  options?: {
    /** 服务端权威曲目与本地不一致时回调（漏收切歌事件/媒体请求卡死后的自愈入口） */
    onSyncTrack?: (data: { track: Track; currentTime: number; isPlaying: boolean; serverTimestamp: number }) => void
  },
) {
  const { socket } = useSocketContext()
  const setCurrentTime = usePlayerStore((s) => s.setCurrentTime)
  const onSyncTrack = options?.onSyncTrack

  // Pending scheduled action timers (so we can cancel on unmount / new action)
  const scheduledTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Monotonic action ID — guards against stale setTimeout(fn, 0) callbacks
  // when rapid events arrive in the same event loop tick.
  const actionIdRef = useRef(0)
  // Timestamp when the current track started playing (for adaptive conductor reporting)
  const trackStartTimeRef = useRef(0)
  // No-sync window end timestamp (ms) — SYNC_RESPONSE is ignored before this
  const noSyncUntilRef = useRef(0)
  // Consecutive large-drift triggers — require 2 before actually seeking
  const largeDriftCountRef = useRef(0)

  const clearScheduled = () => {
    if (scheduledTimerRef.current) {
      clearTimeout(scheduledTimerRef.current)
      scheduledTimerRef.current = null
    }
  }

  // -----------------------------------------------------------------------
  // Scheduled action handlers
  // -----------------------------------------------------------------------
  useEffect(() => {
    const runScheduled = (delay: number, fn: () => void) => {
      clearScheduled()
      const id = ++actionIdRef.current
      if (shouldExecuteScheduledImmediately(delay, document.visibilityState)) {
        fn()
        return
      }
      scheduledTimerRef.current = setTimeout(() => {
        if (actionIdRef.current !== id) return // stale callback
        fn()
      }, delay)
    }

    // -- SEEK ---------------------------------------------------------------
    const onSeek = (data: { playState: ScheduledPlayState }) => {
      const delay = scheduleDelay(data.playState.serverTimeToExecute)

      runScheduled(delay, () => {
        if (howlRef.current) {
          howlRef.current.seek(data.playState.currentTime)
          if (howlRef.current.rate() !== 1) howlRef.current.rate(1)
        }
        setCurrentTime(data.playState.currentTime)
        // Keep roomStore.playState in sync for recovery effect
        useRoomStore.getState().updateRoom({
          playState: {
            isPlaying: data.playState.isPlaying,
            currentTime: data.playState.currentTime,
            serverTimestamp: data.playState.serverTimestamp,
          },
        })
      })
    }

    // -- PAUSE --------------------------------------------------------------
    const onPause = (data: { playState: ScheduledPlayState }) => {
      const delay = scheduleDelay(data.playState.serverTimeToExecute)

      runScheduled(delay, () => {
        if (howlRef.current && soundIdRef.current !== undefined) {
          howlRef.current.pause(soundIdRef.current)
          // Sync to the server's authoritative time snapshot
          howlRef.current.seek(data.playState.currentTime)
          if (howlRef.current.rate() !== 1) howlRef.current.rate(1)
          setCurrentTime(data.playState.currentTime)
        }
        usePlayerStore.getState().setSyncDrift(0)
        // Keep roomStore.playState in sync for recovery effect
        useRoomStore.getState().updateRoom({
          playState: {
            isPlaying: data.playState.isPlaying,
            currentTime: data.playState.currentTime,
            serverTimestamp: data.playState.serverTimestamp,
          },
        })
      })
    }

    // -- RESUME -------------------------------------------------------------
    const onResume = (data: { playState: ScheduledPlayState; track?: Track }) => {
      const delay = scheduleDelay(data.playState.serverTimeToExecute)

      runScheduled(delay, () => {
        const playerNow = usePlayerStore.getState()
        if (
          data.track &&
          (!howlRef.current ||
            shouldReloadLocalAudioOnResume(
              playerNow.currentTrack,
              data.track,
              data.playState.currentTime,
              isCalibrated() ? getServerTime() : data.playState.serverTimeToExecute,
            ) ||
            shouldReloadOnRefreshedStream(playerNow.currentTrack, data.track))
        ) {
          largeDriftCountRef.current = 0
          trackStartTimeRef.current = Date.now()
          noSyncUntilRef.current = Date.now() + SYNC_INITIAL_WINDOW_MS
          loadTrack(data.track, data.playState.currentTime, true)
          useRoomStore.getState().updateRoom({
            currentTrack: data.track,
            playState: {
              isPlaying: data.playState.isPlaying,
              currentTime: data.playState.currentTime,
              serverTimestamp: data.playState.serverTimestamp,
            },
          })
          return
        }
        // 本地播放器不可用时不要对死元素 play()（弱网挂起或流播到一半断开都属于此列：
        // 音频元素仍在但已无法继续播放，直接 play() 毫无反应，用户只能切歌或刷新）。
        // 改为向服务端请求权威状态并刷新直链，由同步响应驱动客户端重建播放器。
        const roomTrackId = useRoomStore.getState().room?.currentTrack?.id ?? null
        const localUnusable =
          !howlRef.current ||
          !howlRef.current.isUsable() ||
          playerNow.duration <= 0 ||
          (roomTrackId !== null && playerNow.currentTrack?.id !== roomTrackId)
        if (localUnusable) {
          // 请求一次权威状态：同步响应会带回刷新后的曲目直链与位置，客户端据此重建播放器。
          // （直接 emit PLAYER_PLAY 对普通成员会变成一次投票，且服务端已在播放时并不会改变什么。）
          console.warn('onResume: local player unusable, requesting authoritative sync with stream refresh')
          socket.emit(EVENTS.PLAYER_SYNC_REQUEST, { refreshStream: true, reason: 'resume_unusable' })
          return
        }
        // localUnusable 已排除 null，这里显式收窄类型
        if (!howlRef.current) return
        // Seek to the expected position at this moment
        if (data.playState.currentTime > 0) {
          howlRef.current.seek(data.playState.currentTime)
          setCurrentTime(data.playState.currentTime)
        }
        if (howlRef.current.rate() !== 1) howlRef.current.rate(1)
        if (soundIdRef.current !== undefined) {
          howlRef.current.play(soundIdRef.current)
        } else {
          soundIdRef.current = howlRef.current.play()
        }
        // Keep roomStore.playState in sync for recovery effect
        useRoomStore.getState().updateRoom({
          playState: {
            isPlaying: data.playState.isPlaying,
            currentTime: data.playState.currentTime,
            serverTimestamp: data.playState.serverTimestamp,
          },
        })
      })
    }

    // -- NEW TRACK (PLAYER_PLAY) ---------------------------------------------
    // When a new track loads, cancel any pending action from the previous track
    // so it doesn't accidentally seek/pause/resume the new Howl instance.
    // Also set a no-sync window to let the audio buffer stabilise.
    const onPlay = () => {
      clearScheduled()
      ++actionIdRef.current // invalidate any pending stale callbacks
      largeDriftCountRef.current = 0
      trackStartTimeRef.current = Date.now()
      noSyncUntilRef.current = Date.now() + SYNC_INITIAL_WINDOW_MS
    }

    // -- SYNC RESPONSE (lazy drift correction) ------------------------------
    // Only correct when drift exceeds a generous 5s threshold, and only
    // after 2 consecutive confirmations.  The initial no-sync window
    // suppresses all corrections on a new track.
    const onSyncResponse = (data: {
      currentTime: number
      isPlaying: boolean
      serverTimestamp: number
      track: Track | null
    }) => {
      const { room: syncRoom } = useRoomStore.getState()
      if (!syncRoom) return

      // 服务端权威曲目与本地不一致 → 本地漏收了切歌事件（弱网半断连/页面冻结/
      // 媒体请求卡死）。位置漂移校正无法发现这类脱钩，必须按权威曲目重载。
      // 另外，同一曲目但本地播放器根本不可用（没有 Howl / 时长为 0 = 从未加载成功）
      // 时也要重建 —— 否则媒体请求挂起后永远停在"有曲目、没声音、按钮无效"。
      const playerState = usePlayerStore.getState()
      const playerTrackId = playerState.currentTrack?.id ?? null
      const streamRefreshed = shouldReloadOnRefreshedStream(playerState.currentTrack, data.track)
      const localUnusable = !howlRef.current || !howlRef.current.isUsable() || playerState.duration <= 0
      if (data.track && (data.track.id !== playerTrackId || localUnusable || streamRefreshed)) {
        console.warn('Playback desync detected via sync response, reloading authoritative track:', data.track.title)
        largeDriftCountRef.current = 0
        trackStartTimeRef.current = Date.now()
        noSyncUntilRef.current = Date.now() + SYNC_INITIAL_WINDOW_MS
        onSyncTrack?.({
          track: data.track,
          currentTime: data.currentTime,
          isPlaying: data.isPlaying,
          serverTimestamp: data.serverTimestamp,
        })
        return
      }

      // 同步响应同时带回权威播放状态，供对账看门狗估算应播位置
      useRoomStore.getState().updateRoom({
        playState: {
          isPlaying: data.isPlaying,
          currentTime: data.currentTime,
          serverTimestamp: data.serverTimestamp,
        },
      })

      // No-sync window: let the audio buffer stabilise first
      if (Date.now() < noSyncUntilRef.current) return

      if (!howlRef.current) return
      if (!howlRef.current.playing()) return

      // Conductor (hostId) is the authoritative playback source — skip
      // drift correction to avoid a feedback loop.
      const myId = storage.getUserId()
      if (syncRoom?.hostId === myId) return

      // Estimate the expected position at this moment
      const networkDelaySec = Math.max(
        0,
        Math.min(MAX_NETWORK_DELAY_S, (getServerTime() - data.serverTimestamp) / 1000),
      )
      const expectedTime = data.currentTime + (data.isPlaying ? networkDelaySec : 0)

      const currentSeek = howlRef.current.seek() as number
      const drift = currentSeek - expectedTime

      usePlayerStore.getState().setSyncDrift(0)

      if (Math.abs(drift) >= SYNC_HARD_SEEK_THRESHOLD_S) {
        largeDriftCountRef.current++
        if (largeDriftCountRef.current >= 2) {
          // Confirmed: large sustained drift — hard seek
          largeDriftCountRef.current = 0
          howlRef.current.seek(expectedTime)
          if (howlRef.current.rate() !== 1) howlRef.current.rate(1)
        }
      } else {
        // Within acceptable range — reset counter and ensure normal rate
        largeDriftCountRef.current = 0
        if (howlRef.current.rate() !== 1) howlRef.current.rate(1)
      }
    }

    socket.on(EVENTS.PLAYER_SEEK, onSeek)
    socket.on(EVENTS.PLAYER_PAUSE, onPause)
    socket.on(EVENTS.PLAYER_RESUME, onResume)
    socket.on(EVENTS.PLAYER_PLAY, onPlay)
    socket.on(EVENTS.PLAYER_SYNC_RESPONSE, onSyncResponse)

    return () => {
      clearScheduled()
      socket.off(EVENTS.PLAYER_SEEK, onSeek)
      socket.off(EVENTS.PLAYER_PAUSE, onPause)
      socket.off(EVENTS.PLAYER_RESUME, onResume)
      socket.off(EVENTS.PLAYER_PLAY, onPlay)
      socket.off(EVENTS.PLAYER_SYNC_RESPONSE, onSyncResponse)
    }
  }, [socket, howlRef, soundIdRef, loadTrack, setCurrentTime, onSyncTrack])

  // -----------------------------------------------------------------------
  // Periodic sync request (client-initiated drift correction).
  // Host skips: it is the authoritative source and reports its own position.
  // -----------------------------------------------------------------------
  useEffect(() => {
    const interval = setInterval(() => {
      const { room: r2 } = useRoomStore.getState()
      const myId = storage.getUserId()
      if (r2?.hostId !== myId) {
        socket.emit(EVENTS.PLAYER_SYNC_REQUEST)
      }
    }, SYNC_REQUEST_INTERVAL_MS)
    return () => clearInterval(interval)
  }, [socket])

  // -----------------------------------------------------------------------
  // Conductor progress reporting (keeps server-side playState accurate for
  // mid-song joiners and reconnection recovery).
  // Adaptive: fast interval (2s) for the first 10s of a new track,
  // then slows to the normal interval (5s) to reduce overhead.
  // -----------------------------------------------------------------------
  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null

    const report = () => {
      const { room } = useRoomStore.getState()
      const myId = storage.getUserId()
      if (room?.hostId === myId && howlRef.current?.playing()) {
        socket.emit(EVENTS.PLAYER_SYNC, {
          currentTime: howlRef.current.seek() as number,
          hostServerTime: getServerTime(),
        })
      }
      // Schedule next report — fast if within the initial window, slow otherwise
      const elapsed = Date.now() - trackStartTimeRef.current
      const interval =
        elapsed < CONDUCTOR_REPORT_FAST_DURATION_MS ? CONDUCTOR_REPORT_FAST_INTERVAL_MS : CONDUCTOR_REPORT_INTERVAL_MS
      timerId = setTimeout(report, interval)
    }

    // When the tab returns from background, immediately send a conductor report
    // so the server's playState is refreshed after potential setTimeout throttling.
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      const { room: r } = useRoomStore.getState()
      const myId = storage.getUserId()
      if (r?.hostId === myId && howlRef.current?.playing()) {
        socket.emit(EVENTS.PLAYER_SYNC, {
          currentTime: howlRef.current.seek() as number,
          hostServerTime: getServerTime(),
        })
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    timerId = setTimeout(report, CONDUCTOR_REPORT_FAST_INTERVAL_MS)

    return () => {
      if (timerId) clearTimeout(timerId)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [socket, howlRef])
}
