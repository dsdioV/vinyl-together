import type { Track } from '@music-together/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearLyricMatchCaches,
  hasVersionTag,
  inspectLyricPayload,
  matchBestLyric,
  normalizeMatchText,
  scoreLyricCandidate,
  searchLyricCandidates,
  stripNoiseSuffixes,
  type LyricSearchDeps,
} from './lyricMatchService.js'
import type { LyricResult } from './musicProvider.js'

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 'netease_1',
    title: '鹿港小镇',
    artist: ['罗大佑'],
    album: '之乎者也',
    duration: 256,
    cover: '',
    source: 'netease',
    sourceId: '1001',
    urlId: '1001',
    lyricId: '1001',
    ...overrides,
  }
}

function makeLyric(overrides: Partial<LyricResult> = {}): LyricResult {
  return {
    lyric: '[00:01.00]作词：罗大佑\n[00:15.00]假如你先生来自鹿港小镇\n[00:21.50]请问你是否看见我的爹娘',
    tlyric: '',
    romalrc: '',
    yrc: '',
    ...overrides,
  }
}

function makeDeps(overrides: Partial<LyricSearchDeps> = {}): LyricSearchDeps {
  return {
    searchPlatform: vi.fn().mockResolvedValue([]),
    getLyric: vi.fn().mockResolvedValue({ lyric: '', tlyric: '', romalrc: '', yrc: '' }),
    searchLrclib: vi.fn().mockResolvedValue([]),
    getLrclibExact: vi.fn().mockResolvedValue(null),
    ...overrides,
  }
}

describe('lyricMatchService text & scoring helpers', () => {
  beforeEach(() => {
    clearLyricMatchCaches()
  })

  it('normalizes Traditional Chinese and strips video/remaster noise suffixes', () => {
    expect(stripNoiseSuffixes('鹿港小鎮 (Official Music Video)')).toBe('鹿港小鎮')
    expect(stripNoiseSuffixes('戀曲1990 (2020 Remastered)')).toBe('戀曲1990')
    expect(normalizeMatchText('鹿港小鎮 (Official Audio)')).toBe('鹿港小镇')
    expect(normalizeMatchText('羅大佑')).toBe('罗大佑')
    expect(normalizeMatchText('戀曲1990')).toBe('恋曲1990')
  })

  it('detects version tags (Live / Remix / Cover / 伴奏)', () => {
    expect(hasVersionTag('鹿港小镇 (Live)')).toBe(true)
    expect(hasVersionTag('童年 - 伴奏')).toBe(true)
    expect(hasVersionTag('Song Name (Acoustic Cover)')).toBe(true)
    expect(hasVersionTag('鹿港小鎮')).toBe(false)
    expect(hasVersionTag('Live Forever')).toBe(true) // conservative tag detection
  })

  it('scores Traditional-vs-Simplified same track high and penalizes duration mismatch', () => {
    const good = scoreLyricCandidate(
      { title: '鹿港小鎮', artist: '羅大佑', duration: 256 },
      { title: '鹿港小镇', artist: ['罗大佑'], duration: 257 },
    )
    expect(good.titleSim).toBe(1)
    expect(good.score).toBeGreaterThan(0.95)
    expect(good.durationDiff).toBe(1)

    const longMismatch = scoreLyricCandidate(
      { title: '鹿港小鎮', artist: '羅大佑', duration: 256 },
      { title: '鹿港小镇', artist: ['罗大佑'], duration: 320 },
    )
    expect(longMismatch.durationDiff).toBe(64)
    expect(longMismatch.score).toBeLessThan(good.score)
  })

  it('inspects synced, word-by-word, translation, and plain-text payloads accurately', () => {
    const synced = inspectLyricPayload(
      makeLyric({
        tlyric: '[00:15.00]If your husband comes from Lukang',
        yrc: '[15000,3000](15000,500,0)假',
      }),
    )
    expect(synced.isEmpty).toBe(false)
    expect(synced.hasSynced).toBe(true)
    expect(synced.hasWordByWord).toBe(true)
    expect(synced.hasTranslation).toBe(true)
    expect(synced.previewLines).toEqual(['假如你先生来自鹿港小镇', '请问你是否看见我的爹娘'])

    const plain = inspectLyricPayload({
      lyric: '假如你先生来自鹿港小镇\n请问你是否看见我的爹娘',
      tlyric: '',
      romalrc: '',
      yrc: '',
    })
    expect(plain.isEmpty).toBe(false)
    expect(plain.hasSynced).toBe(false)
    expect(plain.previewLines).toEqual(['假如你先生来自鹿港小镇', '请问你是否看见我的爹娘'])

    const empty = inspectLyricPayload({ lyric: '   ', tlyric: '', romalrc: '', yrc: '' })
    expect(empty.isEmpty).toBe(true)
  })
})

