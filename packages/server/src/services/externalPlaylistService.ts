import {
  EXTERNAL_PLAYLIST_MAX_TRACKS,
  parseExternalPlaylistUrl,
  type ExternalPlaylistKind,
  type ExternalPlaylistResult,
  type ExternalPlaylistTrack,
  type ExternalPlaylistUrl,
} from '@music-together/shared'

// ---------------------------------------------------------------------------
// Public errors
// ---------------------------------------------------------------------------

export class ExternalPlaylistError extends Error {
  readonly code: string
  readonly statusCode: number

  constructor(code: string, message: string, statusCode: number) {
    super(message)
    this.name = 'ExternalPlaylistError'
    this.code = code
    this.statusCode = statusCode
  }
}

export interface ExternalPlaylistDeps {
  fetchImpl?: typeof fetch
  env?: Record<string, string | undefined>
  timeoutMs?: number
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_TRACKS = EXTERNAL_PLAYLIST_MAX_TRACKS
const DEFAULT_TIMEOUT_MS = 15_000
/** Hard cap for upstream pagination loops; 20 pages always cover 200 valid tracks. */
const MAX_PAGINATION_PAGES = 20

const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token'
const SPOTIFY_API_BASE = 'https://api.spotify.com/v1'
const SPOTIFY_API_HOST = 'api.spotify.com'
const SPOTIFY_WEB_HOST = 'open.spotify.com'
const APPLE_MUSIC_WEB_HOST = 'music.apple.com'

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const HTML_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

const INVALID_URL_MESSAGE = '无效或不支持的歌单链接'
const UPSTREAM_TIMEOUT_MESSAGE = '外部歌单解析超时，请检查网络或稍后重试'
const UPSTREAM_UNAVAILABLE_MESSAGE = '外部歌单服务暂时不可用，请稍后重试'
const NOT_AVAILABLE_MESSAGE = '歌单或专辑不存在、为私密内容或当前地区不可用'
const UPSTREAM_RATE_LIMITED_MESSAGE = '外部歌单服务请求过于频繁，请稍后重试'
/** Both PARSE_FAILED and EMPTY_PLAYLIST share this user-facing explanation (HTTP 422). */
const EMPTY_PLAYLIST_MESSAGE = '未能读取到歌单曲目，可能为私密内容或当前地区不可用'
const PARSE_FAILED_MESSAGE = EMPTY_PLAYLIST_MESSAGE
const SPOTIFY_INVALID_CREDENTIALS_MESSAGE = 'Spotify API 凭证无效，请检查 SPOTIFY_CLIENT_ID 与 SPOTIFY_CLIENT_SECRET'
const SPOTIFY_MISSING_TOKEN_MESSAGE = 'Spotify API 未返回有效的访问令牌'

// ---------------------------------------------------------------------------
// Error factories and status mapping
// ---------------------------------------------------------------------------

function invalidUrlError(): ExternalPlaylistError {
  return new ExternalPlaylistError('INVALID_URL', INVALID_URL_MESSAGE, 400)
}

function parseFailedError(): ExternalPlaylistError {
  return new ExternalPlaylistError('PARSE_FAILED', PARSE_FAILED_MESSAGE, 422)
}

function emptyPlaylistError(): ExternalPlaylistError {
  return new ExternalPlaylistError('EMPTY_PLAYLIST', EMPTY_PLAYLIST_MESSAGE, 422)
}

function upstreamUnavailableError(message = UPSTREAM_UNAVAILABLE_MESSAGE): ExternalPlaylistError {
  return new ExternalPlaylistError('UPSTREAM_UNAVAILABLE', message, 502)
}

function mapHttpStatus(status: number): ExternalPlaylistError {
  if (status === 404 || status === 410) {
    return new ExternalPlaylistError('NOT_FOUND_OR_PRIVATE', NOT_AVAILABLE_MESSAGE, 404)
  }
  if (status === 403 || status === 451) {
    return new ExternalPlaylistError('REGION_UNAVAILABLE', NOT_AVAILABLE_MESSAGE, status)
  }
  if (status === 429) {
    return new ExternalPlaylistError('UPSTREAM_RATE_LIMITED', UPSTREAM_RATE_LIMITED_MESSAGE, 429)
  }
  return upstreamUnavailableError()
}

function mapSpotifyApiStatus(status: number): ExternalPlaylistError {
  if (status === 400 || status === 401) return upstreamUnavailableError(SPOTIFY_INVALID_CREDENTIALS_MESSAGE)
  return mapHttpStatus(status)
}

function errorName(error: unknown): string {
  if (error instanceof Error) return error.name
  if (isRecord(error) && typeof error.name === 'string') return error.name
  return ''
}

function mapFetchFailure(error: unknown): ExternalPlaylistError {
  if (error instanceof ExternalPlaylistError) return error
  const name = errorName(error)
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new ExternalPlaylistError('UPSTREAM_TIMEOUT', UPSTREAM_TIMEOUT_MESSAGE, 504)
  }
  // Some fetch implementations wrap the abort reason in `cause`.
  if (isRecord(error) && isRecord(error.cause)) {
    const causeName = errorName(error.cause)
    if (causeName === 'TimeoutError' || causeName === 'AbortError') {
      return new ExternalPlaylistError('UPSTREAM_TIMEOUT', UPSTREAM_TIMEOUT_MESSAGE, 504)
    }
  }
  return upstreamUnavailableError()
}

// ---------------------------------------------------------------------------
// Fetch plumbing (manual redirects, hard timeout, never follow upstream URLs)
// ---------------------------------------------------------------------------

interface FetchContext {
  fetchImpl: typeof fetch
  timeoutMs: number
}

interface UpstreamRequestOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  mapStatus?: (status: number) => ExternalPlaylistError
  allowSafeRedirect?: (location: string) => string | null
}

function createFetchContext(deps: ExternalPlaylistDeps): FetchContext {
  const timeoutMs =
    typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? deps.timeoutMs
      : DEFAULT_TIMEOUT_MS
  return { fetchImpl: deps.fetchImpl ?? fetch, timeoutMs }
}

