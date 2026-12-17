import { describe, expect, it, vi } from 'vitest'
import type { MusicSource, Track } from '@music-together/shared'
import {
  classifyExternalMatch,
  matchExternalTrack,
  scoreExternalTrackCandidate,
  type ExternalTrackScore,
} from './externalTrackMatchService.js'

let sequence = 0

function makeTrack(
  title: string,
  artist: string[],
  duration: number,
  source: MusicSource = 'netease',
  overrides: Partial<Track> = {},
): Track {
  sequence += 1
  return {
    id: `id-${sequence}`,
    title,
    artist,
    album: 'Test Album',
    duration,
    cover: '',
    source,
    sourceId: `source-${sequence}`,
    urlId: `url-${sequence}`,
    ...overrides,
  }
}

function scoreOf(
  ref: Parameters<typeof scoreExternalTrackCandidate>[0],
  cand: Track,
): ReturnType<typeof scoreExternalTrackCandidate> {
  return scoreExternalTrackCandidate(ref, cand)
}

const close = (actual: number, expected: number) => expect(actual).toBeCloseTo(expected, 4)

describe('scoreExternalTrackCandidate — title and artist normalization', () => {
  it('matches Traditional and Simplified Chinese titles and artists as exact', () => {
    const ref = { title: '說好的幸福呢', artist: ['周杰倫'], duration: 246 }
    const cand = makeTrack('说好的幸福呢', ['周杰伦'], 246)

    const result = scoreOf(ref, cand)
    expect(result.titleSim).toBe(1)
    expect(result.artistSim).toBe(1)
    expect(result.durationDiff).toBe(0)
    expect(result.versionPenalty).toBe(0)
    expect(result.score).toBe(1)
    expect(classifyExternalMatch(result)).toBe('exact')
  })

  it.each([
    ['Hello (Official Video)', 'Hello'],
    ['Hello [Official Audio]', 'Hello'],
    ['Hello (Official Music Video)', 'Hello'],
    ['Hello (Remastered 2011)', 'Hello'],
    ['Hello (2011 Remaster)', 'Hello'],
    ['Hello (Album Version)', 'Hello'],
    ['Hello - Remastered 2011', 'Hello'],
    ['Hello - Official Audio', 'Hello'],
    ['Hello - Official Lyric Video', 'Hello'],
  ])('treats noise variant %j as the same song as %j', (noisy, clean) => {
    const ref = { title: noisy, artist: ['Adele'], duration: 295 }
    const cand = makeTrack(clean, ['Adele'], 295)
    const forward = scoreOf(ref, cand)
    expect(forward.titleSim).toBe(1)
    expect(forward.score).toBe(1)
    expect(classifyExternalMatch(forward)).toBe('exact')

    const reverse = scoreOf({ title: clean, artist: ['Adele'], duration: 295 }, makeTrack(noisy, ['Adele'], 295))
    expect(reverse.titleSim).toBe(1)
    expect(reverse.score).toBe(1)
  })

  it('removes featuring credits from the title and adds featured artists to the reference set', () => {
    const ref = { title: 'Song (feat. Guest)', artist: ['Main Artist'], duration: 200 }
    const cand = makeTrack('Song', ['Main Artist', 'Guest'], 200)

    const result = scoreOf(ref, cand)
    expect(result.titleSim).toBe(1)
    expect(result.artistSim).toBe(1)
    expect(result.score).toBe(1)
    expect(classifyExternalMatch(result)).toBe('exact')
  })

  it.each(['feat.', 'ft.', 'featuring'])('lifts a trailing %s credit from the candidate title', (marker) => {
    const ref = { title: 'Duet', artist: ['Main Artist', 'Guest B'], duration: 180 }
    const cand = makeTrack(`Duet ${marker} Guest B`, ['Main Artist'], 180)

    const result = scoreOf(ref, cand)
    expect(result.titleSim).toBe(1)
    expect(result.artistSim).toBe(1)
    expect(classifyExternalMatch(result)).toBe('exact')
  })

  it('splits artists on slash, ampersand, commas, cross, feat/ft/with and de-duplicates', () => {
    const ref = {
      title: 'Together',
      artist: ['A / B & C, D、E，F × G feat. H ft. I with J', 'A'],
      duration: 200,
    }
    const cand = makeTrack('Together', ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'A'], 200)

    const result = scoreOf(ref, cand)
    expect(result.titleSim).toBe(1)
    expect(result.artistSim).toBe(1)
    expect(result.score).toBe(1)
    expect(classifyExternalMatch(result)).toBe('exact')
  })

  it('keeps Latin names such as "Within Temptation" intact when splitting on with', () => {
    const ref = { title: 'Ice Queen', artist: ['Within Temptation'], duration: 300 }
    const cand = makeTrack('Ice Queen', ['Within Temptation'], 300)

    const result = scoreOf(ref, cand)
    expect(result.artistSim).toBe(1)
    expect(classifyExternalMatch(result)).toBe('exact')
  })

  it('penalizes artist lists of very different sizes in both directions', () => {
    const ref = { title: 'Hello', artist: ['Adele'], duration: 295 }
    const cand = makeTrack('Hello', ['Adele', 'Zz Top'], 295)

    const result = scoreOf(ref, cand)
    expect(result.titleSim).toBe(1)
    close(result.artistSim, 0.75)
    close(result.score, 0.925)
    expect(classifyExternalMatch(result)).toBe('fuzzy')
  })
})

