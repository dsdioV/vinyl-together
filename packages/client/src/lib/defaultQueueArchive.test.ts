import { describe, expect, it } from 'vitest'
import {
  buildSnapshotFromHistory,
  buildSnapshotFromRoomRefs,
  dedupeRefs,
  formatHistoryAsText,
  historyToDefaultQueueRefs,
  parseSnapshotFile,
  snapshotToJsonString,
} from './defaultQueueArchive.js'
import type { DefaultQueueTrackRef, PlayedTrack, Track } from '@music-together/shared'

const ref = (id: string, overrides?: Partial<DefaultQueueTrackRef>): DefaultQueueTrackRef => ({
  id: `track-${id}`,
  source: 'netease',
  sourceId: `sid-${id}`,
  title: `T ${id}`,
  artist: ['A'],
  ...overrides,
})

const track = (id: string, overrides?: Partial<Track>): Track => ({
  id: `track-${id}`,
  title: `T ${id}`,
  artist: ['A'],
  album: 'Album',
  duration: 180,
  cover: '',
  source: 'netease',
  sourceId: `sid-${id}`,
  urlId: `sid-${id}`,
  ...overrides,
})

const played = (id: string, playedAt: number, overrides?: Partial<Track>): PlayedTrack => ({
  track: track(id, overrides),
  playedAt,
})

describe('dedupeRefs', () => {
  it('dedupes by id and by source:sourceId while keeping first occurrences', () => {
    const { unique, duplicates } = dedupeRefs([
      ref('a'),
      ref('a'), // 同 id
      { ...ref('b'), id: 'track-b2', sourceId: 'sid-a' }, // 同 source:sourceId
      ref('c'),
    ])
    expect(unique.map((r) => r.id)).toEqual(['track-a', 'track-c'])
    expect(duplicates).toBe(2)
  })
})

describe('buildSnapshotFromRoomRefs', () => {
  it('excludes local assets and dedupes', () => {
    const { tracks, skippedLocal, duplicates } = buildSnapshotFromRoomRefs([
      ref('a'),
      ref('local-1', { source: 'local', assetId: 'x' }),
      ref('dup', { sourceId: 'sid-a' }),
    ])
    expect(tracks.map((r) => r.id)).toEqual(['track-a'])
    expect(skippedLocal).toBe(1)
    expect(duplicates).toBe(1)
  })

  it('keeps youtube refs alongside other online sources', () => {
    const youtubeRef = ref('yt', { source: 'youtube', sourceId: 'dQw4w9WgXcQ', title: 'YouTube Song' })
    const { tracks, skippedLocal, duplicates } = buildSnapshotFromRoomRefs([youtubeRef, ref('a')])
    expect(tracks).toEqual([youtubeRef, ref('a')])
    expect(skippedLocal).toBe(0)
    expect(duplicates).toBe(0)
  })
})

describe('formatHistoryAsText', () => {
  it('returns an empty string for empty history', () => {
    expect(formatHistoryAsText([])).toBe('')
  })

  it('formats newest first as "title - artist" with artists joined by " / "', () => {
    const text = formatHistoryAsText([
      played('old', 100, { title: 'Old Song', artist: ['Singer'] }),
      played('new', 300, { title: 'New Song', artist: ['A', 'B'] }),
      played('mid', 200, { title: 'Mid Song', artist: ['C', 'D', 'E'] }),
    ])
    expect(text).toBe(['New Song - A / B', 'Mid Song - C / D / E', 'Old Song - Singer'].join('\n'))
  })

  it('dedupes repeated plays by id and by source:sourceId, keeping the newest occurrence', () => {
    const text = formatHistoryAsText([
      played('a', 100, { title: 'Duplicate older' }),
      played('a', 300, { title: 'Kept newest' }),
      played('a', 200, { title: 'Duplicate middle' }),
      played('b', 250, { sourceId: 'sid-a', title: 'Same song, different id' }),
      played('c', 150, { title: 'Other song' }),
    ])
    expect(text).toBe(['Kept newest - A', 'Other song - A'].join('\n'))
  })

  it('keeps local tracks in the text and dedupes them by source:sourceId', () => {
    const local = { source: 'local' as const, sourceId: 'asset_1', assetId: 'asset_1', title: 'Local Song', artist: ['Me'] }
    const text = formatHistoryAsText([
      played('local-1', 100, local),
      // 本地资产每次 buildTrack 会生成新 id，但 sourceId（assetId）不变
      played('local-2', 200, local),
      played('online', 150, { title: 'Online Song' }),
    ])
    expect(text).toBe(['Local Song - Me', 'Online Song - A'].join('\n'))
  })
})

