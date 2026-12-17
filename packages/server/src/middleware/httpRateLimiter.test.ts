import type { NextFunction, Request, Response } from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRateLimiter, HTTP_RATE_LIMIT_CODE, HTTP_RATE_LIMIT_MESSAGE } from './httpRateLimiter.js'

interface FakeResponseState {
  statusCode: number
  body: unknown
  headers: Record<string, string>
}

function createResponse(): { res: Response; state: FakeResponseState } {
  const state: FakeResponseState = { statusCode: 200, body: undefined, headers: {} }
  const res = {
    status(code: number) {
      state.statusCode = code
      return res
    },
    json(body: unknown) {
      state.body = body
      return res
    },
    setHeader(name: string, value: string) {
      state.headers[name.toLowerCase()] = String(value)
      return res
    },
  } as unknown as Response
  return { res, state }
}

function createRequest(overrides: Record<string, unknown> = {}): Request {
  return {
    ip: '203.0.113.10',
    socket: { remoteAddress: '198.51.100.20' },
    ...overrides,
  } as unknown as Request
}

function invoke(
  limiter: ReturnType<typeof createRateLimiter>,
  req: Request,
): { nextCalled: boolean; state: FakeResponseState } {
  const { res, state } = createResponse()
  let nextCalled = false
  const next: NextFunction = () => {
    nextCalled = true
  }
  limiter.middleware(req, res, next)
  return { nextCalled, state }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createRateLimiter', () => {
  it('allows up to max requests then answers 429 with JSON and Retry-After', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'))
    const limiter = createRateLimiter({ windowMs: 60_000, max: 2 })

    expect(invoke(limiter, createRequest()).nextCalled).toBe(true)
    expect(invoke(limiter, createRequest()).nextCalled).toBe(true)
    const limited = invoke(limiter, createRequest())
    expect(limited.nextCalled).toBe(false)
    expect(limited.state.statusCode).toBe(429)
    expect(limited.state.body).toEqual({ error: HTTP_RATE_LIMIT_MESSAGE, code: HTTP_RATE_LIMIT_CODE })
    expect(limited.state.body).toEqual({ error: '请求过于频繁，请稍后重试', code: 'RATE_LIMITED' })
    expect(limited.state.headers['retry-after']).toBe('60')
  })

  it('reports the remaining seconds in Retry-After and resets the bucket after the window', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2025-01-01T00:00:00.000Z'))
    const limiter = createRateLimiter({ windowMs: 10_000, max: 1 })

    expect(invoke(limiter, createRequest()).nextCalled).toBe(true)
    vi.advanceTimersByTime(2_500)
    const limited = invoke(limiter, createRequest())
    expect(limited.state.statusCode).toBe(429)
    expect(limited.state.headers['retry-after']).toBe('8')

    vi.advanceTimersByTime(7_499)
    expect(invoke(limiter, createRequest()).nextCalled).toBe(false)

    vi.advanceTimersByTime(1)
    const afterWindow = invoke(limiter, createRequest())
    expect(afterWindow.nextCalled).toBe(true)
    expect(afterWindow.state.statusCode).toBe(200)
  })

  it('reset() forgets every bucket immediately', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1 })
    expect(invoke(limiter, createRequest()).nextCalled).toBe(true)
    expect(invoke(limiter, createRequest()).nextCalled).toBe(false)

    limiter.reset()
    expect(invoke(limiter, createRequest()).nextCalled).toBe(true)
  })

  it('prefers req.identityUserId over the client IP as the bucket key', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1 })

    expect(invoke(limiter, createRequest({ identityUserId: 'user-1', ip: '1.1.1.1' })).nextCalled).toBe(true)
    // Same identity from another address is still limited.
    expect(invoke(limiter, createRequest({ identityUserId: 'user-1', ip: '2.2.2.2' })).nextCalled).toBe(false)
    // Another identity from the first address gets its own bucket.
    expect(invoke(limiter, createRequest({ identityUserId: 'user-2', ip: '1.1.1.1' })).nextCalled).toBe(true)
    // Unauthenticated requests fall back to IP and do not share identity buckets.
    expect(invoke(limiter, createRequest({ ip: '1.1.1.1' })).nextCalled).toBe(true)
    expect(invoke(limiter, createRequest({ ip: '1.1.1.1' })).nextCalled).toBe(false)
    expect(invoke(limiter, createRequest({ ip: '3.3.3.3' })).nextCalled).toBe(true)
  })

  it('falls back to socket.remoteAddress when req.ip is unavailable', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1 })
    expect(invoke(limiter, createRequest({ ip: undefined, socket: { remoteAddress: '9.9.9.9' } })).nextCalled).toBe(
      true,
    )
    expect(invoke(limiter, createRequest({ ip: '', socket: { remoteAddress: '9.9.9.9' } })).nextCalled).toBe(false)
    expect(invoke(limiter, createRequest({ ip: undefined, socket: { remoteAddress: '8.8.8.8' } })).nextCalled).toBe(
      true,
    )
  })

  it('uses a custom key when provided and keeps limiters independent', () => {
    const first = createRateLimiter({
      windowMs: 60_000,
      max: 1,
      key: (req) => (req as unknown as { teamKey?: string }).teamKey,
    })
    const second = createRateLimiter({ windowMs: 60_000, max: 1 })

    expect(invoke(first, createRequest({ identityUserId: 'user-1', teamKey: 'team-a' })).nextCalled).toBe(true)
    expect(invoke(first, createRequest({ identityUserId: 'user-2', teamKey: 'team-a' })).nextCalled).toBe(false)
    expect(invoke(first, createRequest({ identityUserId: 'user-2', teamKey: 'team-b' })).nextCalled).toBe(true)
    // A custom key returning nothing falls back to the default identity/IP key.
    expect(invoke(first, createRequest({ identityUserId: 'user-3' })).nextCalled).toBe(true)
    expect(invoke(first, createRequest({ identityUserId: 'user-3' })).nextCalled).toBe(false)

    expect(invoke(second, createRequest({ identityUserId: 'user-3' })).nextCalled).toBe(true)
    first.reset()
    expect(invoke(second, createRequest({ identityUserId: 'user-3' })).nextCalled).toBe(false)
  })
})