async function requestUpstream(
  ctx: FetchContext,
  url: string,
  options: UpstreamRequestOptions = {},
  redirectsRemaining = 1,
): Promise<Response> {
  let response: Response
  try {
    const init: RequestInit = {
      method: options.method ?? 'GET',
      headers: options.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }
    if (options.body !== undefined) init.body = options.body
    response = await ctx.fetchImpl(url, init)
  } catch (error) {
    throw mapFetchFailure(error)
  }

  const status = typeof response.status === 'number' ? response.status : 0
  if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
    const location = response.headers?.get('location')?.trim()
    if (redirectsRemaining > 0 && location && options.allowSafeRedirect) {
      const nextUrl = options.allowSafeRedirect(location)
      if (nextUrl && nextUrl !== url) {
        return requestUpstream(ctx, nextUrl, options, redirectsRemaining - 1)
      }
    }
    throw upstreamUnavailableError()
  }
  if (status < 200 || status >= 300) {
    throw (options.mapStatus ?? mapHttpStatus)(status)
  }
  return response
}

async function readResponseText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch (error) {
    throw mapFetchFailure(error)
  }
}

async function readJsonBody(response: Response, onInvalidJson: () => ExternalPlaylistError): Promise<unknown> {
  const text = await readResponseText(response)
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw onInvalidJson()
  }
}

// ---------------------------------------------------------------------------
// Small shared value helpers
// ---------------------------------------------------------------------------

type JsonObject = Record<string, unknown>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function readNonNegativeNumber(value: unknown): number | null {
  const parsed = toFiniteNumber(value)
  if (parsed === null || parsed < 0) return null
  return parsed
}

/** Split a single artist text on commas / enumeration commas. */
function splitArtistString(value: string): string[] {
  return value
    .split(/[,，、]/)
    .map((part) => part.trim())
    .filter(Boolean)
}

function pushUnique(target: string[], value: string): void {
  if (value && !target.includes(value)) target.push(value)
}

/**
 * Normalize an upstream artist field into a display list. Strings may carry
 * several artists separated by commas; arrays and objects are already discrete.
 */
function parseArtistField(value: unknown): string[] {
  const out: string[] = []
  if (typeof value === 'string') {
    for (const part of splitArtistString(value)) pushUnique(out, part)
    return out
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry === 'string') pushUnique(out, entry.trim())
      else if (isRecord(entry)) pushUnique(out, asString(entry.name) || asString(entry.title))
    }
    return out
  }
  if (isRecord(value)) pushUnique(out, asString(value.name) || asString(value.title))
  return out
}

function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function isoTimestampToSeconds(value: string): number | null {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(value.trim())
  if (!match) return null
  const [, days, hours, minutes, seconds] = match
  if (days === undefined && hours === undefined && minutes === undefined && seconds === undefined) return null
  const total = Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)
  return Math.round(total)
}

/**
 * Duration in whole seconds. Numbers (and numeric strings) above 10,000 are
 * treated as milliseconds, ISO-8601 durations are parsed, everything else is
 * treated as seconds. Unknown or invalid values become 0.
 */
function parseFlexibleDuration(value: unknown): number {
  if (typeof value === 'string') {
    const iso = isoTimestampToSeconds(value)
    if (iso !== null) return iso > 0 ? iso : 0
  }
  const numeric = toFiniteNumber(value)
  if (numeric === null || numeric <= 0) return 0
  if (numeric > 10_000) return Math.round(numeric / 1000)
  return Math.round(numeric)
}

function durationFromMilliseconds(value: unknown): number {
  const numeric = toFiniteNumber(value)
  if (numeric === null || numeric <= 0) return 0
  return Math.round(numeric / 1000)
}

// ---------------------------------------------------------------------------
// Result assembly
// ---------------------------------------------------------------------------

interface ExternalPlaylistMeta {
  name: string
  cover: string
  creator: string
  description: string
}

interface ExternalPlaylistCounts {
  /** Number of raw upstream entries examined (including entries that mapped to nothing). */
  rawCount: number
  /** Upstream total when the provider reported one. */
  upstreamTotal: number | null
  /** Extra signal that upstream had more data after the collection cap. */
  truncated?: boolean
}

function buildExternalPlaylistResult(
  url: Pick<ExternalPlaylistUrl, 'provider' | 'kind' | 'id'>,
  meta: ExternalPlaylistMeta,
  allTracks: ExternalPlaylistTrack[],
  counts: ExternalPlaylistCounts,
): ExternalPlaylistResult {
  if (allTracks.length === 0) throw emptyPlaylistError()
  const tracks = allTracks.slice(0, MAX_TRACKS)
  const trackCount = counts.upstreamTotal !== null ? Math.max(0, Math.round(counts.upstreamTotal)) : allTracks.length
  const truncated =
    Boolean(counts.truncated) ||
    (counts.upstreamTotal !== null && counts.upstreamTotal > MAX_TRACKS) ||
    counts.rawCount > MAX_TRACKS ||
    allTracks.length > MAX_TRACKS
  return {
    provider: url.provider,
    kind: url.kind,
    id: url.id,
    name: meta.name,
    cover: meta.cover,
    creator: meta.creator,
    description: meta.description,
    trackCount,
    tracks,
    truncated,
  }
}

// ---------------------------------------------------------------------------
// Spotify — embed (no OAuth) parser
// ---------------------------------------------------------------------------

interface HtmlScript {
  id: string
  type: string
  content: string
}

function readHtmlAttribute(attributes: string, name: string): string {
  const pattern = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, 'i')
  const match = pattern.exec(attributes)
  if (!match) return ''
  return (match[1] ?? match[2] ?? match[3] ?? '').trim()
}

function extractHtmlScripts(html: string): HtmlScript[] {
  const scripts: HtmlScript[] = []
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi
  let match: RegExpExecArray | null
  while ((match = scriptPattern.exec(html)) !== null) {
    const attributes = match[1] ?? ''
    scripts.push({
      id: readHtmlAttribute(attributes, 'id'),
      type: readHtmlAttribute(attributes, 'type'),
      content: match[2] ?? '',
    })
  }
  return scripts
}

