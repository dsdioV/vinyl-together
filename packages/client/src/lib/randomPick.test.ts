import type { Track } from '@music-together/shared'
import { describe, expect, it } from 'vitest'
import { clampRandomAddCount, pickRandomTracks } from './randomPick'

function makeTrack(n: number): Track {
  return {
    id: `id-${n}`,
    title: `Song ${n}`,
    artist: [`Artist ${n}`],
    album: '',
    duration: 200,
    cover: '',
    source: 'netease',
    sourceId: String(n),
    urlId: String(n),
  }
}

describe('randomPick', () => {
  it('picks exact requested unique count without mutating candidates', () => {
    const pool = Array.from({ length: 10 }, (_, i) => makeTrack(i + 1))
    const snapshot = pool.map((t) => t.sourceId)

    const picked = pickRandomTracks(pool, 4, () => 0.5)
    expect(picked).toHaveLength(4)
    expect(new Set(picked.map((t) => t.sourceId)).size).toBe(4)
    expect(pool.map((t) => t.sourceId)).toEqual(snapshot)
  })

  it('caps selection at candidate length and handles zero safely', () => {
    const pool = [makeTrack(1), makeTrack(2)]
    expect(pickRandomTracks(pool, 10)).toHaveLength(2)
    expect(pickRandomTracks(pool, 0)).toEqual([])
    expect(pickRandomTracks([], 5)).toEqual([])
  })

  it('clamps random add count within [1, max]', () => {
    expect(clampRandomAddCount(0)).toBe(1)
    expect(clampRandomAddCount(-3)).toBe(1)
    expect(clampRandomAddCount(999)).toBe(50)
    expect(clampRandomAddCount(12, 8)).toBe(8)
    expect(clampRandomAddCount(Number.NaN)).toBe(5)
  })
})
