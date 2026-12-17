import { describe, expect, it } from 'vitest'
import {
  DEFAULT_EXTERNAL_PLAYLIST_SOURCES,
  EXTERNAL_PLAYLIST_MATCH_BATCH_MAX,
  EXTERNAL_PLAYLIST_MAX_TRACKS,
  externalPlaylistMatchRequestSchema,
  externalPlaylistMatchSingleRequestSchema,
  externalPlaylistParseRequestSchema,
  externalTrackMatchInputSchema,
  parseExternalPlaylistUrl,
} from './index.js'

const SPOTIFY_PLAYLIST_ID = '37i9dQZF1DXcBWIGoYBM5M'

describe('parseExternalPlaylistUrl — Spotify', () => {
  it('accepts a canonical playlist link', () => {
    expect(parseExternalPlaylistUrl(`https://open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`)).toEqual({
      provider: 'spotify',
      kind: 'playlist',
      id: SPOTIFY_PLAYLIST_ID,
      canonicalUrl: `https://open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`,
    })
  })

  it('accepts an album link and drops query/hash from the canonical URL', () => {
    expect(
      parseExternalPlaylistUrl('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy?si=abc123&utm_source=copy#frag'),
    ).toEqual({
      provider: 'spotify',
      kind: 'album',
      id: '4aawyAB9vmqN3uQ7FjRGTy',
      canonicalUrl: 'https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy',
    })
  })

  it('strips the intl locale prefix when canonicalising', () => {
    expect(
      parseExternalPlaylistUrl(`  https://open.spotify.com/intl-zh/playlist/${SPOTIFY_PLAYLIST_ID}?si=x  `),
    ).toEqual({
      provider: 'spotify',
      kind: 'playlist',
      id: SPOTIFY_PLAYLIST_ID,
      canonicalUrl: `https://open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`,
    })
    expect(
      parseExternalPlaylistUrl(`https://open.spotify.com/intl-zh-TW/album/${SPOTIFY_PLAYLIST_ID}?si=x`),
    ).toMatchObject({
      kind: 'album',
      canonicalUrl: `https://open.spotify.com/album/${SPOTIFY_PLAYLIST_ID}`,
    })
    expect(parseExternalPlaylistUrl(`https://open.spotify.com/intl-pt-BR/album/${SPOTIFY_PLAYLIST_ID}`)).not.toBeNull()
  })

  it('accepts mixed-case hosts, default port 443 and a trailing slash', () => {
    expect(parseExternalPlaylistUrl(`HTTPS://OPEN.SPOTIFY.COM:443/playlist/${SPOTIFY_PLAYLIST_ID}/`)).toMatchObject({
      provider: 'spotify',
      kind: 'playlist',
      id: SPOTIFY_PLAYLIST_ID,
      canonicalUrl: `https://open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`,
    })
  })

  it.each([
    ['http scheme', `http://open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['look-alike suffix host', `https://open.spotify.com.evil.example/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['look-alike prefix host', `https://evil-open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['userinfo trick', `https://open.spotify.com@evil.example/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['username and password', `https://user:pass@open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['username only', `https://user@open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['non-default port', `https://open.spotify.com:8443/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['api host', `https://api.spotify.com/v1/playlists/${SPOTIFY_PLAYLIST_ID}`],
    ['embed path', `https://open.spotify.com/embed/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['track path', `https://open.spotify.com/track/${SPOTIFY_PLAYLIST_ID}`],
    ['user playlist path', `https://open.spotify.com/user/someone/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['short id', 'https://open.spotify.com/playlist/abc12'],
    ['id with hyphen', 'https://open.spotify.com/playlist/abc-123456'],
    ['percent-encoded id', 'https://open.spotify.com/playlist/abc%2F123456'],
    ['id too long', `https://open.spotify.com/playlist/${'a'.repeat(65)}`],
    ['extra path segment', `https://open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}/extra`],
    ['unsupported locale shape', `https://open.spotify.com/intl-zh-Hans/playlist/${SPOTIFY_PLAYLIST_ID}`],
    ['missing kind', `https://open.spotify.com/${SPOTIFY_PLAYLIST_ID}`],
  ])('rejects Spotify %s', (_label, input) => {
    expect(parseExternalPlaylistUrl(input)).toBeNull()
  })
})

describe('parseExternalPlaylistUrl — Apple Music', () => {
  it('parses a playlist link and ignores tracking query parameters', () => {
    expect(
      parseExternalPlaylistUrl('https://music.apple.com/us/playlist/playlist-name/pl.u-abc123XYZ?l=en-GB&ls=1#section'),
    ).toEqual({
      provider: 'apple-music',
      kind: 'playlist',
      id: 'pl.u-abc123XYZ',
      country: 'us',
      slug: 'playlist-name',
      canonicalUrl: 'https://music.apple.com/us/playlist/playlist-name/pl.u-abc123XYZ',
    })
  })

  it('parses an album link with an edition query', () => {
    expect(parseExternalPlaylistUrl('https://music.apple.com/cn/album/album.name_2/1441164420?i=1441164430')).toEqual({
      provider: 'apple-music',
      kind: 'album',
      id: '1441164420',
      country: 'cn',
      slug: 'album.name_2',
      canonicalUrl: 'https://music.apple.com/cn/album/album.name_2/1441164420',
    })
  })

  it('accepts an uppercase storefront and trailing slash while keeping canonical casing', () => {
    expect(parseExternalPlaylistUrl('https://music.apple.com/JP/album/Some-Album/1234567890/')).toMatchObject({
      country: 'JP',
      canonicalUrl: 'https://music.apple.com/JP/album/Some-Album/1234567890',
    })
  })

  const APPLE_ORIGIN = ['https:', '', 'music.apple.com'].join('/')

  it('parses percent-encoded CJK and Unicode album/playlist slugs', () => {
    const encodedSlug = encodeURIComponent('叶惠美')
    expect(parseExternalPlaylistUrl(`${APPLE_ORIGIN}/cn/album/${encodedSlug}/535723770`)).toEqual({
      provider: 'apple-music',
      kind: 'album',
      id: '535723770',
      country: 'cn',
      slug: encodedSlug,
      canonicalUrl: `${APPLE_ORIGIN}/cn/album/${encodedSlug}/535723770`,
    })
    expect(parseExternalPlaylistUrl(`${APPLE_ORIGIN}/cn/album/叶惠美/535723770`)).toEqual({
      provider: 'apple-music',
      kind: 'album',
      id: '535723770',
      country: 'cn',
      slug: encodedSlug,
      canonicalUrl: `${APPLE_ORIGIN}/cn/album/${encodedSlug}/535723770`,
    })
    expect(
      parseExternalPlaylistUrl(`${APPLE_ORIGIN}/us/playlist/${encodeURIComponent('chill mix')}/pl.u-abc123XYZ`),
    ).toEqual({
      provider: 'apple-music',
      kind: 'playlist',
      id: 'pl.u-abc123XYZ',
      country: 'us',
      slug: 'chill%20mix',
      canonicalUrl: `${APPLE_ORIGIN}/us/playlist/chill%20mix/pl.u-abc123XYZ`,
    })
  })

  it('parses slugless Apple Music album and playlist share links', () => {
    expect(parseExternalPlaylistUrl(`${APPLE_ORIGIN}/us/album/1234567890`)).toEqual({
      provider: 'apple-music',
      kind: 'album',
      id: '1234567890',
      country: 'us',
      canonicalUrl: `${APPLE_ORIGIN}/us/album/1234567890`,
    })
    expect(parseExternalPlaylistUrl(`${APPLE_ORIGIN}/cn/playlist/pl.u-abc123XYZ?l=zh-Hans`)).toEqual({
      provider: 'apple-music',
      kind: 'playlist',
      id: 'pl.u-abc123XYZ',
      country: 'cn',
      canonicalUrl: `${APPLE_ORIGIN}/cn/playlist/pl.u-abc123XYZ`,
    })
  })

  it.each([
    ['http scheme', 'http://music.apple.com/us/album/foo/1234567890'],
    ['look-alike host', 'https://music.apple.com.evil.example/us/album/foo/1234567890'],
    ['geo subdomain', 'https://geo.music.apple.com/us/album/foo/1234567890'],
    ['bare host', 'https://music.apple.com/album/foo/1234567890'],
    ['credentials', 'https://user:pass@music.apple.com/us/album/foo/1234567890'],
    ['username only', 'https://user@music.apple.com/us/album/foo/1234567890'],
    ['non-default port', 'https://music.apple.com:444/us/album/foo/1234567890'],
    ['three-letter country', 'https://music.apple.com/usa/album/foo/1234567890'],
    ['numeric country', 'https://music.apple.com/12/album/foo/1234567890'],
    ['song kind', 'https://music.apple.com/us/song/foo/1234567890'],
    ['artist kind', 'https://music.apple.com/us/artist/foo/1234567890'],
    ['missing id', 'https://music.apple.com/us/album/foo/'],
    ['non-numeric album id', `${APPLE_ORIGIN}/us/album/foo/not-numeric`],
    ['short album id', `${APPLE_ORIGIN}/us/album/123`],
    ['invalid playlist id', `${APPLE_ORIGIN}/us/playlist/foo/1234567890`],
    ['extra segment', 'https://music.apple.com/us/album/foo/1234567890/extra'],
    ['encoded slash in slug', `${APPLE_ORIGIN}/us/album/foo%2Fbar/1234567890`],
    ['encoded dot-dot slug', `${APPLE_ORIGIN}/us/album/%2e%2e/1234567890`],
    ['malformed percent encoding', `${APPLE_ORIGIN}/us/album/%E0%A4%A/1234567890`],
    ['slash in slug', 'https://music.apple.com/us/album/foo/bar/1234567890'],
    ['dot-dot segment', 'https://music.apple.com/us/album/../1234567890'],
  ])('rejects Apple Music %s', (_label, input) => {
    expect(parseExternalPlaylistUrl(input)).toBeNull()
  })
})

describe('parseExternalPlaylistUrl — general safety', () => {
  it.each([
    '',
    '   ',
    `open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`,
    `//open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`,
    `file:///etc/passwd`,
    `javascript:alert(1)`,
    `data:text/html,<script>alert(1)</script>`,
    `ftp://open.spotify.com/playlist/${SPOTIFY_PLAYLIST_ID}`,
    'https://www.youtube.com/playlist?list=PL123',
    'https://music.163.com/playlist?id=123',
    'not a url at all',
    'https://',
  ])('returns null for %j', (input) => {
    expect(parseExternalPlaylistUrl(input)).toBeNull()
  })

  it('never emits a canonical URL on a non-whitelisted host', () => {
    const parsed = parseExternalPlaylistUrl('https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy?si=x')
    expect(parsed).not.toBeNull()
    expect(new URL(parsed!.canonicalUrl).hostname).toBe('open.spotify.com')
    expect(parsed!.canonicalUrl).not.toContain('?')
  })
})

describe('external playlist schemas', () => {
  it('exposes the numeric limits and default sources', () => {
    expect(EXTERNAL_PLAYLIST_MAX_TRACKS).toBe(200)
    expect(EXTERNAL_PLAYLIST_MATCH_BATCH_MAX).toBe(10)
    expect(DEFAULT_EXTERNAL_PLAYLIST_SOURCES).toEqual(['netease', 'tencent', 'kugou', 'youtube'])
  })

  it('validates and trims the parse request', () => {
    expect(externalPlaylistParseRequestSchema.parse({ url: '  https://open.spotify.com/playlist/abc123  ' })).toEqual({
      url: 'https://open.spotify.com/playlist/abc123',
    })
    expect(externalPlaylistParseRequestSchema.safeParse({ url: '   ' }).error?.issues[0]?.message).toBe(
      '请输入歌单链接',
    )
    expect(externalPlaylistParseRequestSchema.safeParse({}).error?.issues[0]?.message).toBe('请输入歌单链接')
    expect(externalPlaylistParseRequestSchema.safeParse({ url: 123 }).success).toBe(false)
    expect(externalPlaylistParseRequestSchema.safeParse({ url: `https://a.example/${'x'.repeat(2048)}` }).success).toBe(
      false,
    )
    expect(externalPlaylistParseRequestSchema.safeParse({ url: 'https://a.example/x', extra: true }).success).toBe(
      false,
    )
  })

  it('applies defaults and trims track match input', () => {
    expect(externalTrackMatchInputSchema.parse({ title: '  Hello  ' })).toEqual({
      title: 'Hello',
      artist: '',
      album: '',
    })
    expect(
      externalTrackMatchInputSchema.parse({
        title: 'Hello',
        artist: ['Adele', 'Someone'],
        album: ' 25 ',
        duration: 295,
      }),
    ).toEqual({ title: 'Hello', artist: ['Adele', 'Someone'], album: '25', duration: 295 })
    expect(externalTrackMatchInputSchema.parse({ title: 'Hello', artist: null, album: null })).toEqual({
      title: 'Hello',
      artist: '',
      album: '',
    })
    expect(externalTrackMatchInputSchema.parse({ title: 'Hello', artist: '', duration: 0 }).duration).toBe(0)
  })

  it.each([
    ['missing title', { artist: 'A' }],
    ['blank title', { title: '   ' }],
    ['title too long', { title: 'x'.repeat(501) }],
    ['wrong artist type', { title: 'A', artist: 42 }],
    ['artist item too long', { title: 'A', artist: ['x'.repeat(201)] }],
    ['album too long', { title: 'A', album: 'x'.repeat(501) }],
    ['negative duration', { title: 'A', duration: -1 }],
    ['duration above one day', { title: 'A', duration: 86401 }],
    ['string duration', { title: 'A', duration: '120' }],
    ['unknown extra field', { title: 'A', cover: 'https://x' }],
  ])('rejects track input with %s', (_label, value) => {
    expect(externalTrackMatchInputSchema.safeParse(value).success).toBe(false)
  })

  it('defaults preferredSources and accepts a single-track match request', () => {
    const parsed = externalPlaylistMatchRequestSchema.parse({ track: { title: 'Hello', artist: 'Adele' } })
    expect('track' in parsed && parsed.preferredSources).toEqual(['netease', 'tencent', 'kugou', 'youtube'])
    const custom = externalPlaylistMatchRequestSchema.parse({
      track: { title: 'Hello' },
      preferredSources: ['youtube', 'netease'],
    })
    expect('track' in custom && custom.preferredSources).toEqual(['youtube', 'netease'])
  })

  it('accepts a batch match request up to the batch limit', () => {
    const tracks = Array.from({ length: EXTERNAL_PLAYLIST_MATCH_BATCH_MAX }, (_, index) => ({ title: `Song ${index}` }))
    const parsed = externalPlaylistMatchRequestSchema.parse({ tracks })
    expect('tracks' in parsed && parsed.tracks).toHaveLength(10)
    expect('tracks' in parsed && parsed.preferredSources).toEqual(['netease', 'tencent', 'kugou', 'youtube'])
  })

  it.each([
    ['empty preferredSources', { track: { title: 'A' }, preferredSources: [] }],
    ['unknown source', { track: { title: 'A' }, preferredSources: ['spotify'] }],
    [
      'too many sources',
      {
        tracks: [{ title: 'A' }],
        preferredSources: ['netease', 'tencent', 'kugou', 'youtube', 'netease', 'tencent', 'kugou'],
      },
    ],
    ['empty batch', { tracks: [] }],
    ['batch over limit', { tracks: Array.from({ length: 11 }, () => ({ title: 'A' })) }],
    ['batch item without title', { tracks: [{ title: 'A' }, { artist: 'B' }] }],
    ['both shapes', { track: { title: 'A' }, tracks: [{ title: 'A' }] }],
    ['neither shape', { title: 'A' }],
    ['extra top-level field', { track: { title: 'A' }, limit: 3 }],
    ['nested track extra field', { tracks: [{ title: 'A', source: 'netease' }] }],
  ])('rejects match request with %s', (_label, value) => {
    const result = externalPlaylistMatchRequestSchema.safeParse(value)
    expect(result.success).toBe(false)
  })

  it('uses Chinese messages for match request failures', () => {
    const unknownSource = externalPlaylistMatchSingleRequestSchema.safeParse({
      track: { title: 'A' },
      preferredSources: ['spotify'],
    })
    expect(unknownSource.error?.issues[0]?.message).toBe('不支持的音源')
    const emptySources = externalPlaylistMatchSingleRequestSchema.safeParse({
      track: { title: 'A' },
      preferredSources: [],
    })
    expect(emptySources.error?.issues[0]?.message).toBe('至少保留一个搜索音源')
    const tooMany = externalPlaylistMatchRequestSchema.safeParse({
      tracks: Array.from({ length: 11 }, () => ({ title: 'A' })),
    })
    expect(tooMany.error?.issues[0]?.message).toBe('单次最多匹配 10 首歌曲')
    const missingTitle = externalPlaylistMatchSingleRequestSchema.safeParse({ track: { artist: 'B' } })
    expect(missingTitle.error?.issues[0]?.message).toBe('歌曲标题不能为空')
    const wrongShape = externalPlaylistMatchRequestSchema.safeParse({})
    expect(wrongShape.error?.issues[0]?.message).toBe('请提供单首歌曲 track 或批量歌曲 tracks')
  })
})