function readPath(root: unknown, keys: readonly string[]): unknown {
  let current = root
  for (const key of keys) {
    if (!isRecord(current)) return undefined
    current = current[key]
  }
  return current
}

function findSpotifyEmbedEntity(data: unknown): JsonObject | null {
  const candidates = [
    readPath(data, ['props', 'pageProps', 'entity']),
    readPath(data, ['props', 'pageProps', 'state', 'data', 'entity']),
    readPath(data, ['props', 'pageProps', 'data', 'entity']),
    readPath(data, ['state', 'data', 'entity']),
  ]
  for (const candidate of candidates) {
    if (isRecord(candidate)) return candidate
  }
  return null
}

function spotifyEmbedCover(entity: JsonObject): string {
  const coverArt = entity.coverArt
  if (isRecord(coverArt)) {
    if (Array.isArray(coverArt.sources)) {
      for (const source of coverArt.sources) {
        if (isRecord(source)) {
          const url = asString(source.url)
          if (url) return url
        }
      }
    }
    const direct = asString(coverArt.url)
    if (direct) return direct
  }
  if (Array.isArray(entity.images)) {
    for (const image of entity.images) {
      if (isRecord(image)) {
        const url = asString(image.url)
        if (url) return url
      }
    }
  }
  return ''
}

function mapSpotifyEmbedTrack(
  item: unknown,
  albumName: string,
  kind: ExternalPlaylistKind,
): ExternalPlaylistTrack | null {
  if (!isRecord(item)) return null
  const track = isRecord(item.track) && !('title' in item) && !('name' in item) ? item.track : item
  if (track.is_local === true || item.is_local === true) return null
  const title = asString(track.title) || asString(track.name)
  if (!title) return null

  let artists = parseArtistField(track.artists)
  if (artists.length === 0) artists = parseArtistField(track.artist)
  if (artists.length === 0) artists = parseArtistField(track.subtitle)

  const duration =
    track.durationMs !== undefined ? durationFromMilliseconds(track.durationMs) : parseFlexibleDuration(track.duration)
  const album =
    kind === 'album'
      ? albumName
      : typeof track.album === 'string'
        ? track.album.trim()
        : isRecord(track.album)
          ? asString(track.album.name) || asString(track.album.title)
          : asString(track.albumName)

  return { title, artist: artists, album, duration }
}

/**
 * Pure parser for the public Spotify embed page (`__NEXT_DATA__` JSON).
 * Accepts both `props.pageProps.entity` and `state.data.entity` shapes.
 */
export function parseSpotifyEmbedHtml(html: string, url: ExternalPlaylistUrl): ExternalPlaylistResult {
  const nextScript = extractHtmlScripts(html).find((script) => script.id === '__NEXT_DATA__')
  if (!nextScript) throw parseFailedError()

  let data: unknown
  try {
    data = JSON.parse(nextScript.content) as unknown
  } catch {
    throw parseFailedError()
  }

  const entity = findSpotifyEmbedEntity(data)
  if (!entity) throw parseFailedError()
  const name = asString(entity.name) || asString(entity.title)
  if (!name) throw parseFailedError()
  if (!Array.isArray(entity.trackList)) throw parseFailedError()

  const rawList = entity.trackList
  const mapped = rawList
    .map((item) => mapSpotifyEmbedTrack(item, name, url.kind))
    .filter((track): track is ExternalPlaylistTrack => track !== null)

  const owner = isRecord(entity.owner) ? entity.owner : null
  const creator =
    asString(entity.subtitle) ||
    asString(owner?.display_name) ||
    asString(entity.creator) ||
    asString(entity.artistName)
  const upstreamTotal =
    readNonNegativeNumber(entity.trackCount) ??
    readNonNegativeNumber(entity.totalTracks) ??
    readNonNegativeNumber(entity.total)

  return buildExternalPlaylistResult(
    url,
    toMeta(name, spotifyEmbedCover(entity), creator, asString(entity.description)),
    mapped,
    {
      rawCount: rawList.length,
      upstreamTotal,
    },
  )
}

function toMeta(name: string, cover: string, creator: string, description: string): ExternalPlaylistMeta {
  return { name, cover, creator, description }
}

// ---------------------------------------------------------------------------
// Spotify — Web API (Client Credentials) mapping and pagination
// ---------------------------------------------------------------------------

export interface SpotifyMappingOptions {
  /** Upstream `total` from collection metadata or the first track page. */
  total?: number | null
  /** Set when pagination stopped at the collection cap with more upstream data. */
  truncated?: boolean
}

function spotifyImageUrl(images: unknown): string {
  if (!Array.isArray(images)) return ''
  for (const image of images) {
    if (!isRecord(image)) continue
    const url = asString(image.url)
    if (url) return url
  }
  return ''
}

function spotifyArtistNames(artists: unknown): string[] {
  if (!Array.isArray(artists)) return []
  const names: string[] = []
  for (const artist of artists) {
    if (isRecord(artist)) pushUnique(names, asString(artist.name))
    else if (typeof artist === 'string') pushUnique(names, artist.trim())
  }
  return names
}

/**
 * Map one Spotify Web API track object (or a playlist item wrapping one).
 * Returns null for unavailable (null) and local files so they never enter the
 * external playlist preview.
 */
export function mapSpotifyApiTrack(
  raw: unknown,
  options: { albumFallback?: string; artistFallback?: readonly string[] } = {},
): ExternalPlaylistTrack | null {
  if (!isRecord(raw)) return null
  let track: JsonObject = raw
  if (!('name' in raw) && 'track' in raw) {
    if (!isRecord(raw.track)) return null
    track = raw.track
  }
  if (track.is_local === true || raw.is_local === true) return null

  const title = asString(track.name)
  if (!title) return null

  let artists = spotifyArtistNames(track.artists)
  if (artists.length === 0 && options.artistFallback) artists = [...options.artistFallback]

  const albumObject = isRecord(track.album) ? track.album : null
  const album = options.albumFallback !== undefined ? options.albumFallback : asString(albumObject?.name)
  const duration = durationFromMilliseconds(track.duration_ms)

  return { title, artist: artists, album, duration }
}

