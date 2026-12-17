import {
  externalPlaylistMatchRequestSchema,
  externalPlaylistParseRequestSchema,
  isExternalPlaylistMatchBatchRequest,
  type ExternalPlaylistMatchBatchResponse,
} from '@music-together/shared'
import { Router, type Request, type Response, type Router as RouterType } from 'express'
import * as z from 'zod/v4'
import { createRateLimiter } from '../middleware/httpRateLimiter.js'
import { ExternalPlaylistError, fetchExternalPlaylist } from '../services/externalPlaylistService.js'
import { matchExternalTrack } from '../services/externalTrackMatchService.js'
import { logger } from '../utils/logger.js'

const router: RouterType = Router()

/** External playlist page parsing is expensive and hits third-party sites: 20/min per caller. */
const EXTERNAL_PLAYLIST_PARSE_RATE_LIMIT = { windowMs: 60_000, max: 20 } as const
/** Track matching fan-outs to several search providers: 300/min per caller. */
const EXTERNAL_PLAYLIST_MATCH_RATE_LIMIT = { windowMs: 60_000, max: 300 } as const

const parseRateLimiter = createRateLimiter(EXTERNAL_PLAYLIST_PARSE_RATE_LIMIT)
const matchRateLimiter = createRateLimiter(EXTERNAL_PLAYLIST_MATCH_RATE_LIMIT)

/** Test/support hook: forget every rate-limit bucket owned by these routes. */
export function resetExternalPlaylistRateLimits(): void {
  parseRateLimiter.reset()
  matchRateLimiter.reset()
}

const CJK_PATTERN = /[\u3400-\u9fff]/

/**
 * Zod's union reports one generic message for nested failures. Our schemas use
 * Chinese messages for every user-facing issue, so prefer the first Chinese
 * nested message and fall back to the top-level message.
 */
function firstValidationMessage(error: z.ZodError): string {
  const visit = (issues: readonly z.core.$ZodIssue[]): string | null => {
    for (const issue of issues) {
      if (issue.code === 'invalid_union') {
        for (const branch of issue.errors) {
          const nested = visit(branch)
          if (nested) return nested
        }
      }
      if (CJK_PATTERN.test(issue.message)) return issue.message
    }
    return null
  }
  return visit(error.issues) ?? '请求参数无效'
}

function requestBody(req: Request): unknown {
  return req.body ?? {}
}

router.post('/parse', parseRateLimiter.middleware, async (req: Request, res: Response) => {
  const parsed = externalPlaylistParseRequestSchema.safeParse(requestBody(req))
  if (!parsed.success) {
    res.status(400).json({ error: firstValidationMessage(parsed.error) })
    return
  }

  try {
    const result = await fetchExternalPlaylist(parsed.data.url)
    res.json(result)
  } catch (error) {
    if (error instanceof ExternalPlaylistError) {
      res.status(error.statusCode).json({ error: error.message, code: error.code })
      return
    }
    logger.error('External playlist parse failed', error)
    res.status(500).json({ error: '外部歌单解析失败，请稍后重试' })
  }
})

router.post('/match', matchRateLimiter.middleware, async (req: Request, res: Response) => {
  const parsed = externalPlaylistMatchRequestSchema.safeParse(requestBody(req))
  if (!parsed.success) {
    res.status(400).json({ error: firstValidationMessage(parsed.error) })
    return
  }

  try {
    const request = parsed.data
    if (isExternalPlaylistMatchBatchRequest(request)) {
      const matches = await Promise.all(
        request.tracks.map((track) => matchExternalTrack(track, { preferredSources: request.preferredSources })),
      )
      const payload: ExternalPlaylistMatchBatchResponse = { matches }
      res.json(payload)
      return
    }
    const result = await matchExternalTrack(request.track, { preferredSources: request.preferredSources })
    res.json(result)
  } catch (error) {
    logger.error('External playlist track match failed', error)
    res.status(500).json({ error: '歌曲匹配失败，请稍后重试' })
  }
})

export { router as externalPlaylistRouter }
export default router