describe('historyToDefaultQueueRefs', () => {
  it('walks newest first and keeps only reference fields including mediaMid when present', () => {
    const result = historyToDefaultQueueRefs([
      played('old', 100, { title: 'Old', artist: ['A'] }),
      played('new', 300, {
        source: 'tencent',
        sourceId: 'song-mid',
        title: 'New',
        artist: ['B', 'C'],
        mediaMid: '0040R1kU05kBkq',
        ytKind: 'music',
      }),
    ])
    expect(result.skippedLocal).toBe(0)
    expect(result.duplicates).toBe(0)
    expect(result.tracks).toEqual([
      {
        id: 'track-new',
        source: 'tencent',
        sourceId: 'song-mid',
        title: 'New',
        artist: ['B', 'C'],
        mediaMid: '0040R1kU05kBkq',
      },
      { id: 'track-old', source: 'netease', sourceId: 'sid-old', title: 'Old', artist: ['A'] },
    ])
    expect(result.tracks[1]).not.toHaveProperty('mediaMid')
  })

  it('excludes local entries and dedupes by id and source:sourceId with the newest play winning', () => {
    const result = historyToDefaultQueueRefs([
      played('a', 100, { title: 'Old title' }),
      played('a', 300, { title: 'New title' }),
      played('a-again', 250, { sourceId: 'sid-a', title: 'Same song, new id' }),
      played('local-1', 50, { source: 'local', sourceId: 'asset_1', assetId: 'asset_1', title: 'Local' }),
      played('yt', 200, { source: 'youtube', sourceId: 'dQw4w9WgXcQ', title: 'YT Song', artist: ['YT Artist'] }),
      played('c', 150),
    ])
    expect(result.tracks.map((r) => r.id)).toEqual(['track-a', 'track-yt', 'track-c'])
    expect(result.tracks[0]?.title).toBe('New title')
    expect(result.skippedLocal).toBe(1)
    expect(result.duplicates).toBe(2)
  })

  it('dedupes by id even when source:sourceId differs', () => {
    const result = historyToDefaultQueueRefs([
      played('a', 200, { sourceId: 'sid-1' }),
      played('a', 100, { sourceId: 'sid-2' }),
    ])
    expect(result.tracks.map((r) => r.id)).toEqual(['track-a'])
    expect(result.tracks[0]?.sourceId).toBe('sid-1')
    expect(result.duplicates).toBe(1)
  })

  it('supports youtube tracks', () => {
    const result = historyToDefaultQueueRefs([
      played('yt', 300, {
        source: 'youtube',
        sourceId: 'dQw4w9WgXcQ',
        title: 'Video Song',
        artist: ['Channel'],
        ytKind: 'music',
      }),
    ])
    expect(result).toEqual({
      tracks: [
        { id: 'track-yt', source: 'youtube', sourceId: 'dQw4w9WgXcQ', title: 'Video Song', artist: ['Channel'] },
      ],
      skippedLocal: 0,
      duplicates: 0,
    })
  })

  it('drops a malformed mediaMid instead of carrying it into the snapshot', () => {
    const result = historyToDefaultQueueRefs([
      played('qq', 100, { source: 'tencent', sourceId: 'song-mid', mediaMid: '../evil' }),
    ])
    expect(result.tracks).toHaveLength(1)
    expect(result.tracks[0]).not.toHaveProperty('mediaMid')
  })
})

describe('buildSnapshotFromHistory', () => {
  it('builds an online-only snapshot from options and excludes local tracks', () => {
    const history = [
      played('old', 100, { source: 'youtube', sourceId: 'oldvid00001', title: 'Old YT' }),
      played('local', 200, { source: 'local', sourceId: 'asset_1', assetId: 'asset_1', title: 'Local' }),
      played('new', 300, { source: 'youtube', sourceId: 'newvid00001', title: 'New YT', artist: ['B'] }),
      played('new', 250, { source: 'youtube', sourceId: 'newvid00001', title: 'New YT older' }),
    ]
    const snapshot = buildSnapshotFromHistory(history, { name: '  我的点歌历史  ', savedAt: 1700000000000 })
    expect(snapshot.savedAt).toBe(1700000000000)
    expect(snapshot.name).toBe('我的点歌历史')
    expect(snapshot.tracks).toEqual([
      { id: 'track-new', source: 'youtube', sourceId: 'newvid00001', title: 'New YT', artist: ['B'] },
      { id: 'track-old', source: 'youtube', sourceId: 'oldvid00001', title: 'Old YT', artist: ['A'] },
    ])
  })

  it('defaults savedAt to now and omits an absent or blank name', () => {
    const before = Date.now()
    const snapshot = buildSnapshotFromHistory([played('a', 100)])
    expect(snapshot.savedAt).toBeGreaterThanOrEqual(before)
    expect(snapshot).not.toHaveProperty('name')
    expect(buildSnapshotFromHistory([], { name: '   ', savedAt: 1 })).toEqual({ savedAt: 1, tracks: [] })
  })

  it('roundtrips youtube and QQ mediaMid through the snapshot JSON format', () => {
    const snapshot = buildSnapshotFromHistory(
      [
        played('yt', 300, { source: 'youtube', sourceId: 'dQw4w9WgXcQ', title: 'YT', artist: ['Channel', 'Guest'] }),
        played('qq', 200, { source: 'tencent', sourceId: 'song-mid', mediaMid: '0040R1kU05kBkq' }),
        played('local', 100, { source: 'local', sourceId: 'asset_1', assetId: 'asset_1' }),
      ],
      { name: 'history', savedAt: 1700000000000 },
    )
    const parsed = parseSnapshotFile(snapshotToJsonString(snapshot))
    expect(parsed.tracks).toEqual(snapshot.tracks)
    expect(parsed.tracks.map((r) => r.source)).toEqual(['youtube', 'tencent'])
    expect(parsed.tracks[1]?.mediaMid).toBe('0040R1kU05kBkq')
    expect(parsed.name).toBe('history')
    expect(parsed.savedAt).toBe(1700000000000)
    expect(parsed.skippedInvalid).toBe(0)
    expect(parsed.duplicates).toBe(0)
    expect(parsed.truncated).toBe(0)
  })
})