function spotifyMetaError(meta: JsonObject): ExternalPlaylistError | null {
  if (!isRecord(meta.error)) return null
  const status = readNonNegativeNumber(meta.error.status)
  return status !== null && status >= 400 ? mapSpotifyApiStatus(status) : parseFailedError()
}

/**
 * Pure mapping for a Spotify playlist: metadata object + collected raw track
 * items (including `{ track: null }` and local entries, which are skipped).
 */
export function mapSpotifyApiPlaylist(
  playlist: unknown,
  rawTracks: readonly unknown[],
  url: ExternalPlaylistUrl,
  options: SpotifyMappingOptions = {},
): ExternalPlaylistResult {
  if (!isRecord(playlist)) throw parseFailedError()
  const error = spotifyMetaError(playlist)
  if (error) throw error
  const name = asString(playlist.name)
  if (!name) throw parseFailedError()

  const owner = isRecord(playlist.owner) ? playlist.owner : null
  const creator = asString(owner?.display_name) || asString(owner?.id)
  const mapped = rawTracks
    .map((raw) => mapSpotifyApiTrack(raw))
    .filter((track): track is ExternalPlaylistTrack => track !== null)

  return buildExternalPlaylistResult(
    url,
    toMeta(name, spotifyImageUrl(playlist.images), creator, asString(playlist.description)),
    mapped,
    { rawCount: rawTracks.length, upstreamTotal: options.total ?? null, truncated: options.truncated },
  )
}

/**
 * Pure mapping for a Spotify album: every track inherits the album name (and
 * album artists when the simplified track omits them).
 */
export function mapSpotifyApiAlbum(
  album: unknown,
  rawTracks: readonly unknown[],
  url: ExternalPlaylistUrl,
  options: SpotifyMappingOptions = {},
): ExternalPlaylistResult {
  if (!isRecord(album)) throw parseFailedError()
  const error = spotifyMetaError(album)
  if (error) throw error
  const name = asString(album.name)
  if (!name) throw parseFailedError()

  const artists = spotifyArtistNames(album.artists)
  const mapped = rawTracks
    .map((raw) => mapSpotifyApiTrack(raw, { albumFallback: name, artistFallback: artists }))
    .filter((track): track is ExternalPlaylistTrack => track !== null)

  return buildExternalPlaylistResult(url, toMeta(name, spotifyImageUrl(album.images), artists.join(', '), ''), mapped, {
    rawCount: rawTracks.length,
    upstreamTotal: options.total ?? null,
    truncated: options.truncated,
  })
}

async function requestSpotifyToken(clientId: string, clientSecret: string, ctx: FetchContext): Promise<string> {
  const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64')
  const response = await requestUpstream(ctx, SPOTIFY_TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: 'grant_type=client_credentials',
    mapStatus: (status) => {
      if (status === 400 || status === 401 || status === 403) {
        return upstreamUnavailableError(SPOTIFY_INVALID_CREDENTIALS_MESSAGE)
      }
      return mapHttpStatus(status)
    },
  })
  const payload = await readJsonBody(response, () => upstreamUnavailableError())
  const token = isRecord(payload) ? asString(payload.access_token) : ''
  if (!token) throw upstreamUnavailableError(SPOTIFY_MISSING_TOKEN_MESSAGE)
  return token
}

type SpotifyNextResult = { kind: 'end' } | { kind: 'invalid' } | { kind: 'url'; url: string }

/**
 * Only `https://api.spotify.com/v1/...` is accepted for an upstream-supplied
 * `next` URL. Anything else falls back to locally built offset pagination and
 * is never fetched.
 */
function readSpotifyNextUrl(value: unknown): SpotifyNextResult {
  if (value === null || value === undefined || value === '') return { kind: 'end' }
  if (typeof value !== 'string') return { kind: 'invalid' }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { kind: 'invalid' }
  }
  if (parsed.protocol !== 'https:') return { kind: 'invalid' }
  if (parsed.hostname !== SPOTIFY_API_HOST) return { kind: 'invalid' }
  if (parsed.port !== '' && parsed.port !== '443') return { kind: 'invalid' }
  if (parsed.username !== '' || parsed.password !== '') return { kind: 'invalid' }
  if (!parsed.pathname.startsWith('/v1/')) return { kind: 'invalid' }
  return { kind: 'url', url: parsed.toString() }
}

interface SpotifyTrackPage {
  items: unknown[]
  next: unknown
  total: number | null
  offset: number | null
}

async function fetchSpotifyTrackPage(
  ctx: FetchContext,
  pageUrl: string,
  headers: Record<string, string>,
): Promise<SpotifyTrackPage> {
  const response = await requestUpstream(ctx, pageUrl, { headers, mapStatus: mapSpotifyApiStatus })
  const body = await readJsonBody(response, parseFailedError)
  if (!isRecord(body)) throw parseFailedError()
  const error = spotifyMetaError(body)
  if (error) throw error
  if (!Array.isArray(body.items)) throw parseFailedError()
  return {
    items: body.items,
    next: body.next === undefined ? null : body.next,
    total: readNonNegativeNumber(body.total),
    offset: readNonNegativeNumber(body.offset),
  }
}

interface CollectedSpotifyTracks {
  rawItems: unknown[]
  total: number | null
  truncated: boolean
}

