// @vitest-environment jsdom
import type { LyricCandidate, LyricOverride, Track } from '@music-together/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/amllParser', () => ({
  parseTTML: vi.fn(() => ({ lines: [] })),
  parseYrc: vi.fn(() => []),
}))

import {
  applyManualLyric,
  formatLyricPillText,
  loadTrackLyric,
  resetTrackLyric,
  updateTrackLyricOffset,
} from './lyricLoader'
import { getTrackLyricKey, pruneLyricOverrides, storage } from './storage'
import { usePlayerStore } from '@/stores/playerStore'
import { useSettingsStore } from '@/stores/settingsStore'

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: 'queue_1',
    title: '鹿港小鎮',
    artist: ['羅大佑'],
    album: '之乎者也',
    duration: 256,
    cover: '',
    source: 'youtube',
    sourceId: 'yt_abc123',
    urlId: 'yt_abc123',
    ...overrides,
  }
}

function jsonResponse(body: unknown, ok = true): Response {
  return new Response(JSON.stringify(body), {
    status: ok ? 200 : 500,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('storage lyric override helpers', () => {
  it('generates stable track keys from source and sourceId', () => {
    expect(getTrackLyricKey(makeTrack({ id: 'q1', source: 'youtube', sourceId: 'vid1' }))).toBe('youtube:vid1')
    expect(getTrackLyricKey(makeTrack({ id: 'q2', source: 'youtube', sourceId: 'vid1' }))).toBe('youtube:vid1')
    expect(getTrackLyricKey({ id: 'local_1', source: 'local', assetId: 'asset_9' })).toBe('local:asset_9')
  })

  it('prunes lyric overrides by most recent savedAt and filters invalid entries', () => {
    const map: Record<string, LyricOverride> = {
      'youtube:a': { source: 'netease', lyricId: '1', offsetMs: 0, savedAt: 100 },
      'youtube:b': { source: 'tencent', lyricId: '2', offsetMs: 500, savedAt: 300 },
      'youtube:c': { source: 'lrclib', lyricId: '3', offsetMs: -500, savedAt: 200 },
      'youtube:bad': { source: 'netease', lyricId: '', offsetMs: 0, savedAt: 999 },
    }

    const pruned = pruneLyricOverrides(map, 2)
    expect(Object.keys(pruned)).toEqual(['youtube:b', 'youtube:c'])
  })
})

describe('lyricLoader', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
    usePlayerStore.getState().reset()
    useSettingsStore.getState().setTtmlEnabled(false)
    useSettingsStore.getState().setLyricAutoMatch(true)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads native lyrics first for netease tracks without calling /lyric/match', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/music/lyric?')) {
        return jsonResponse({
          lyric: '[00:15.00]假如你先生来自鹿港小镇',
          tlyric: '',
          romalrc: '',
          yrc: '',
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    await loadTrackLyric(makeTrack({ source: 'netease', sourceId: '1001', lyricId: '1001' }))

    const state = usePlayerStore.getState()
    expect(state.lyric).toContain('假如你先生来自鹿港小镇')
    expect(state.lyricMeta).toMatchObject({
      source: 'netease',
      lyricId: '1001',
      mode: 'native',
      isPlainText: false,
      persisted: false,
    })
    expect(state.lyricLoading).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('auto-matches YouTube tracks via /api/music/lyric/match when enabled', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/music/lyric/match?')) {
        return jsonResponse({
          matched: {
            source: 'netease',
            lyricId: '1001',
            title: '鹿港小镇',
            artist: ['罗大佑'],
            album: '之乎者也',
            duration: 256,
            hasSynced: true,
            hasWordByWord: false,
            hasTranslation: false,
            previewLines: ['假如你先生来自鹿港小镇'],
            score: 0.97,
          },
          lyric: {
            lyric: '[00:15.00]假如你先生来自鹿港小镇',
            tlyric: '',
            romalrc: '',
            yrc: '',
          },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    await loadTrackLyric(makeTrack({ source: 'youtube', sourceId: 'yt_1' }))

    const state = usePlayerStore.getState()
    expect(state.lyric).toContain('假如你先生来自鹿港小镇')
    expect(state.lyricMeta).toMatchObject({
      source: 'netease',
      lyricId: '1001',
      mode: 'auto-matched',
      isPlainText: false,
    })
    expect(formatLyricPillText(state.lyricMeta, state.lyricOffsetMs)).toBe('网易云')
  })

  it('skips auto-match when lyricAutoMatch setting is turned off', async () => {
    useSettingsStore.getState().setLyricAutoMatch(false)

    await loadTrackLyric(makeTrack({ source: 'youtube', sourceId: 'yt_1' }))

    expect(fetchMock).not.toHaveBeenCalled()
    expect(usePlayerStore.getState().lyricMeta.mode).toBe('none')
    expect(usePlayerStore.getState().lyricLoading).toBe(false)
  })

  it('falls back to cross-platform match with excludeSource when native source has no lyrics', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/music/lyric?source=tencent')) {
        return jsonResponse({ lyric: '', tlyric: '', romalrc: '', yrc: '' })
      }
      if (url.includes('/api/music/lyric/match?')) {
        expect(url).toContain('excludeSource=tencent')
        return jsonResponse({
          matched: {
            source: 'lrclib',
            lyricId: '888',
            title: '鹿港小镇',
            artist: ['罗大佑'],
            album: '',
            duration: 256,
            hasSynced: false,
            hasWordByWord: false,
            hasTranslation: false,
            previewLines: ['假如你先生来自鹿港小镇'],
          },
          lyric: {
            lyric: '假如你先生来自鹿港小镇\n纯文本歌词',
            tlyric: '',
            romalrc: '',
            yrc: '',
          },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    await loadTrackLyric(makeTrack({ source: 'tencent', sourceId: 'qq_1', lyricId: 'qq_1' }))

    const state = usePlayerStore.getState()
    expect(state.lyricMeta).toMatchObject({
      source: 'lrclib',
      lyricId: '888',
      mode: 'auto-matched',
      isPlainText: true,
    })
  })

  it('supports temporary and persisted manual lyric overrides with timing offset', async () => {
    const track = makeTrack({ source: 'youtube', sourceId: 'yt_99' })
    const candidate: LyricCandidate = {
      source: 'kugou',
      lyricId: 'kg_55',
      title: '鹿港小镇',
      artist: ['罗大佑'],
      album: '',
      duration: 256,
      hasSynced: true,
      hasWordByWord: false,
      hasTranslation: false,
      previewLines: ['假如你先生来自鹿港小镇'],
    }

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/music/lyric?source=kugou&lyricId=kg_55')) {
        return jsonResponse({
          lyric: '[00:15.00]假如你先生来自鹿港小镇',
          tlyric: '',
          romalrc: '',
          yrc: '',
        })
      }
      if (url.includes('/api/music/lyric/match?')) {
        return jsonResponse({ matched: null, lyric: null })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    // 1. Temporary override does not persist to localStorage
    const tempOk = await applyManualLyric(track, candidate, { persist: false, offsetMs: 500 })
    expect(tempOk).toBe(true)
    expect(storage.getLyricOverride(getTrackLyricKey(track))).toBeNull()
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(500)
    expect(formatLyricPillText(usePlayerStore.getState().lyricMeta, 500)).toBe('酷狗 · +0.5s')

    // 2. Persisted override writes to localStorage and keeps offset in sync
    const persistOk = await applyManualLyric(track, candidate, { persist: true, offsetMs: 500 })
    expect(persistOk).toBe(true)
    updateTrackLyricOffset(track, -1000)
    expect(storage.getLyricOverride(getTrackLyricKey(track))).toMatchObject({
      source: 'kugou',
      lyricId: 'kg_55',
      offsetMs: -1000,
    })

    // 3. Reloading track picks up saved override + offset directly
    fetchMock.mockClear()
    await loadTrackLyric(track)
    expect(usePlayerStore.getState().lyricMeta).toMatchObject({
      source: 'kugou',
      lyricId: 'kg_55',
      mode: 'manual',
      persisted: true,
    })
    expect(usePlayerStore.getState().lyricOffsetMs).toBe(-1000)

    // 4. Reset removes saved override and reloads default
    await resetTrackLyric(track)
    expect(storage.getLyricOverride(getTrackLyricKey(track))).toBeNull()
  })
})
