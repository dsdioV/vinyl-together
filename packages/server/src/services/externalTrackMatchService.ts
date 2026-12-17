import {
  DEFAULT_EXTERNAL_PLAYLIST_SOURCES,
  type ExternalTrackMatchConfidence,
  type ExternalTrackMatchInput,
  type ExternalTrackMatchResult,
  type MusicSource,
  type Track,
} from '@music-together/shared'
import { toSimplifiedChinese } from '../utils/zhNormalize.js'
import { hasVersionTag, normalizeMatchText, stripNoiseSuffixes, textSimilarity } from './lyricMatchService.js'
import { musicProvider } from './musicProvider.js'

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface ExternalTrackScore {
  /** Weighted score clamped to [0, 1], rounded to 4 decimals. */
  score: number
  titleSim: number
  artistSim: number
  /** Absolute duration difference in seconds, or null when either side is unknown. */
  durationDiff: number | null
  /** Positive penalty subtracted from the base score (0, 0.25 or 0.15). */
  versionPenalty: number
}

export interface ExternalTrackMatchOptions {
  preferredSources?: readonly MusicSource[]
  search?: (source: MusicSource, keyword: string, limit: number) => Promise<Track[]>
  limit?: number
}

// ---------------------------------------------------------------------------
// Title cleaning: featuring credits and trailing version noise
// ---------------------------------------------------------------------------

/** `(feat. X)`, `[ft. X]`, `（featuring X）` style credits inside brackets. */
const FEAT_BRACKET_RE = /\s*[([【（]\s*(?:feat|ft|featuring)(?:\.\s*|\s+)([^)\]】）]+)[)\]】）]/gi
/** Trailing `feat. X` / `ft. X` / `featuring X` without brackets. */
const FEAT_INLINE_RE = /\s+(?:feat|ft|featuring)(?:\.\s*|\s+)(.+)$/i
/** Dash-suffixed remaster notes that `stripNoiseSuffixes` does not cover. */
const DASH_REMASTER_RE =
  /\s*[-–—]\s*(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|\d{4}\s+remaster(?:ed)?)(?:\s+version)?\s*$/i
/** Dash-suffixed official video/audio markers. */
const DASH_OFFICIAL_RE =
  /\s*[-–—]\s*(?:official\s+(?:music\s+|lyric\s+)?(?:video|audio)|lyric\s+video|official\s+mv)\s*$/i

function stripTrailingNoise(text: string): string {
  let current = text.trim()
  for (let i = 0; i < 3; i++) {
    const next = current.replace(DASH_REMASTER_RE, '').replace(DASH_OFFICIAL_RE, '').trim()
    if (next === current) break
    current = next
  }
  return current
}

interface TitleAnalysis {
  /** Display-ish title with featuring credits removed. */
  title: string
  /** Raw featuring artist strings lifted out of the title. */
  featured: string[]
}

function analyzeTitle(rawTitle: string): TitleAnalysis {
  let title = rawTitle
  const featured: string[] = []

  title = title.replace(FEAT_BRACKET_RE, (_match, captured: string) => {
    featured.push(captured)
    return ' '
  })

  for (let i = 0; i < 3; i++) {
    const match = FEAT_INLINE_RE.exec(title)
    if (!match || match.index === undefined) break
    featured.push(match[1])
    title = title.slice(0, match.index)
  }

  return {
    title: title.replace(/\s+/g, ' ').trim(),
    featured: featured.map((value) => stripTrailingNoise(value)).filter(Boolean),
  }
}

interface PreparedTitle {
  /** Title used for similarity and search: feat removed, noise suffixes stripped. */
  cleaned: string
  featured: string[]
}

function prepareTitle(rawTitle: string): PreparedTitle {
  const analysis = analyzeTitle(rawTitle)
  const stripped = stripTrailingNoise(stripNoiseSuffixes(analysis.title))
  return {
    cleaned: stripped || rawTitle.trim(),
    featured: analysis.featured,
  }
}

// ---------------------------------------------------------------------------
// Artist normalization and similarity
// ---------------------------------------------------------------------------

/**
 * Artist separators include slash, ampersand, commas, enumeration comma, the
 * collaboration cross, featuring credits and "with". Latin separators require
 * word boundaries so names like "Within Temptation" stay intact.
 */
const ARTIST_SPLIT_RE = /\s*(?:\/|&|,|、|，|×|\bfeat(?:\.\s*|\s+)|\bft(?:\.\s*|\s+)|\bfeaturing\s+|\bwith\b)\s*/i

const ARTIST_PLACEHOLDERS = new Set(['未知艺术家', '未知频道'])