async function collectSpotifyTracks(
  ctx: FetchContext,
  tracksBaseUrl: string,
  pageSize: number,
  headers: Record<string, string>,
  mapForCount: (raw: unknown) => ExternalPlaylistTrack | null,
  initialTotal: number | null,
): Promise<CollectedSpotifyTracks> {
  const rawItems: unknown[] = []
  let total = initialTotal
  let offset = 0
  let mappedValid = 0
  let nextUrl: string | null = null
  let truncated = false
  const seenNextUrls = new Set<string>()

  for (let page = 0; page < MAX_PAGINATION_PAGES; page++) {
    const pageUrl = nextUrl ?? `${tracksBaseUrl}?limit=${pageSize}&offset=${offset}`
    const result = await fetchSpotifyTrackPage(ctx, pageUrl, headers)
    if (total === null && result.total !== null) total = result.total
    for (const item of result.items) {
      rawItems.push(item)
      if (mapForCount(item) !== null) mappedValid += 1
    }
    offset = (result.offset ?? offset) + result.items.length
    if (result.items.length === 0) break

    if (mappedValid >= MAX_TRACKS) {
      const nextKind = readSpotifyNextUrl(result.next)
      if (nextKind.kind === 'url' || mappedValid > MAX_TRACKS) truncated = true
      break
    }

    const nextKind = readSpotifyNextUrl(result.next)
    if (nextKind.kind === 'end') break
    if (nextKind.kind === 'url' && !seenNextUrls.has(nextKind.url)) {
      seenNextUrls.add(nextKind.url)
      nextUrl = nextKind.url
    } else {
      // Missing, foreign or looping `next`: continue with locally built offsets.
      nextUrl = null
    }
  }

  return { rawItems, total, truncated }
}

async function fetchSpotifyWithApi(
  url: ExternalPlaylistUrl,
  clientId: string,
  clientSecret: string,
  ctx: FetchContext,
): Promise<ExternalPlaylistResult> {
  const token = await requestSpotifyToken(clientId, clientSecret, ctx)
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  const isAlbum = url.kind === 'album'
  const metaUrl = isAlbum
    ? `${SPOTIFY_API_BASE}/albums/${encodeURIComponent(url.id)}`
    : `${SPOTIFY_API_BASE}/playlists/${encodeURIComponent(url.id)}`

  const metaResponse = await requestUpstream(ctx, metaUrl, { headers, mapStatus: mapSpotifyApiStatus })
  const meta = await readJsonBody(metaResponse, parseFailedError)
  if (!isRecord(meta)) throw parseFailedError()
  const metaError = spotifyMetaError(meta)
  if (metaError) throw metaError
  const name = asString(meta.name)
  if (!name) throw parseFailedError()

  const metaTotal = isRecord(meta.tracks) ? readNonNegativeNumber(meta.tracks.total) : null
  const tracksBaseUrl = isAlbum
    ? `${SPOTIFY_API_BASE}/albums/${encodeURIComponent(url.id)}/tracks`
    : `${SPOTIFY_API_BASE}/playlists/${encodeURIComponent(url.id)}/tracks`

  if (isAlbum) {
    const artists = spotifyArtistNames(meta.artists)
    const collected = await collectSpotifyTracks(
      ctx,
      tracksBaseUrl,
      50,
      headers,
      (raw) => mapSpotifyApiTrack(raw, { albumFallback: name, artistFallback: artists }),
      metaTotal,
    )
    return mapSpotifyApiAlbum(meta, collected.rawItems, url, { total: collected.total, truncated: collected.truncated })
  }

  const collected = await collectSpotifyTracks(
    ctx,
    tracksBaseUrl,
    100,
    headers,
    (raw) => mapSpotifyApiTrack(raw),
    metaTotal,
  )
  return mapSpotifyApiPlaylist(meta, collected.rawItems, url, {
    total: collected.total,
    truncated: collected.truncated,
  })
}

// ---------------------------------------------------------------------------
// Apple Music — artwork helpers
// ---------------------------------------------------------------------------

/** Apple artwork URLs carry `{w}x{h}` placeholders; request a crisp 1000px cover. */
function normalizeArtworkTemplate(url: string): string {
  return url.replace(/\{w\}/g, '1000').replace(/\{h\}/g, '1000')
}

interface ArtworkSource {
  url: string
  width: number
}

/** Pick the smallest source that is at least 1000px wide, else the widest one. */
function chooseArtworkSource(sources: ArtworkSource[]): string {
  if (sources.length === 0) return ''
  const sized = sources.filter((source) => source.width > 0)
  if (sized.length === 0) return normalizeArtworkTemplate(sources[0].url)
  const largeEnough = sized.filter((source) => source.width >= 1000).sort((a, b) => a.width - b.width)
  if (largeEnough.length > 0) return normalizeArtworkTemplate(largeEnough[0].url)
  const largest = [...sized].sort((a, b) => b.width - a.width)[0]
  return normalizeArtworkTemplate(largest.url)
}

function resolveAppleArtwork(raw: unknown): string {
  if (typeof raw === 'string') {
    const url = raw.trim()
    return url ? normalizeArtworkTemplate(url) : ''
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const url = resolveAppleArtwork(entry)
      if (url) return url
    }
    return ''
  }
  if (!isRecord(raw)) return ''
  if (Array.isArray(raw.sources)) {
    const sources: ArtworkSource[] = []
    for (const source of raw.sources) {
      if (typeof source === 'string') {
        const url = source.trim()
        if (url) sources.push({ url, width: 0 })
      } else if (isRecord(source)) {
        const url = asString(source.url) || asString(source.src)
        if (!url) continue
        const width = toFiniteNumber(source.width) ?? toFiniteNumber(source.height) ?? 0
        sources.push({ url, width })
      }
    }
    const fromSources = chooseArtworkSource(sources)
    if (fromSources) return fromSources
  }
  const direct = asString(raw.url) || asString(raw.src)
  return direct ? normalizeArtworkTemplate(direct) : ''
}

// ---------------------------------------------------------------------------
// Apple Music — serialized server data + MusicKit resources extraction
// ---------------------------------------------------------------------------

interface AppleTrackCandidate {
  priority: number
  tracks: ExternalPlaylistTrack[]
  rawCount: number
}

interface PlaylistDraft {
  name: string
  cover: string
  creator: string
  description: string
  tracks: ExternalPlaylistTrack[]
  rawCount: number
  total: number | null
  structured: boolean
}

const APPLE_TRACK_RESOURCE_GROUPS = new Set([
  'songs',
  'library-songs',
  'tracks',
  'music-videos',
  'library-music-videos',
])
const APPLE_COLLECTION_RESOURCE_GROUPS = new Set(['albums', 'library-albums', 'playlists', 'library-playlists'])

