import { createServer, request as httpRequest, type Server as HttpServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Server } from 'socket.io'
import { attachPollingDuplicateGuard, type PollingDuplicateGuardOptions } from './pollingDuplicateGuard.js'
import type { TypedServer, TypedSocket } from './types.js'

interface RawResponse {
  status: number
  body: string
}

function rawRequest(
  port: number,
  path: string,
  options: { method?: 'GET' | 'POST'; body?: string; headers?: Record<string, string> } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('polling duplicate guard', () => {
  let httpServer: HttpServer
  let io: TypedServer
  let port: number
  let connectedSockets: TypedSocket[]

  async function startServer(guardOptions?: PollingDuplicateGuardOptions) {
    httpServer = createServer()
    io = new Server(httpServer, {
      transports: ['websocket', 'polling'],
      cors: { origin: true, credentials: true },
    }) as unknown as TypedServer
    connectedSockets = []
    io.on('connection', (socket) => {
      connectedSockets.push(socket)
    })
    attachPollingDuplicateGuard(io, guardOptions)
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    const address = httpServer.address()
    if (!address || typeof address === 'string') throw new Error('expected TCP address')
    port = address.port
  }

  afterEach(async () => {
    await new Promise<void>((resolve) => io.close(() => resolve()))
  })

  async function openPendingPoll() {
    const handshake = await rawRequest(port, '/socket.io/?EIO=4&transport=polling&t=hs')
    expect(handshake.status).toBe(200)
    const sid = (JSON.parse(handshake.body.slice(1)) as { sid: string }).sid
    const sidQuery = `&sid=${encodeURIComponent(sid)}`

    const connect = await rawRequest(port, `/socket.io/?EIO=4&transport=polling&t=post${sidQuery}`, {
      method: 'POST',
      body: '40',
      headers: { 'content-type': 'text/plain;charset=UTF-8' },
    })
    expect(connect.status).toBe(200)

    const ackPoll = await rawRequest(port, `/socket.io/?EIO=4&transport=polling&t=ack${sidQuery}`)
    expect(ackPoll.status).toBe(200)
    expect(ackPoll.body).toContain('40')
    return sidQuery
  }

  it('answers a duplicated handshake without creating a second Engine.IO session', async () => {
    await startServer()
    const path = '/socket.io/?EIO=4&transport=polling&t=dup-handshake'
    const first = await rawRequest(port, path)
    const duplicate = await rawRequest(port, path)

    expect(first.status).toBe(200)
    expect(first.body).toMatch(/^0\{"sid":/)
    expect(duplicate.status).toBe(204)
    expect(duplicate.body).toBe('')
  })

  it('keeps the session usable when a polling GET is repeated while the next poll is pending', async () => {
    await startServer()
    const sidQuery = await openPendingPoll()

    const pollPath = `/socket.io/?EIO=4&transport=polling&t=poll-a${sidQuery}`
    const firstPoll = rawRequest(port, pollPath)
    await sleep(40)
    const duplicatePoll = rawRequest(port, pollPath)
    const duplicateResponse = await duplicatePoll
    expect(duplicateResponse.status).toBe(204)
    expect(duplicateResponse.body).toBe('')

    const socket = connectedSockets[0]
    expect(socket?.connected).toBe(true)
    if (socket?.connected) socket.conn.send('2["diag:probe","ok"]')
    const firstResponse = await firstPoll
    expect(firstResponse.status).toBe(200)
    expect(firstResponse.body).toContain('diag:probe')
    expect(connectedSockets[0]?.connected).toBe(true)
  })

  it('still rejects the duplicate when it arrives only after a long poll completes past the window', async () => {
    await startServer({ windowMs: 500 })
    const sidQuery = await openPendingPoll()
    const longPollPath = `/socket.io/?EIO=4&transport=polling&t=long${sidQuery}`
    const longPoll = rawRequest(port, longPollPath)
    await sleep(800)

    const socket = connectedSockets[0]
    expect(socket?.connected).toBe(true)
    if (socket?.connected) socket.conn.send('2["diag:first","ok"]')
    const longResponse = await longPoll
    expect(longResponse.status).toBe(200)
    expect(longResponse.body).toContain('diag:first')

    const duplicatePoll = rawRequest(port, longPollPath)
    await sleep(40)
    const nextPoll = rawRequest(port, `/socket.io/?EIO=4&transport=polling&t=next${sidQuery}`)
    await sleep(40)
    if (socket?.connected) socket.conn.send('2["diag:second","ok"]')
    const [duplicateResponse, nextResponse] = await Promise.all([duplicatePoll, nextPoll])

    expect(duplicateResponse.status).toBe(204)
    expect(nextResponse.status).toBe(200)
    expect(nextResponse.body).toContain('diag:second')
    expect(connectedSockets[0]?.connected).toBe(true)
  })
})