describe('searchLyricCandidates', () => {
  beforeEach(() => {
    clearLyricMatchCaches()
  })

  it('aggregates across platforms and lrclib, tolerates failing sources, and ranks synced above plain text', async () => {
    const deps = makeDeps({
      searchPlatform: vi.fn(async (source) => {
        if (source === 'netease') {
          return [makeTrack({ source: 'netease', lyricId: 'ncm-1', title: '鹿港小镇', artist: ['罗大佑'], duration: 256 })]
        }
        if (source === 'kugou') {
          throw new Error('upstream timeout')
        }
        if (source === 'tencent') {
          return [
            makeTrack({
              source: 'tencent',
              lyricId: 'qq-1',
              title: '鹿港小镇',
              artist: ['罗大佑'],
              duration: 255,
            }),
          ]
        }
        return []
      }),
      searchLrclib: vi.fn().mockResolvedValue([
        {
          id: 42,
          trackName: '鹿港小镇',
          artistName: '罗大佑',
          albumName: '之乎者也',
          duration: 256,
          instrumental: false,
          plainLyrics: '假如你先生来自鹿港小镇\n请问你是否看见我的爹娘',
          syncedLyrics: '',
        },
      ]),
      getLyric: vi.fn(async (source) => {
        if (source === 'netease') return makeLyric({ yrc: '[15000,1000](15000,500,0)假' })
        if (source === 'tencent') return makeLyric({ tlyric: '[00:15.00]translated' })
        return { lyric: '', tlyric: '', romalrc: '', yrc: '' }
      }),
    })

    const results = await searchLyricCandidates({ title: '鹿港小鎮', artist: '羅大佑', duration: 256 }, deps)
    expect(results).toHaveLength(3)
    // Synced results come before LRCLIB plain-text result
    expect(results[0]?.hasSynced).toBe(true)
    expect(results[1]?.hasSynced).toBe(true)
    expect(results[2]?.source).toBe('lrclib')
    expect(results[2]?.hasSynced).toBe(false)
    expect(results[0]?.previewLines).toEqual(['假如你先生来自鹿港小镇', '请问你是否看见我的爹娘'])
  })

  it('excludes candidates whose lyric payload is empty', async () => {
    const deps = makeDeps({
      searchPlatform: vi.fn(async (source) =>
        source === 'netease' ? [makeTrack({ source: 'netease', lyricId: 'empty-1' })] : [],
      ),
      getLyric: vi.fn().mockResolvedValue({ lyric: '', tlyric: '', romalrc: '', yrc: '' }),
    })

    const results = await searchLyricCandidates({ title: '鹿港小鎮', artist: '羅大佑', sources: ['netease'] }, deps)
    expect(results).toEqual([])
  })
})

describe('matchBestLyric', () => {
  beforeEach(() => {
    clearLyricMatchCaches()
  })

  it('rejects Live/Remix versions and candidates exceeding 6s duration diff', async () => {
    const deps = makeDeps({
      searchPlatform: vi.fn(async (source) => {
        if (source === 'netease') {
          return [
            makeTrack({ source: 'netease', lyricId: 'live-1', title: '鹿港小镇 (Live)', duration: 256 }),
            makeTrack({ source: 'netease', lyricId: 'long-1', title: '鹿港小镇', duration: 270 }),
          ]
        }
        return []
      }),
      getLyric: vi.fn().mockResolvedValue(makeLyric()),
    })

    const res = await matchBestLyric({ title: '鹿港小鎮', artist: '羅大佑', duration: 256 }, deps)
    expect(res.matched).toBeNull()
    expect(res.lyric).toBeNull()
  })

  it('prefers synced lyrics over plain text and falls back to plain text when no synced exists', async () => {
    const depsSynced = makeDeps({
      searchPlatform: vi.fn(async (source) => {
        if (source === 'netease') {
          return [makeTrack({ source: 'netease', lyricId: 'ncm-plain', duration: 256 })]
        }
        if (source === 'tencent') {
          return [makeTrack({ source: 'tencent', lyricId: 'qq-synced', duration: 256 })]
        }
        return []
      }),
      getLyric: vi.fn(async (_source, id) => {
        if (id === 'ncm-plain') {
          return { lyric: '假如你先生来自鹿港小镇\n纯文本歌词', tlyric: '', romalrc: '', yrc: '' }
        }
        return makeLyric()
      }),
    })

    const syncedRes = await matchBestLyric({ title: '鹿港小鎮', artist: '羅大佑', duration: 256 }, depsSynced)
    expect(syncedRes.matched?.source).toBe('tencent')
    expect(syncedRes.matched?.hasSynced).toBe(true)

    clearLyricMatchCaches()

    const depsPlainOnly = makeDeps({
      searchPlatform: vi.fn(async (source) =>
        source === 'netease' ? [makeTrack({ source: 'netease', lyricId: 'ncm-plain', duration: 256 })] : [],
      ),
      getLyric: vi.fn().mockResolvedValue({
        lyric: '假如你先生来自鹿港小镇\n纯文本歌词',
        tlyric: '',
        romalrc: '',
        yrc: '',
      }),
    })

    const plainRes = await matchBestLyric({ title: '鹿港小鎮', artist: '羅大佑', duration: 256 }, depsPlainOnly)
    expect(plainRes.matched?.source).toBe('netease')
    expect(plainRes.matched?.hasSynced).toBe(false)
    expect(plainRes.lyric?.lyric).toContain('假如你先生来自鹿港小镇')
  })

  it('respects excludeSource so native fallback skips already-empty source', async () => {
    const searchPlatform = vi.fn().mockResolvedValue([])
    const deps = makeDeps({ searchPlatform })

    await matchBestLyric({ title: '鹿港小镇', artist: '罗大佑', duration: 256, excludeSource: 'tencent' }, deps)
    const calledSources = searchPlatform.mock.calls.map((c) => c[0])
    expect(calledSources).not.toContain('tencent')
    expect(calledSources).toContain('netease')
    expect(calledSources).toContain('kugou')
  })
})