/**
 * Merge the MusicKit `attributes` layer and/or `data` wrapper of an Apple
 * record into one flat view. Outer wrapper id/type fill anything missing.
 */
function flattenAppleRecord(value: unknown): JsonObject | null {
  if (!isRecord(value)) return null
  const layers: JsonObject[] = []
  if (isRecord(value.data)) {
    layers.push(value.data)
    if (isRecord(value.data.attributes)) layers.push(value.data.attributes)
  }
  if (isRecord(value.attributes)) layers.push(value.attributes)
  layers.push(value)

  const merged: JsonObject = {}
  for (const layer of layers) {
    for (const [key, entry] of Object.entries(layer)) {
      if (key === 'data' || key === 'attributes') continue
      if (merged[key] === undefined) merged[key] = entry
    }
  }
  return merged
}

function readAppleTrackCount(record: JsonObject): number | null {
  for (const key of ['trackCount', 'totalTrackCount', 'songCount', 'numTracks']) {
    const parsed = readNonNegativeNumber(record[key])
    if (parsed !== null) return Math.round(parsed)
  }
  return null
}

function readAppleDuration(record: JsonObject): number {
  const milliseconds = toFiniteNumber(record.durationInMillis ?? record.durationMs ?? record.durationMilliseconds)
  if (milliseconds !== null) return milliseconds > 0 ? Math.round(milliseconds / 1000) : 0
  if (record.duration !== undefined) return parseFlexibleDuration(record.duration)
  if (record.timeRequired !== undefined) return parseFlexibleDuration(record.timeRequired)
  return 0
}

/** Map one flattened Apple/MusicKit/JSON-LD recording to a playlist track. */
function mapAppleTrackRecord(raw: unknown, albumFallback: string): ExternalPlaylistTrack | null {
  const record = flattenAppleRecord(raw)
  if (!record) return null
  const title = asString(record.name) || asString(record.title) || asString(record.songName)
  if (!title) {
    // JSON-LD lists occasionally wrap the recording in `item`.
    if (record.item !== undefined && record.item !== raw) return mapAppleTrackRecord(record.item, albumFallback)
    return null
  }

  let artists = parseArtistField(record.artists)
  if (artists.length === 0) artists = parseArtistField(record.artistName)
  if (artists.length === 0) artists = parseArtistField(record.artist)
  if (artists.length === 0) artists = parseArtistField(record.subtitle)
  if (artists.length === 0) artists = parseArtistField(record.byArtist)
  if (artists.length === 0) artists = parseArtistField(record.singer)

  const albumValue = record.albumName ?? record.collectionName ?? record.album ?? record.inAlbum
  let album = ''
  if (typeof albumValue === 'string') album = albumValue.trim()
  else if (isRecord(albumValue)) album = asString(albumValue.name) || asString(albumValue.title)
  if (!album) album = albumFallback

  return { title, artist: artists, album, duration: readAppleDuration(record) }
}

function extractLooseText(value: unknown, depth = 0): string {
  if (depth > 4) return ''
  if (typeof value === 'string') return stripHtml(value)
  if (isRecord(value)) {
    for (const key of ['short', 'standard', 'text', 'value', 'description']) {
      const text = extractLooseText(value[key], depth + 1)
      if (text) return text
    }
  }
  return ''
}

function extractAppleDescription(meta: JsonObject): string {
  for (const key of ['description', 'editorialNotes', 'shortDescription', 'descriptionText']) {
    const text = extractLooseText(meta[key])
    if (text) return text
  }
  return ''
}

function extractAppleCreator(meta: JsonObject): string {
  for (const key of ['artistName', 'curatorName', 'creatorName', 'subtitle']) {
    const direct = asString(meta[key])
    if (direct) return direct
  }
  for (const key of ['artists', 'author', 'creator', 'byArtist']) {
    const names = parseArtistField(meta[key])
    if (names.length > 0) return names.join(', ')
  }
  return ''
}

function looksLikeAppleTrack(record: JsonObject): boolean {
  const title = asString(record.name) || asString(record.title) || asString(record.songName)
  if (!title) return false
  const type = (asString(record.type) || asString(record.kind)).toLowerCase()
  if (APPLE_TRACK_RESOURCE_GROUPS.has(type) || type === 'song' || type === 'track' || type === 'music-video')
    return true
  if (toFiniteNumber(record.durationInMillis) !== null || toFiniteNumber(record.durationMs) !== null) return true
  if (typeof record.duration === 'number' || typeof record.duration === 'string') return true
  if (toFiniteNumber(record.trackNumber) !== null) return true
  if (asString(record.albumName) || asString(record.collectionName)) return true
  return false
}

function isAppleCollectionType(type: string): boolean {
  return (
    type === 'albums' ||
    type === 'album' ||
    type === 'playlists' ||
    type === 'playlist' ||
    type === 'library-albums' ||
    type === 'library-playlists'
  )
}