describe('scoreExternalTrackCandidate — version penalties', () => {
  it('penalizes a Live candidate when the reference is the original', () => {
    const ref = { title: 'Rolling in the Deep', artist: ['Adele'], duration: 228 }
    const cand = makeTrack('Rolling in the Deep (Live)', ['Adele'], 228)

    const result = scoreOf(ref, cand)
    expect(result.versionPenalty).toBe(0.25)
    close(result.titleSim, 0.8889)
    expect(result.artistSim).toBe(1)
    close(result.score, 0.6889)
    expect(classifyExternalMatch(result)).toBe('fuzzy')
  })

  it('penalizes a Remix candidate when the reference is the original', () => {
    const ref = { title: 'Rolling in the Deep', artist: ['Adele'], duration: 228 }
    const cand = makeTrack('Rolling in the Deep - Remix', ['Adele'], 228)

    const result = scoreOf(ref, cand)
    expect(result.versionPenalty).toBe(0.25)
    expect(result.score).toBeLessThanOrEqual(0.7)
    expect(classifyExternalMatch(result)).not.toBe('exact')
  })

  it('penalizes an original candidate less when the reference carries the Live tag', () => {
    const ref = { title: 'Rolling in the Deep (Live)', artist: ['Adele'], duration: 228 }
    const cand = makeTrack('Rolling in the Deep', ['Adele'], 228)

    const result = scoreOf(ref, cand)
    expect(result.versionPenalty).toBe(0.15)
    close(result.titleSim, 0.8889)
    close(result.score, 0.7889)
    expect(classifyExternalMatch(result)).toBe('fuzzy')
  })

  it('applies no penalty when both sides carry a version tag', () => {
    const ref = { title: 'Rolling in the Deep (Live)', artist: ['Adele'], duration: 228 }
    const cand = makeTrack('Rolling in the Deep (Live)', ['Adele'], 228)

    const result = scoreOf(ref, cand)
    expect(result.versionPenalty).toBe(0)
    expect(result.titleSim).toBe(1)
    expect(result.score).toBe(1)
    expect(classifyExternalMatch(result)).toBe('exact')
  })
})