function toArtistInputList(artist: string | string[] | undefined): string[] {
  if (Array.isArray(artist)) return artist.filter((entry): entry is string => typeof entry === 'string')
  if (typeof artist === 'string' && artist.trim()) return [artist]
  return []
}

/**
 * Convert raw artist strings (credits included) into normalized, de-duplicated
 * match keys, splitting collaborations on every supported separator.
 */
function normalizeExternalArtists(rawArtists: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of rawArtists) {
    const simplified = toSimplifiedChinese(raw).trim()
    if (!simplified) continue
    for (const part of simplified.split(ARTIST_SPLIT_RE)) {
      const piece = part.trim()
      if (!piece || ARTIST_PLACEHOLDERS.has(piece)) continue
      const normalized = normalizeMatchText(piece)
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized)
        out.push(normalized)
      }
    }
  }
  return out
}

function bestPartnerSimilarity(artist: string, others: readonly string[]): number {
  let best = 0
  for (const other of others) {
    const similarity = textSimilarity(artist, other)
    if (similarity > best) best = similarity
  }
  return best
}

/**
 * Bidirectional best-pair artist similarity. Each artist on either side is
 * paired with its best counterpart, both averages are then averaged. When
 * either side has no usable artist information we stay neutral at 0.5.
 */
function artistPairSimilarity(refArtists: readonly string[], candArtists: readonly string[]): number {
  if (refArtists.length === 0 || candArtists.length === 0) return 0.5
  let refTotal = 0
  for (const artist of refArtists) refTotal += bestPartnerSimilarity(artist, candArtists)
  let candTotal = 0
  for (const artist of candArtists) candTotal += bestPartnerSimilarity(artist, refArtists)
  return (refTotal / refArtists.length + candTotal / candArtists.length) / 2
}

// ---------------------------------------------------------------------------
// Scoring and classification
// ---------------------------------------------------------------------------

function isKnownDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function durationSimilarity(durationDiff: number): number {
  if (durationDiff <= 3) return 1
  if (durationDiff >= 20) return 0
  return 1 - (durationDiff - 3) / 17
}

const WEIGHT_TITLE = 0.55
const WEIGHT_ARTIST = 0.3
const WEIGHT_DURATION = 0.15
const FEATURED_CANDIDATE_PENALTY = 0.25
const MISSING_VERSION_PENALTY = 0.15

const EXACT_MIN_TITLE_SIM = 0.95
const EXACT_MIN_ARTIST_SIM = 0.8
const EXACT_MIN_SCORE = 0.85
const EXACT_MAX_DURATION_DIFF = 10
const FUZZY_MIN_SCORE = 0.55
const FUZZY_MIN_TITLE_SIM = 0.55
const FUZZY_MIN_ARTIST_SIM = 0.35

/** Score one search candidate against an external playlist track reference. */
export function scoreExternalTrackCandidate(ref: ExternalTrackMatchInput, cand: Track): ExternalTrackScore {
  const refTitle = prepareTitle(ref.title ?? '')
  const candTitle = prepareTitle(cand.title ?? '')

  const titleSim = textSimilarity(refTitle.cleaned, candTitle.cleaned)

  const refArtists = normalizeExternalArtists([...toArtistInputList(ref.artist), ...refTitle.featured])
  const candArtists = normalizeExternalArtists([...toArtistInputList(cand.artist), ...candTitle.featured])
  const artistSim = artistPairSimilarity(refArtists, candArtists)

  let durationDiff: number | null = null
  let durationSim = 0.5
  if (isKnownDuration(ref.duration) && isKnownDuration(cand.duration)) {
    durationDiff = Math.abs(ref.duration - cand.duration)
    durationSim = durationSimilarity(durationDiff)
  }

  const refHasVersionTag = hasVersionTag(ref.title ?? '')
  const candHasVersionTag = hasVersionTag(cand.title ?? '')
  const versionPenalty =
    !refHasVersionTag && candHasVersionTag
      ? FEATURED_CANDIDATE_PENALTY
      : refHasVersionTag && !candHasVersionTag
        ? MISSING_VERSION_PENALTY
        : 0

  const rawScore = WEIGHT_TITLE * titleSim + WEIGHT_ARTIST * artistSim + WEIGHT_DURATION * durationSim - versionPenalty
  const score = Number(Math.max(0, Math.min(1, rawScore)).toFixed(4))

  return { score, titleSim, artistSim, durationDiff, versionPenalty }
}

/**
 * Turn a score into a user-facing confidence. `exact` demands near-identical
 * title/artist, no version mismatch and (when both durations are known) at
 * most 10 seconds apart. `fuzzy` is a looser acceptable match. Everything
 * else is `unmatched`.
 */