function collectAppleSerializedDraft(value: unknown, url: ExternalPlaylistUrl): PlaylistDraft {
  const metaCandidates: JsonObject[] = []
  const trackCandidates: AppleTrackCandidate[] = []
  let sawPayload = false
  const visited = new WeakSet<object>()

  const pushMeta = (record: JsonObject): void => {
    const name = asString(record.name) || asString(record.title)
    if (name) metaCandidates.push(record)
  }

  const collectResourceEntries = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value
    if (!isRecord(value)) return []
    if (Array.isArray(value.data)) return value.data
    if (value.attributes !== undefined || typeof value.name === 'string') return [value]
    return Object.values(value)
  }

  const collectResources = (resources: JsonObject): void => {
    sawPayload = true
    for (const [group, groupValue] of Object.entries(resources)) {
      const normalizedGroup = group.toLowerCase()
      const entries = collectResourceEntries(groupValue)
      if (APPLE_TRACK_RESOURCE_GROUPS.has(normalizedGroup)) {
        const tracks: ExternalPlaylistTrack[] = []
        for (const entry of entries) {
          const mapped = mapAppleTrackRecord(entry, '')
          if (mapped) tracks.push(mapped)
        }
        if (tracks.length > 0) trackCandidates.push({ priority: 2, tracks, rawCount: entries.length })
      } else if (APPLE_COLLECTION_RESOURCE_GROUPS.has(normalizedGroup)) {
        for (const entry of entries) {
          const flat = flattenAppleRecord(entry)
          if (flat) pushMeta(flat)
        }
      }
    }
  }

  const addTrustedTracks = (rawList: unknown[], priority: number): void => {
    const tracks: ExternalPlaylistTrack[] = []
    for (const raw of rawList) {
      const mapped = mapAppleTrackRecord(raw, '')
      if (mapped) tracks.push(mapped)
    }
    if (tracks.length > 0) trackCandidates.push({ priority, tracks, rawCount: rawList.length })
  }

  const collectPageData = (flat: JsonObject): void => {
    sawPayload = true
    pushMeta(flat)

    if (Array.isArray(flat.tracks)) addTrustedTracks(flat.tracks, 1)
    else if (isRecord(flat.tracks) && Array.isArray(flat.tracks.items)) addTrustedTracks(flat.tracks.items, 1)

    if (Array.isArray(flat.trackList)) addTrustedTracks(flat.trackList, 1)

    const relationships = isRecord(flat.relationships) ? flat.relationships : null
    const relatedTracks = relationships && isRecord(relationships.tracks) ? relationships.tracks : null
    if (relatedTracks && Array.isArray(relatedTracks.data)) addTrustedTracks(relatedTracks.data, 1)

    if (Array.isArray(flat.sections)) {
      const items: ExternalPlaylistTrack[] = []
      let rawCount = 0
      for (const section of flat.sections) {
        if (!isRecord(section)) continue
        const sectionData = isRecord(section.data) ? flattenAppleRecord(section.data) : null
        const sectionItems = Array.isArray(section.items)
          ? section.items
          : sectionData && Array.isArray(sectionData.items)
            ? sectionData.items
            : null
        if (!sectionItems) continue
        for (const item of sectionItems) {
          rawCount += 1
          const flatItem = flattenAppleRecord(item)
          if (!flatItem || !looksLikeAppleTrack(flatItem)) continue
          const mapped = mapAppleTrackRecord(item, '')
          if (mapped) items.push(mapped)
        }
      }
      if (items.length > 0) trackCandidates.push({ priority: 3, tracks: items, rawCount })
    }
  }

  const visit = (node: unknown, depth: number): void => {
    if (depth > 16) return
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, depth + 1)
      return
    }
    if (!isRecord(node)) return
    if (visited.has(node)) return
    visited.add(node)

    if (isRecord(node.resources)) collectResources(node.resources)

    const flat = flattenAppleRecord(node)
    if (flat) {
      const hasPageShape =
        Array.isArray(flat.sections) ||
        Array.isArray(flat.tracks) ||
        (isRecord(flat.tracks) && Array.isArray(flat.tracks.items)) ||
        Array.isArray(flat.trackList) ||
        (isRecord(flat.relationships) && isRecord(flat.relationships.tracks))
      if (hasPageShape) collectPageData(flat)

      const type = asString(flat.type).toLowerCase()
      if (isAppleCollectionType(type)) pushMeta(flat)
    }

    for (const child of Object.values(node)) {
      if (typeof child === 'object' && child !== null) visit(child, depth + 1)
    }
  }

  visit(value, 0)

  // Select the collection metadata: prefer matching type/id and richer records.
  let bestMeta: JsonObject | null = null
  let bestMetaScore = -Infinity
  for (const candidate of metaCandidates) {
    let score = 1
    const type = asString(candidate.type).toLowerCase()
    if (url.kind === 'album' ? type.includes('album') : type.includes('playlist')) score += 4
    if (String(candidate.id ?? '') === url.id) score += 3
    if (resolveAppleArtwork(candidate.artwork ?? candidate.image ?? candidate.images)) score += 1
    if (extractAppleDescription(candidate)) score += 1
    if (extractAppleCreator(candidate)) score += 1
    if (readAppleTrackCount(candidate) !== null) score += 1
    if (score > bestMetaScore) {
      bestMeta = candidate
      bestMetaScore = score
    }
  }

  // Select the track list: trusted containers first, then resources, then sections.
  let bestTracks: AppleTrackCandidate | null = null
  for (const candidate of trackCandidates) {
    if (
      bestTracks === null ||
      candidate.priority < bestTracks.priority ||
      (candidate.priority === bestTracks.priority && candidate.tracks.length > bestTracks.tracks.length)
    ) {
      bestTracks = candidate
    }
  }

  const name = bestMeta ? asString(bestMeta.name) || asString(bestMeta.title) : ''
  const artworkSource = bestMeta
    ? (bestMeta.artwork ?? bestMeta.image ?? bestMeta.images ?? bestMeta.coverArt)
    : undefined
  const mappedTracks = bestTracks?.tracks ?? []
  const tracks =
    url.kind === 'album' && name
      ? mappedTracks.map((track) => (track.album ? track : { ...track, album: name }))
      : mappedTracks
  return {
    name,
    cover: resolveAppleArtwork(artworkSource),
    creator: bestMeta ? extractAppleCreator(bestMeta) : '',
    description: bestMeta ? extractAppleDescription(bestMeta) : '',
    tracks,
    rawCount: bestTracks?.rawCount ?? 0,
    total: bestMeta ? readAppleTrackCount(bestMeta) : null,
    structured: sawPayload || metaCandidates.length > 0 || bestTracks !== null,
  }
}

// ---------------------------------------------------------------------------
// Apple Music — JSON-LD fallback
// ---------------------------------------------------------------------------

function ldTypeIncludes(value: unknown, expected: string): boolean {
  if (typeof value === 'string') return value === expected
  if (Array.isArray(value)) return value.some((entry) => typeof entry === 'string' && entry === expected)
  return false
}