describe('scoreExternalTrackCandidate — duration handling', () => {
  const base = { title: 'Perfect', artist: ['Ed Sheeran'], duration: 240 }

  it.each([
    [0, 1],
    [3, 1],
    [4, 0.9912],
    [10, 0.9382],
    [11, 0.9294],
    [19, 0.8588],
    [20, 0.85],
    [25, 0.85],
  ])('duration difference %i s yields score %s', (diff, expectedScore) => {
    const cand = makeTrack('Perfect', ['Ed Sheeran'], 240 + diff)
    const result = scoreOf(base, cand)
    expect(result.durationDiff).toBe(diff)
    expect(result.versionPenalty).toBe(0)
    close(result.score, expectedScore)
  })

  it('accepts an exact title/artist with a difference up to 10 s as exact, but not 11 s', () => {
    const atTen = scoreOf(base, makeTrack('Perfect', ['Ed Sheeran'], 250))
    expect(atTen.durationDiff).toBe(10)
    expect(classifyExternalMatch(atTen)).toBe('exact')

    const atEleven = scoreOf(base, makeTrack('Perfect', ['Ed Sheeran'], 251))
    expect(atEleven.durationDiff).toBe(11)
    expect(atEleven.score).toBeGreaterThan(0.9)
    expect(classifyExternalMatch(atEleven)).toBe('fuzzy')
  })

  it('scores the full duration weight once the difference reaches 20 s', () => {
    const atTwenty = scoreOf(base, makeTrack('Perfect', ['Ed Sheeran'], 260))
    const atForty = scoreOf(base, makeTrack('Perfect', ['Ed Sheeran'], 280))
    expect(atTwenty.score).toBe(0.85)
    expect(atForty.score).toBe(0.85)
    expect(classifyExternalMatch(atTwenty)).toBe('fuzzy')
  })

  it('treats unknown reference duration as neutral and still allows exact', () => {
    const cand = makeTrack('Perfect', ['Ed Sheeran'], 240)
    const result = scoreOf({ title: 'Perfect', artist: ['Ed Sheeran'] }, cand)
    expect(result.durationDiff).toBeNull()
    close(result.score, 0.925)
    expect(classifyExternalMatch(result)).toBe('exact')
  })

  it('treats candidate duration 0 as unknown and still allows exact', () => {
    const ref = { title: 'Perfect', artist: ['Ed Sheeran'], duration: 240 }
    const result = scoreOf(ref, makeTrack('Perfect', ['Ed Sheeran'], 0))
    expect(result.durationDiff).toBeNull()
    close(result.score, 0.925)
    expect(classifyExternalMatch(result)).toBe('exact')
  })

  it('keeps neutral duration when both sides are unknown', () => {
    const result = scoreOf(
      { title: 'Perfect', artist: ['Ed Sheeran'], duration: 0 },
      makeTrack('Perfect', ['Ed Sheeran'], 0),
    )
    expect(result.durationDiff).toBeNull()
    close(result.score, 0.925)
  })
})

describe('scoreExternalTrackCandidate — missing artist information', () => {
  it('uses artistSim 0.5 when the reference has no artists, which can only be fuzzy', () => {
    const ref = { title: 'Instrumental Piece', artist: '', duration: 200 }
    const cand = makeTrack('Instrumental Piece', ['Some Composer'], 200)

    const result = scoreOf(ref, cand)
    expect(result.titleSim).toBe(1)
    expect(result.artistSim).toBe(0.5)
    close(result.score, 0.85)
    expect(classifyExternalMatch(result)).toBe('fuzzy')
  })

  it('uses artistSim 0.5 when the candidate has no artists', () => {
    const ref = { title: 'Instrumental Piece', artist: ['Composer'], duration: 200 }
    const cand = makeTrack('Instrumental Piece', [], 200)

    const result = scoreOf(ref, cand)
    expect(result.artistSim).toBe(0.5)
    close(result.score, 0.85)
    expect(classifyExternalMatch(result)).toBe('fuzzy')
  })

  it('treats an empty artist array as missing and ignores placeholder names', () => {
    const ref = { title: 'Instrumental Piece', artist: [], duration: 200 }
    const cand = makeTrack('Instrumental Piece', ['未知艺术家'], 200)
    expect(scoreOf(ref, cand).artistSim).toBe(0.5)
  })
})