export function classifyExternalMatch(score: ExternalTrackScore): ExternalTrackMatchConfidence {
  const durationOk = score.durationDiff === null || score.durationDiff <= EXACT_MAX_DURATION_DIFF
  if (
    score.titleSim >= EXACT_MIN_TITLE_SIM &&
    score.artistSim >= EXACT_MIN_ARTIST_SIM &&
    score.versionPenalty === 0 &&
    score.score >= EXACT_MIN_SCORE &&
    durationOk
  ) {
    return 'exact'
  }
  if (
    score.score >= FUZZY_MIN_SCORE &&
    score.titleSim >= FUZZY_MIN_TITLE_SIM &&
    score.artistSim >= FUZZY_MIN_ARTIST_SIM
  ) {
    return 'fuzzy'
  }
  return 'unmatched'
}

// ---------------------------------------------------------------------------
// Cross-platform search and ranking
// ---------------------------------------------------------------------------

const DEFAULT_SEARCH_LIMIT = 8
const MAX_SEARCH_LIMIT = 50
const MAX_RETURNED_CANDIDATES = 3

function defaultSearch(source: MusicSource, keyword: string, limit: number): Promise<Track[]> {
  return musicProvider.search(source, keyword, limit, 1)
}

/** Search keyword: cleaned title (feat removed, simplified) plus primary artist. */
function buildSearchKeyword(ref: ExternalTrackMatchInput): string {
  const prepared = prepareTitle(ref.title ?? '')
  const title = toSimplifiedChinese(prepared.cleaned).trim() || (ref.title ?? '').trim()
  const primaryArtist = normalizeExternalArtists(toArtistInputList(ref.artist))[0] ?? ''
  return `${title} ${primaryArtist}`.trim()
}

function trackIdentity(track: Track): string {
  return `${String(track.source ?? '')}:${String(track.sourceId || track.id || '')}`
}

function isUsableTrack(value: unknown): value is Track {
  return typeof value === 'object' && value !== null && typeof (value as Track).title === 'string'
}

interface RankedCandidate {
  track: Track
  score: ExternalTrackScore
  confidence: ExternalTrackMatchConfidence
  sourcePriority: number
  originalIndex: number
}

/**
 * Search the preferred platforms in parallel, score every candidate and return
 * the best match. Ties prefer the earlier source in `preferredSources`. A
 * failing source never prevents other sources from answering.
 */
export async function matchExternalTrack(
  input: ExternalTrackMatchInput,
  options: ExternalTrackMatchOptions = {},
): Promise<ExternalTrackMatchResult> {
  const sources: MusicSource[] = []
  for (const source of options.preferredSources ?? DEFAULT_EXTERNAL_PLAYLIST_SOURCES) {
    if (!sources.includes(source)) sources.push(source)
  }
  const empty: ExternalTrackMatchResult = { track: null, confidence: 'unmatched', score: 0, candidates: [] }
  if (sources.length === 0) return empty

  const keyword = buildSearchKeyword(input)
  if (!keyword) return empty

  const requestedLimit = options.limit
  const limit =
    typeof requestedLimit === 'number' && Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(requestedLimit)))
      : DEFAULT_SEARCH_LIMIT
  const search = options.search ?? defaultSearch

  const settled = await Promise.allSettled(
    sources.map((source) => Promise.resolve().then(() => search(source, keyword, limit))),
  )

  const ranked: RankedCandidate[] = []
  let originalIndex = 0
  settled.forEach((outcome, sourcePriority) => {
    if (outcome.status !== 'fulfilled' || !Array.isArray(outcome.value)) return
    for (const track of outcome.value) {
      if (!isUsableTrack(track)) continue
      const score = scoreExternalTrackCandidate(input, track)
      ranked.push({
        track,
        score,
        confidence: classifyExternalMatch(score),
        sourcePriority,
        originalIndex: originalIndex++,
      })
    }
  })

  ranked.sort((a, b) => {
    if (b.score.score !== a.score.score) return b.score.score - a.score.score
    if (a.sourcePriority !== b.sourcePriority) return a.sourcePriority - b.sourcePriority
    return a.originalIndex - b.originalIndex
  })

  const seen = new Set<string>()
  const unique: RankedCandidate[] = []
  for (const entry of ranked) {
    const identity = trackIdentity(entry.track)
    if (seen.has(identity)) continue
    seen.add(identity)
    unique.push(entry)
  }

  const best = unique[0]
  if (!best) return empty

  return {
    track: best.confidence === 'unmatched' ? null : best.track,
    confidence: best.confidence,
    score: best.score.score,
    candidates: unique.slice(0, MAX_RETURNED_CANDIDATES).map((entry) => entry.track),
  }
}