function findJsonLdCollection(value: unknown, url: ExternalPlaylistUrl, depth = 0): JsonObject | null {
  if (depth > 12) return null
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findJsonLdCollection(entry, url, depth + 1)
      if (found) return found
    }
    return null
  }
  if (!isRecord(value)) return null
  const wanted = url.kind === 'album' ? 'MusicAlbum' : 'MusicPlaylist'
  const types = [wanted, 'MusicPlaylist', 'MusicAlbum']
  for (const type of types) {
    if (ldTypeIncludes(value['@type'], type) && asString(value.name)) return value
  }
  for (const child of Object.values(value)) {
    if (typeof child === 'object' && child !== null) {
      const found = findJsonLdCollection(child, url, depth + 1)
      if (found) return found
    }
  }
  return null
}

function collectJsonLdDraft(parsed: unknown, url: ExternalPlaylistUrl): PlaylistDraft | null {
  const entity = findJsonLdCollection(parsed, url)
  if (!entity) return null
  const name = asString(entity.name)
  if (!name) return null

  const fallbackAlbum = url.kind === 'album' ? name : ''
  const rawList: unknown[] = Array.isArray(entity.track)
    ? entity.track
    : Array.isArray(entity.tracks)
      ? entity.tracks
      : []
  const tracks: ExternalPlaylistTrack[] = []
  for (const raw of rawList) {
    const mapped = mapAppleTrackRecord(raw, fallbackAlbum)
    if (mapped) tracks.push(mapped)
  }

  return {
    name,
    cover: resolveAppleArtwork(entity.image ?? entity.thumbnailUrl),
    creator: extractAppleCreator(entity),
    description: extractAppleDescription(entity),
    tracks,
    rawCount: rawList.length,
    total: readAppleTrackCount(entity),
    structured: true,
  }
}

// ---------------------------------------------------------------------------
// Apple Music — page parser (serialized-server-data first, JSON-LD fallback)
// ---------------------------------------------------------------------------

function betterDraft(current: PlaylistDraft | null, candidate: PlaylistDraft): PlaylistDraft {
  if (!candidate.name) return current ?? candidate
  if (!current || !current.name) return candidate
  if (candidate.tracks.length > current.tracks.length) return candidate
  return current
}

/**
 * Pure parser for a public Apple Music playlist/album page. Prefers embedded
 * `serialized-server-data` (including MusicKit `resources` shapes) and falls
 * back to schema.org JSON-LD when the serialized payload is absent or opaque.
 */
export function parseAppleMusicHtml(html: string, url: ExternalPlaylistUrl): ExternalPlaylistResult {
  const scripts = extractHtmlScripts(html)

  let withTracks: PlaylistDraft | null = null
  let emptyStructured: PlaylistDraft | null = null

  for (const script of scripts) {
    if (script.id !== 'serialized-server-data') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(script.content) as unknown
    } catch {
      continue
    }
    const draft = collectAppleSerializedDraft(parsed, url)
    if (draft.tracks.length > 0 && draft.name) {
      withTracks = betterDraft(withTracks, draft)
    } else if (draft.structured) {
      emptyStructured = betterDraft(emptyStructured, draft)
    }
  }

  if (!withTracks) {
    for (const script of scripts) {
      if (!script.type.toLowerCase().includes('ld+json')) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(script.content) as unknown
      } catch {
        continue
      }
      const draft = collectJsonLdDraft(parsed, url)
      if (draft && draft.tracks.length > 0 && draft.name) {
        withTracks = betterDraft(withTracks, draft)
      } else if (draft) {
        emptyStructured = betterDraft(emptyStructured, draft)
      }
    }
  }

  if (!withTracks) {
    if (emptyStructured) throw emptyPlaylistError()
    throw parseFailedError()
  }

  return buildExternalPlaylistResult(url, withTracks, withTracks.tracks, {
    rawCount: withTracks.rawCount,
    upstreamTotal: withTracks.total,
  })
}

// ---------------------------------------------------------------------------
// Provider fetchers and public entrypoint
// ---------------------------------------------------------------------------

async function fetchSpotifyEmbed(url: ExternalPlaylistUrl, ctx: FetchContext): Promise<ExternalPlaylistResult> {
  const embedUrl = `https://${SPOTIFY_WEB_HOST}/embed/${url.kind}/${url.id}`
  const response = await requestUpstream(ctx, embedUrl, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: HTML_ACCEPT,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
  })
  const html = await readResponseText(response)
  return parseSpotifyEmbedHtml(html, url)
}

async function fetchAppleMusicHtml(url: ExternalPlaylistUrl, ctx: FetchContext): Promise<ExternalPlaylistResult> {
  const response = await requestUpstream(ctx, url.canonicalUrl, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: HTML_ACCEPT,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    allowSafeRedirect: (location) => {
      try {
        const resolved = new URL(location, url.canonicalUrl).toString()
        const redirected = parseExternalPlaylistUrl(resolved)
        if (
          redirected &&
          redirected.provider === 'apple-music' &&
          redirected.kind === url.kind &&
          redirected.id === url.id
        ) {
          return redirected.canonicalUrl
        }
      } catch {
        return null
      }
      return null
    },
  })
  const html = await readResponseText(response)
  return parseAppleMusicHtml(html, url)
}

/**
 * Resolve a public Spotify / Apple Music playlist or album link into a
 * normalized track list. All network traffic goes through `deps.fetchImpl`
 * with manual redirects and a hard timeout; anything outside the provider
 * whitelist is rejected before a request is made.
 */
export async function fetchExternalPlaylist(
  rawUrl: string,
  deps: ExternalPlaylistDeps = {},
): Promise<ExternalPlaylistResult> {
  const url = parseExternalPlaylistUrl(rawUrl)
  if (!url) throw invalidUrlError()

  const ctx = createFetchContext(deps)
  const env = deps.env ?? process.env

  if (url.provider === 'spotify') {
    const clientId = env.SPOTIFY_CLIENT_ID?.trim() ?? ''
    const clientSecret = env.SPOTIFY_CLIENT_SECRET?.trim() ?? ''
    if (clientId && clientSecret) {
      return fetchSpotifyWithApi(url, clientId, clientSecret, ctx)
    }
    return fetchSpotifyEmbed(url, ctx)
  }

  return fetchAppleMusicHtml(url, ctx)
}