describe('parseSnapshotFile', () => {
  const fileJson = JSON.stringify({
    kind: 'vinyl-default-queue-snapshot',
    version: 1,
    savedAt: 1700000000000,
    tracks: [
      ref('a'),
      ref('local', { source: 'local', assetId: 'x' }), // 本地资产应剔除
      'garbage',
      { ...ref('d'), sourceId: 'sid-a' }, // 与 a 同键，判重
      ref('b'),
    ],
  })

  it('validates, excludes local refs, dedupes and reports counts', () => {
    const parsed = parseSnapshotFile(fileJson)
    expect(parsed.tracks.map((r) => r.id)).toEqual(['track-a', 'track-b'])
    expect(parsed.skippedInvalid).toBe(2)
    expect(parsed.duplicates).toBe(1)
    expect(parsed.truncated).toBe(0)
    expect(parsed.savedAt).toBe(1700000000000)
  })

  it('roundtrips through snapshotToJsonString', () => {
    const parsed = parseSnapshotFile(fileJson)
    const text = snapshotToJsonString({ savedAt: parsed.savedAt ?? 0, tracks: parsed.tracks })
    const reparsed = parseSnapshotFile(text)
    expect(reparsed.tracks).toEqual(parsed.tracks)
  })

  it('roundtrips QQ mediaMid through JSON and rejects injected values', () => {
    const qqRef = {
      ...ref('qq'),
      source: 'tencent' as const,
      sourceId: 'song-mid',
      mediaMid: '0040R1kU05kBkq',
    }
    const text = snapshotToJsonString({ savedAt: 1700000000000, tracks: [qqRef] })
    const parsed = parseSnapshotFile(text)

    expect(parsed.tracks).toEqual([qqRef])
    expect(parsed.tracks[0]?.mediaMid).toBe('0040R1kU05kBkq')

    for (const mediaMid of ['../evil', 'MID?injected=1', 'MID-MEDIA', ' '.repeat(3)]) {
      const unsafe = parseSnapshotFile(JSON.stringify({ tracks: [{ ...qqRef, mediaMid }] }))
      expect(unsafe.tracks).toHaveLength(0)
      expect(unsafe.skippedInvalid).toBe(1)
    }
  })

  it('accepts youtube refs and roundtrips them', () => {
    const youtubeRef = ref('yt', {
      source: 'youtube',
      sourceId: 'dQw4w9WgXcQ',
      title: 'YouTube Song',
      artist: ['Channel'],
    })
    const parsed = parseSnapshotFile(snapshotToJsonString({ savedAt: 1700000000000, tracks: [youtubeRef] }))
    expect(parsed.tracks).toEqual([youtubeRef])
    expect(parsed.skippedInvalid).toBe(0)
    expect(parseSnapshotFile(JSON.stringify({ tracks: [youtubeRef] })).tracks).toEqual([youtubeRef])
  })

  it('rejects malformed input', () => {
    expect(() => parseSnapshotFile('not json')).toThrow('JSON 格式错误')
    expect(() => parseSnapshotFile(JSON.stringify({ kind: 'other' }))).toThrow('不是默认歌单存档文件')
    expect(() => parseSnapshotFile(JSON.stringify({ tracks: [] }))).toThrow('文件中没有歌曲数据')
  })

  it('accepts files without kind marker but rejects unknown kinds', () => {
    const lenient = parseSnapshotFile(JSON.stringify({ tracks: [ref('x')] }))
    expect(lenient.tracks).toHaveLength(1)
    expect(() =>
      parseSnapshotFile(JSON.stringify({ kind: 'vinyl-default-queue-snapshot', version: 1, tracks: [ref('y')] })),
    ).not.toThrow()
  })
})
