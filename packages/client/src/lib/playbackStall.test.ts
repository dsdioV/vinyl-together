import { describe, expect, it } from 'vitest'
import {
  MAX_STALL_LOCAL_RELOADS,
  STALLED_TIMEOUT_MS,
  createStallTracker,
  decideStallRecovery,
  evaluatePlaybackStall,
} from './playbackStall'

describe('evaluatePlaybackStall', () => {
  it('does not flag stall while playback position advances', () => {
    let state = createStallTracker()
    const r1 = evaluatePlaybackStall(state, { seek: 10, now: 1_000, isVisible: true })
    expect(r1.stalled).toBe(false)
    state = r1.nextState

    const r2 = evaluatePlaybackStall(state, { seek: 11.2, now: 1_000 + STALLED_TIMEOUT_MS + 5_000, isVisible: true })
    expect(r2.stalled).toBe(false)
    expect(r2.nextState.lastSeek).toBe(11.2)
  })

  it('flags stall in foreground when position stays frozen past timeout', () => {
    let state = createStallTracker()
    state = evaluatePlaybackStall(state, { seek: 88, now: 1_000, isVisible: true }).nextState

    const before = evaluatePlaybackStall(state, { seek: 88.01, now: 1_000 + STALLED_TIMEOUT_MS, isVisible: true })
    expect(before.stalled).toBe(false)

    const after = evaluatePlaybackStall(before.nextState, {
      seek: 88.01,
      now: 1_000 + STALLED_TIMEOUT_MS + 1,
      isVisible: true,
    })
    expect(after.stalled).toBe(true)
    expect(after.nextState).toEqual(createStallTracker())
  })

  it('never counts hidden/locked-screen time toward stall timeout', () => {
    let state = createStallTracker()
    state = evaluatePlaybackStall(state, { seek: 30, now: 1_000, isVisible: true }).nextState

    // Tab goes hidden for 30s while screen is locked
    const hidden = evaluatePlaybackStall(state, { seek: 30, now: 31_000, isVisible: false })
    expect(hidden.stalled).toBe(false)
    expect(hidden.nextState).toEqual(createStallTracker())

    // First foreground frame after waking up must start a fresh baseline instead of skipping
    const woke = evaluatePlaybackStall(hidden.nextState, { seek: 30, now: 31_500, isVisible: true })
    expect(woke.stalled).toBe(false)
    expect(woke.nextState).toEqual({ lastSeek: 30, since: 31_500 })
  })
})

describe('decideStallRecovery', () => {
  it('reloads locally up to MAX_STALL_LOCAL_RELOADS before escalating to skip', () => {
    const first = decideStallRecovery(0)
    expect(first).toEqual({ action: 'reload', nextAttempts: 1 })

    const second = decideStallRecovery(first.nextAttempts)
    expect(second).toEqual({ action: 'reload', nextAttempts: 2 })

    const exhausted = decideStallRecovery(MAX_STALL_LOCAL_RELOADS)
    expect(exhausted).toEqual({ action: 'skip', nextAttempts: MAX_STALL_LOCAL_RELOADS })
  })
})
