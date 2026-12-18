import type { Track } from '@music-together/shared'

const RANDOM_COUNT_STORAGE_KEY = 'mt-random-add-count'
export const RANDOM_ADD_MIN = 1
export const RANDOM_ADD_MAX = 50
export const RANDOM_ADD_PRESETS = [1, 3, 5, 10, 20] as const

export function clampRandomAddCount(value: number, max = RANDOM_ADD_MAX): number {
  const upper = Math.max(RANDOM_ADD_MIN, Math.min(RANDOM_ADD_MAX, Math.floor(max)))
  if (!Number.isFinite(value)) return Math.min(5, upper)
  return Math.max(RANDOM_ADD_MIN, Math.min(upper, Math.floor(value)))
}

export function getSavedRandomAddCount(fallback = 5): number {
  try {
    const raw = window.localStorage.getItem(RANDOM_COUNT_STORAGE_KEY)
    if (!raw) return fallback
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed) || parsed < RANDOM_ADD_MIN) return fallback
    return Math.min(RANDOM_ADD_MAX, parsed)
  } catch {
    return fallback
  }
}

export function saveRandomAddCount(count: number): void {
  try {
    const clamped = clampRandomAddCount(count)
    window.localStorage.setItem(RANDOM_COUNT_STORAGE_KEY, String(clamped))
  } catch {
    // 隐私模式或存储不可用时静默忽略
  }
}

/**
 * 从候选歌曲中不重复地随机抽取指定数量（Fisher-Yates 部分洗牌，不修改原数组）。
 */
export function pickRandomTracks(
  candidates: readonly Track[],
  count: number,
  rng: () => number = Math.random,
): Track[] {
  const n = Math.min(candidates.length, Math.max(0, Math.floor(count)))
  if (n === 0) return []

  const pool = candidates.slice()
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rng() * (pool.length - i))
    const tmp = pool[i]!
    pool[i] = pool[j]!
    pool[j] = tmp
  }
  return pool.slice(0, n)
}
