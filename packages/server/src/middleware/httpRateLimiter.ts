import type { NextFunction, Request, Response } from 'express'

export const HTTP_RATE_LIMIT_MESSAGE = '请求过于频繁，请稍后重试'
export const HTTP_RATE_LIMIT_CODE = 'RATE_LIMITED'

export interface HttpRateLimiterOptions {
  /** Fixed window length in milliseconds. */
  windowMs: number
  /** Maximum accepted requests per key inside one window. */
  max: number
  /** Optional custom bucket key; defaults to identity user, then client IP. */
  key?: (req: Request) => string | undefined | null
}

export interface HttpRateLimiter {
  middleware: (req: Request, res: Response, next: NextFunction) => void
  reset: () => void
}

interface Bucket {
  count: number
  resetAt: number
}

/** Upper bound on tracked keys so a flood of distinct IPs cannot grow memory without limit. */
const MAX_BUCKETS = 10_000

function defaultKey(req: Request): string {
  if (req.identityUserId) return `user:${req.identityUserId}`
  const ip = req.ip || req.socket?.remoteAddress || ''
  return `ip:${ip || 'unknown'}`
}

/**
 * Small in-memory fixed-window rate limiter for HTTP routes. It owns no
 * timers: expired buckets are dropped lazily on access and the map is capped.
 */
export function createRateLimiter(options: HttpRateLimiterOptions): HttpRateLimiter {
  const windowMs =
    typeof options.windowMs === 'number' && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? Math.floor(options.windowMs)
      : 60_000
  const max =
    typeof options.max === 'number' && Number.isFinite(options.max) && options.max >= 0 ? Math.floor(options.max) : 1

  const buckets = new Map<string, Bucket>()

  const resolveKey = (req: Request): string => {
    const custom = options.key?.(req)
    if (typeof custom === 'string' && custom.length > 0) return custom
    return defaultKey(req)
  }

  const evictIfNeeded = (now: number): void => {
    if (buckets.size < MAX_BUCKETS) return
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key)
    }
    while (buckets.size >= MAX_BUCKETS) {
      const oldest = buckets.keys().next().value as string | undefined
      if (oldest === undefined) break
      buckets.delete(oldest)
    }
  }

  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now()
    const bucketKey = resolveKey(req)
    let bucket = buckets.get(bucketKey)
    if (!bucket || bucket.resetAt <= now) {
      evictIfNeeded(now)
      bucket = { count: 0, resetAt: now + windowMs }
      buckets.set(bucketKey, bucket)
    }

    bucket.count += 1
    if (bucket.count > max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
      res.setHeader('Retry-After', String(retryAfterSeconds))
      res.status(429).json({ error: HTTP_RATE_LIMIT_MESSAGE, code: HTTP_RATE_LIMIT_CODE })
      return
    }
    next()
  }

  const reset = (): void => {
    buckets.clear()
  }

  return { middleware, reset }
}