describe('classifyExternalMatch', () => {
  const perfect: ExternalTrackScore = {
    score: 1,
    titleSim: 1,
    artistSim: 1,
    durationDiff: 0,
    versionPenalty: 0,
  }

  it('requires every exact gate at its inclusive boundary', () => {
    expect(classifyExternalMatch({ ...perfect, titleSim: 0.95, artistSim: 0.8, score: 0.85, durationDiff: 10 })).toBe(
      'exact',
    )
    expect(classifyExternalMatch({ ...perfect, durationDiff: null })).toBe('exact')
  })

  it('never classifies a version-penalized candidate as exact', () => {
    const result = classifyExternalMatch({ ...perfect, versionPenalty: 0.15 })
    expect(result).toBe('fuzzy')
    expect(classifyExternalMatch({ ...perfect, versionPenalty: 0.25 })).toBe('fuzzy')
  })

  it('falls back to fuzzy when the duration gap exceeds 10 s despite a high score', () => {
    expect(classifyExternalMatch({ ...perfect, score: 0.9, durationDiff: 10.5 })).toBe('fuzzy')
  })

  it('requires titleSim >= 0.95 and artistSim >= 0.8 and score >= 0.85 for exact', () => {
    expect(classifyExternalMatch({ ...perfect, titleSim: 0.9499 })).toBe('fuzzy')
    expect(classifyExternalMatch({ ...perfect, artistSim: 0.7999 })).toBe('fuzzy')
    expect(classifyExternalMatch({ ...perfect, score: 0.8499 })).toBe('fuzzy')
  })

  it('accepts fuzzy at the inclusive thresholds and rejects just below them', () => {
    const fuzzyBase: ExternalTrackScore = {
      score: 0.55,
      titleSim: 0.55,
      artistSim: 0.35,
      durationDiff: null,
      versionPenalty: 0,
    }
    expect(classifyExternalMatch(fuzzyBase)).toBe('fuzzy')
    expect(classifyExternalMatch({ ...fuzzyBase, score: 0.5499 })).toBe('unmatched')
    expect(classifyExternalMatch({ ...fuzzyBase, score: 0.8, titleSim: 0.5499 })).toBe('unmatched')
    expect(classifyExternalMatch({ ...fuzzyBase, score: 0.8, artistSim: 0.3499 })).toBe('unmatched')
  })

  it('returns unmatched for low scores', () => {
    expect(
      classifyExternalMatch({ score: 0.2, titleSim: 0.2, artistSim: 0.3, durationDiff: 30, versionPenalty: 0.25 }),
    ).toBe('unmatched')
  })
})

type SearchMock = ReturnType<typeof vi.fn<(source: MusicSource, keyword: string, limit: number) => Promise<Track[]>>>

function createSearch(handler: (source: MusicSource, keyword: string, limit: number) => Promise<Track[]> | Track[]) {
  return vi.fn(
    async (source: MusicSource, keyword: string, limit: number): Promise<Track[]> => handler(source, keyword, limit),
  ) as SearchMock
}

describe('matchExternalTrack — search orchestration', () => {
  it('searches preferred sources in order with the cleaned title and primary artist', async () => {
    const search = createSearch(() => [])
    const result = await matchExternalTrack(
      { title: '說好的幸福呢 (Official Video) feat. 某人', artist: '周杰倫', duration: 246 },
      { preferredSources: ['netease', 'tencent', 'netease', 'youtube'], search },
    )

    expect(result).toEqual({ track: null, confidence: 'unmatched', score: 0, candidates: [] })
    expect(search.mock.calls.map(([source]) => source)).toEqual(['netease', 'tencent', 'youtube'])
    for (const [, keyword, limit] of search.mock.calls) {
      expect(keyword).toBe('说好的幸福呢 周杰伦')
      expect(limit).toBe(8)
    }
  })

  it('defaults to the shared preferred sources and the default limit of 8', async () => {
    const search = createSearch(() => [])
    await matchExternalTrack({ title: 'Hello', artist: 'Adele' }, { search })

    expect(search.mock.calls.map(([source]) => source)).toEqual(['netease', 'tencent', 'kugou', 'youtube'])
    for (const [, keyword, limit] of search.mock.calls) {
      expect(keyword).toBe('Hello adele')
      expect(limit).toBe(8)
    }
  })

  it('omits the artist from the keyword when none is provided and respects a custom limit', async () => {
    const search = createSearch(() => [])
    await matchExternalTrack({ title: '  Lonely   Title  ' }, { preferredSources: ['kugou'], search, limit: 3 })

    expect(search.mock.calls).toEqual([['kugou', 'Lonely Title', 3]])
  })

  it('returns unmatched immediately when preferredSources is empty', async () => {
    const search = createSearch(() => [makeTrack('Hello', ['Adele'], 295)])
    const result = await matchExternalTrack({ title: 'Hello', artist: 'Adele' }, { preferredSources: [], search })
    expect(result).toEqual({ track: null, confidence: 'unmatched', score: 0, candidates: [] })
    expect(search).not.toHaveBeenCalled()
  })

  it('returns an exact best match from the results', async () => {
    const best = makeTrack('说好的幸福呢', ['周杰伦'], 246, 'tencent')
    const search = createSearch((source) => (source === 'tencent' ? [best] : []))
    const result = await matchExternalTrack(
      { title: '說好的幸福呢 (Official Video)', artist: ['周杰倫'], duration: 246 },
      { preferredSources: ['netease', 'tencent'], search },
    )

    expect(result.track).toBe(best)
    expect(result.confidence).toBe('exact')
    expect(result.score).toBe(1)
    expect(result.candidates).toEqual([best])
  })

  it('returns a fuzzy best match with track populated', async () => {
    const live = makeTrack('Rolling in the Deep (Live)', ['Adele'], 228, 'netease')
    const search = createSearch(() => [live])
    const result = await matchExternalTrack(
      { title: 'Rolling in the Deep', artist: ['Adele'], duration: 228 },
      { preferredSources: ['netease'], search },
    )

    expect(result.confidence).toBe('fuzzy')
    expect(result.track).toBe(live)
    expect(result.score).toBeCloseTo(0.6889, 4)
    expect(result.candidates).toEqual([live])
  })

  it('keeps track null for an unmatched best while still returning scored candidates', async () => {
    const zebra = makeTrack('Zebra', ['Different Person'], 300, 'netease')
    const search = createSearch(() => [zebra])
    const result = await matchExternalTrack(
      { title: 'Completely Unknown Song', artist: ['Nobody At All'], duration: 123 },
      { preferredSources: ['netease'], search },
    )

    expect(result.confidence).toBe('unmatched')
    expect(result.track).toBeNull()
    expect(result.score).toBeLessThan(0.55)
    expect(result.candidates).toEqual([zebra])
  })
})

