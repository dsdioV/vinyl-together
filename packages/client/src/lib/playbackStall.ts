/**
 * 播放中途卡顿检测与本地恢复判定（纯逻辑）。
 *
 * 为什么不能直接用 rAF 计时后跳歌：
 * 1. 页面切后台或锁屏时 `requestAnimationFrame` 会暂停，回到前台第一帧的
 *    `now - since` 必然大于 8 秒，会把正常锁屏误判成卡死并切掉全房间的歌。
 * 2. 即便前台真的流中断（例如 CDN 断开），先在当前位置本地重载 1–2 次
 *    比立刻全房间切歌温和得多，且对非房主听众同样有效。
 */

/** 前台连续处于播放状态但进度不前进超过该时长，判定为流卡顿 */
export const STALLED_TIMEOUT_MS = 8_000

/** 认为进度发生实质前进的最小位移（秒） */
export const STALL_POSITION_EPSILON_S = 0.05

/** 切歌前允许在同一曲目上尝试本地重载恢复的上限 */
export const MAX_STALL_LOCAL_RELOADS = 2

/** 本地恢复后顺利播满该秒数，重置失败计数 */
export const STALL_RECOVERY_RESET_PROGRESS_S = 3

export interface StallTrackerState {
  lastSeek: number
  since: number
}

export function createStallTracker(): StallTrackerState {
  return { lastSeek: -1, since: 0 }
}

export function evaluatePlaybackStall(
  state: StallTrackerState,
  input: {
    seek: number
    now: number
    isVisible: boolean
    timeoutMs?: number
  },
): { stalled: boolean; nextState: StallTrackerState } {
  if (!input.isVisible) {
    return { stalled: false, nextState: createStallTracker() }
  }

  const timeoutMs = input.timeoutMs ?? STALLED_TIMEOUT_MS
  if (state.lastSeek < 0 || Math.abs(input.seek - state.lastSeek) >= STALL_POSITION_EPSILON_S) {
    return {
      stalled: false,
      nextState: { lastSeek: input.seek, since: input.now },
    }
  }

  if (state.since === 0) {
    return {
      stalled: false,
      nextState: { lastSeek: input.seek, since: input.now },
    }
  }

  if (input.now - state.since > timeoutMs) {
    return {
      stalled: true,
      nextState: createStallTracker(),
    }
  }

  return { stalled: false, nextState: state }
}

export type StallRecoveryAction = 'reload' | 'skip'

export function decideStallRecovery(
  attemptsSoFar: number,
  maxLocalReloads: number = MAX_STALL_LOCAL_RELOADS,
): { action: StallRecoveryAction; nextAttempts: number } {
  if (attemptsSoFar < maxLocalReloads) {
    return { action: 'reload', nextAttempts: attemptsSoFar + 1 }
  }
  return { action: 'skip', nextAttempts: attemptsSoFar }
}
