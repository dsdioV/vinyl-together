import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TypedServer } from './types.js'

/** 记住 polling GET 的时间窗口；长轮询到期或完成后窗口会从完成时刻重新计算。 */
const DUPLICATE_POLLING_GET_WINDOW_MS = 60_000
const MAX_REMEMBERED_POLLING_GETS = 4096

export interface PollingDuplicateGuardOptions {
  windowMs?: number
}

function pollingGetKey(url: string | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url, 'http://localhost')
    return parsed.searchParams.get('transport') === 'polling' ? url : null
  } catch {
    return null
  }
}

/**
 * Firefox 的双栈连接竞争可能把同一个 polling GET 从 IPv4 和 IPv6 各发一次。
 * Engine.IO 会把第二个并发 GET 判为 request overlap 并销毁整个会话，导致
 * 400 和无限重连。这里在 Engine.IO 之前拦下同 URL 的重复 GET：首个请求正常
 * 进入 Engine.IO，重复请求返回空的 204，不影响原会话继续收发。
 */
export function attachPollingDuplicateGuard(
  io: TypedServer,
  options: PollingDuplicateGuardOptions = {},
): void {
  const windowMs = options.windowMs ?? DUPLICATE_POLLING_GET_WINDOW_MS
  const recentPollingGets = new Map<string, number>()

  io.engine.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (req.method !== 'GET') {
      next()
      return
    }
    const key = pollingGetKey(req.url)
    if (!key) {
      next()
      return
    }

    const now = Date.now()
    for (const [seenKey, seenAt] of recentPollingGets) {
      if (now - seenAt < windowMs && recentPollingGets.size <= MAX_REMEMBERED_POLLING_GETS) break
      recentPollingGets.delete(seenKey)
    }

    if (recentPollingGets.has(key)) {
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
      return
    }

    const remember = () => {
      recentPollingGets.delete(key)
      recentPollingGets.set(key, Date.now())
    }
    remember()
    // 长轮询可能挂起数十秒；响应完成后再续期，覆盖 Firefox 在响应后才补发的重复 GET。
    res.once('finish', remember)
    res.once('close', remember)
    next()
  })
}