describe('matchExternalTrack — ranking, ties and de-duplication', () => {
  it('orders by score, breaks ties by preferredSources order and returns at most 3 distinct candidates', async () => {
    const exactNetease = makeTrack('Perfect', ['Ed Sheeran'], 240, 'netease', { sourceId: 'n-exact' })
    const exactNeteaseRepeated = makeTrack('Perfect', ['Ed Sheeran'], 240, 'netease', { sourceId: 'n-exact' })
    const exactTencent = makeTrack('Perfect', ['Ed Sheeran'], 240, 'tencent', { sourceId: 't-exact' })
    const acousticKugou = makeTrack('Perfect (Acoustic)', ['Ed Sheeran'], 240, 'kugou', { sourceId: 'k-acoustic' })
    const liveKugou = makeTrack('Perfect (Live)', ['Ed Sheeran'], 240, 'kugou', { sourceId: 'k-live' })
    const unrelatedYoutube = makeTrack('Zebra', ['Different Person'], 300, 'youtube', { sourceId: 'y-zebra' })

    const search = createSearch((source) => {
      if (source === 'netease') return [exactNetease, unrelatedYoutube, exactNeteaseRepeated]
      if (source === 'tencent') return [exactTencent]
      if (source === 'kugou') return [liveKugou, acousticKugou]
      return [unrelatedYoutube]
    })

    const result = await matchExternalTrack(
      { title: 'Perfect', artist: ['Ed Sheeran'], duration: 240 },
      { preferredSources: ['netease', 'tencent', 'kugou', 'youtube'], search },
    )

    expect(result.confidence).toBe('exact')
    expect(result.score).toBe(1)
    // The first occurrence in original candidate order wins the duplicate within netease.
    expect(result.track).toBe(exactNetease)
    expect(result.candidates).toHaveLength(3)
    expect(result.candidates[0]).toBe(exactNetease)
    expect(result.candidates[1]).toBe(exactTencent)
    expect(result.candidates[2].source).toBe('kugou')
    expect(['k-acoustic', 'k-live']).toContain(result.candidates[2].sourceId)
    expect(result.candidates.some((track) => track.source === 'youtube' || track.sourceId === 'y-zebra')).toBe(false)
  })

  it('prefers whichever source is earlier in preferredSources on an exact tie', async () => {
    const neteaseTrack = makeTrack('Tie Song', ['Tie Artist'], 200, 'netease', { sourceId: 'tie-netease' })
    const tencentTrack = makeTrack('Tie Song', ['Tie Artist'], 200, 'tencent', { sourceId: 'tie-tencent' })
    const kugouTrack = makeTrack('Tie Song', ['Tie Artist'], 200, 'kugou', { sourceId: 'tie-kugou' })
    const search = createSearch((source) => {
      if (source === 'netease') return [neteaseTrack]
      if (source === 'tencent') return [tencentTrack]
      if (source === 'kugou') return [kugouTrack]
      return []
    })
    const ref = { title: 'Tie Song', artist: ['Tie Artist'], duration: 200 }

    const tencentFirst = await matchExternalTrack(ref, { preferredSources: ['tencent', 'netease', 'kugou'], search })
    expect(tencentFirst.track).toBe(tencentTrack)
    expect(tencentFirst.candidates).toEqual([tencentTrack, neteaseTrack, kugouTrack])
    expect(tencentFirst.score).toBe(1)

    const kugouFirst = await matchExternalTrack(ref, { preferredSources: ['kugou', 'netease', 'tencent'], search })
    expect(kugouFirst.track).toBe(kugouTrack)
    expect(kugouFirst.candidates).toEqual([kugouTrack, neteaseTrack, tencentTrack])
  })

  it('does not depend on which source resolves first', async () => {
    const fast = makeTrack('Race Song', ['Race Artist'], 200, 'tencent', { sourceId: 'race-fast' })
    const slow = makeTrack('Race Song', ['Race Artist'], 200, 'netease', { sourceId: 'race-slow' })
    const search = createSearch(async (source) => {
      if (source === 'netease') {
        await new Promise((resolve) => setTimeout(resolve, 15))
        return [slow]
      }
      return [fast]
    })

    const result = await matchExternalTrack(
      { title: 'Race Song', artist: ['Race Artist'], duration: 200 },
      { preferredSources: ['netease', 'tencent'], search },
    )
    expect(result.track).toBe(slow)
    expect(result.candidates).toEqual([slow, fast])
  })

  it('orders candidates by descending score when sources have different quality', async () => {
    const weak = makeTrack('Perfect (Live)', ['Ed Sheeran'], 240, 'netease', { sourceId: 'weak-live' })
    const strong = makeTrack('Perfect', ['Ed Sheeran'], 240, 'tencent', { sourceId: 'strong-exact' })
    const medium = makeTrack('Perfect', ['Ed Sheeran'], 245, 'kugou', { sourceId: 'medium-off' })
    const search = createSearch((source) => {
      if (source === 'netease') return [weak]
      if (source === 'tencent') return [strong]
      if (source === 'kugou') return [medium]
      return []
    })

    const result = await matchExternalTrack(
      { title: 'Perfect', artist: ['Ed Sheeran'], duration: 240 },
      { preferredSources: ['netease', 'tencent', 'kugou'], search },
    )
    expect(result.track).toBe(strong)
    expect(result.candidates.map((track) => track.sourceId)).toEqual(['strong-exact', 'medium-off', 'weak-live'])
  })
})

describe('matchExternalTrack — failure tolerance', () => {
  it('ignores a rejected source and a synchronously throwing source', async () => {
    const best = makeTrack('Survivor', ['Strong Artist'], 210, 'kugou')
    const search = vi.fn((source: MusicSource, _keyword: string, _limit: number): Promise<Track[]> => {
      if (source === 'netease') return Promise.reject(new Error('netease exploded'))
      if (source === 'tencent') throw new Error('tencent exploded synchronously')
      if (source === 'kugou') return Promise.resolve([best])
      return Promise.resolve([])
    })

    const result = await matchExternalTrack(
      { title: 'Survivor', artist: ['Strong Artist'], duration: 210 },
      {
        preferredSources: ['netease', 'tencent', 'kugou'],
        search: search as unknown as (source: MusicSource, keyword: string, limit: number) => Promise<Track[]>,
      },
    )

    expect(result.track).toBe(best)
    expect(result.confidence).toBe('exact')
    expect(search).toHaveBeenCalledTimes(3)
  })

  it('returns unmatched when every source fails', async () => {
    const search = createSearch(() => Promise.reject(new Error('down')))
    const result = await matchExternalTrack(
      { title: 'Anything', artist: 'Someone' },
      { preferredSources: ['netease', 'tencent'], search },
    )
    expect(result).toEqual({ track: null, confidence: 'unmatched', score: 0, candidates: [] })
  })

  it('tolerates malformed source results and malformed track entries', async () => {
    const good = makeTrack('Good Song', ['Good Artist'], 200, 'netease')
    const search = vi.fn(async (source: MusicSource): Promise<Track[]> => {
      if (source === 'netease') return [null as unknown as Track, { title: 123 } as unknown as Track, good]
      return undefined as unknown as Track[]
    }) as unknown as SearchMock

    const result = await matchExternalTrack(
      { title: 'Good Song', artist: ['Good Artist'], duration: 200 },
      { preferredSources: ['netease', 'tencent'], search },
    )
    expect(result.track).toBe(good)
    expect(result.candidates).toEqual([good])
  })
})
