import {
  searchQuerySchema,
  urlQuerySchema,
  lyricQuerySchema,
  lyricSourceSchema,
  lyricCandidatesQuerySchema,
  lyricMatchQuerySchema,
  coverQuerySchema,
  playlistQuerySchema,
  playlistSearchQuerySchema,
  trackQuerySchema,
  defaultQueueTracksQuerySchema,
  discoverQuerySchema,
  similarTracksQuerySchema,
  sanitizeCoverProxyUrl,
  type DefaultQueueTrackRef,
  type LyricSource,
  type MusicSource,
  type Track,
} from '@music-together/shared'
import { Router, type Router as RouterType, type Request, type Response } from 'express'
import type { ZodSchema } from 'zod'
import { musicProvider, PlaylistSearchLimitError, SearchUpstreamError, BANDCAMP_UA } from '../services/musicProvider.js'
import { getDiscoverFeed, getSimilarTracks } from '../services/discoverService.js'
import { searchLyricCandidates, matchBestLyric } from '../services/lyricMatchService.js'
import { KugouShortCodeError } from '../services/kugouShortCodeService.js'
import * as authService from '../services/authService.js'
import { roomRepo } from '../repositories/roomRepository.js'
import { resolveDefaultQueueRefs } from '../utils/defaultQueueRef.js'
import { logger } from '../utils/logger.js'
import { readCoverResponse } from '../utils/coverResponse.js'
import { Readable } from 'node:stream'
import { z } from 'zod/v4'
import { externalPlaylistRouter } from './externalPlaylist.js'

const router: RouterType = Router()

type PlaylistCookieResult = { authorized: true; cookie: string | null } | { authorized: false }

function resolvePlaylistCookie(
  req: Request,
  res: Response,
  source: MusicSource,
  roomId?: string,
): PlaylistCookieResult {
  if (!roomId) return { authorized: true, cookie: null }

  const identityUserId = req.identityUserId
  if (!identityUserId) {
    res.status(401).json({ error: 'Unauthorized' })
    return { authorized: false }
  }

  const room = roomRepo.get(roomId)
  if (!room || !room.users.some((user) => user.id === identityUserId)) {
    res.status(403).json({ error: 'Forbidden' })
    return { authorized: false }
  }

  return {
    authorized: true,
    cookie: authService.getUserCookie(identityUserId, source, roomId),
  }
}

function respondPlaylistLimitError(res: Response, error: PlaylistSearchLimitError): void {
  res.status(422).json({
    error: error.message,
    code: error.code,
    maxTracks: error.maxTracks,
    ...(error.actualTracks === undefined ? {} : { actualTracks: error.actualTracks }),
  })
}

/**
 * Wrap an async route handler with validation + error handling.
 * Eliminates repeated try/catch + Zod boilerplate in each route.
 */
function validated<T>(
  schema: ZodSchema<T>,
  label: string,
  handler: (data: T, req: Request, res: Response) => Promise<void>,
) {
  return async (req: Request, res: Response) => {
    try {
      const parsed = schema.safeParse(req.query)
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid query parameters' })
        return
      }
      await handler(parsed.data, req, res)
    } catch (err) {
      logger.error(`${label} failed`, err)
      res.status(500).json({ error: 'Internal server error' })
    }
  }
}

router.get(
  '/discover',
  validated(discoverQuerySchema, 'Discover feed', async (data, req, res) => {
    const { source, kind, roomId, refresh } = data
    const auth = resolvePlaylistCookie(req, res, source, roomId)
    if (!auth.authorized) return

    try {
      const result = await getDiscoverFeed({
        source,
        kind,
        cookie: auth.cookie,
        refresh,
      })
      res.json(result)
    } catch (err) {
      logger.error('Discover feed upstream failed', err, { source, kind })
      res.status(503).json({ error: '推荐服务暂时不可用，请稍后重试' })
    }
  }),
)

router.get(
  '/similar',
  validated(similarTracksQuerySchema, 'Similar tracks', async (data, req, res) => {
    const { source, sourceId, title, artist, roomId, scope, targets: rawTargets, refresh } = data

    let neteaseCookie: string | null = null
    const seeds: Array<{ source: Track['source']; sourceId: string; title: string; artist?: string }> = []
    const excludeTracks: Array<{ source: Track['source']; sourceId: string; title?: string }> = []

    const pushSeedUnique = (item: { source: Track['source']; sourceId: string; title: string; artist?: string }) => {
      const key = `${item.source}:${item.sourceId}`
      if (seeds.some((s) => `${s.source}:${s.sourceId}` === key)) return
      seeds.push(item)
    }

    if (roomId) {
      const auth = resolvePlaylistCookie(req, res, 'netease', roomId)
      if (!auth.authorized) return
      neteaseCookie = auth.cookie

      const room = roomRepo.get(roomId)
      if (room) {
        if (room.currentTrack) {
          pushSeedUnique({
            source: room.currentTrack.source,
            sourceId: room.currentTrack.sourceId,
            title: room.currentTrack.title,
            artist: room.currentTrack.artist[0],
          })
        }
        if (scope === 'recent') {
          // 纳入房间全部已播历史（按播放时间倒序），不再截断为 3 首
          const recentHistory = [...room.playedHistory].sort((a, b) => b.playedAt - a.playedAt)
          for (const entry of recentHistory) {
            excludeTracks.push({
              source: entry.track.source,
              sourceId: entry.track.sourceId,
              title: entry.track.title,
            })
            pushSeedUnique({
              source: entry.track.source,
              sourceId: entry.track.sourceId,
              title: entry.track.title,
              artist: entry.track.artist[0],
            })
          }
          // 若当前无播且历史为空，再从队列里取种子
          if (seeds.length === 0) {
            for (const qTrack of room.queue) {
              pushSeedUnique({
                source: qTrack.source,
                sourceId: qTrack.sourceId,
                title: qTrack.title,
                artist: qTrack.artist[0],
              })
            }
          }
        }
      }
    }

    // 若未传 roomId 或房间里尚未命中种子，回退使用显式 query 参数
    if (seeds.length === 0 && source && sourceId) {
      pushSeedUnique({ source, sourceId, title: title ?? sourceId, artist })
    }

    const allowedTargets = new Set<'netease' | 'tencent' | 'youtube'>(['netease', 'tencent', 'youtube'])
    const parsedTargets = rawTargets
      ? rawTargets
          .split(',')
          .map((t) => t.trim())
          .filter((t): t is 'netease' | 'tencent' | 'youtube' =>
            allowedTargets.has(t as 'netease' | 'tencent' | 'youtube'),
          )
      : undefined

    try {
      const result = await getSimilarTracks({
        seeds,
        targets: parsedTargets && parsedTargets.length > 0 ? parsedTargets : undefined,
        excludeTracks,
        neteaseCookie,
        refresh,
      })
      res.json(result)
    } catch (err) {
      logger.error('Similar tracks upstream failed', err, { roomId, source, sourceId })
      res.status(503).json({ error: '相似歌曲推荐暂时不可用，请稍后重试' })
    }
  }),
)

router.get(
  '/search',
  validated(searchQuerySchema, 'Search', async (data, _req, res) => {
    const { source, keyword, limit: pageSize, page: pageNum, type } = data
    const searchOptions = { throwOnUpstreamFailure: true }
    try {
      if (type === 'album') {
        const albums = await musicProvider.searchAlbum(source, keyword, pageSize, pageNum, searchOptions)
        res.json({ tracks: albums, page: pageNum, hasMore: albums.length >= pageSize })
      } else if (type === 'playlist') {
        const playlists = await musicProvider.searchPlaylist(source, keyword, pageSize, pageNum, searchOptions)
        res.json({ tracks: playlists, page: pageNum, hasMore: playlists.length >= pageSize })
      } else if (type === 'video') {
        // 目前只有 YouTube 有「视频」检索（普通 YouTube 视频，非音乐库）
        const tracks = source === 'youtube' ? await musicProvider.searchYouTubeVideos(keyword, pageSize) : []
        res.json({ tracks, page: pageNum, hasMore: tracks.length >= pageSize })
      } else {
        const tracks = await musicProvider.search(source, keyword, pageSize, pageNum, searchOptions)
        res.json({ tracks, page: pageNum, hasMore: tracks.length >= pageSize })
      }
    } catch (err) {
      if (err instanceof SearchUpstreamError) {
        res.status(503).json({ error: err.message, code: err.code })
        return
      }
      throw err
    }
  }),
)

router.get(
  '/url',
  validated(urlQuerySchema, 'Get stream URL', async (data, _req, res) => {
    const { source, urlId, bitrate } = data
    const url = await musicProvider.getStreamUrl(source, urlId, bitrate)
    res.json({ url })
  }),
)

/**
 * bilibili 音频流代理：浏览器媒体请求无法携带 bilibili 的 Referer，CDN 会 403；
 * 由服务端带 Referer 拉流并转发 Range，主 CDN 失败时自动切换到 backupUrl。
 */
router.get(
  '/bilibili/stream',
  validated(
    z.object({
      id: z.string().regex(/^(?:BV[0-9A-Za-z]+|av\d+)$/i, '无效的 bilibili 视频 ID'),
      cid: z.coerce.number().int().positive().optional(),
      bitrate: z.coerce.number().int().min(1).max(999).default(320),
    }),
    'Bilibili stream proxy',
    async (data, req, res) => {
      const result = await musicProvider.getStreamUrlResult('bilibili', data.id, data.bitrate)
      const candidates = [result.url, result.backupUrl].filter((u): u is string => Boolean(u))
      if (candidates.length === 0) {
        res.status(502).json({ error: '无法获取 bilibili 播放链接' })
        return
      }

      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/89.0.4389.90 Safari/537.36 Edg/89.0.774.63',
        Referer: 'https://www.bilibili.com/',
      }
      if (typeof req.headers.range === 'string') headers.Range = req.headers.range
      if (typeof req.headers['if-range'] === 'string') headers['If-Range'] = req.headers['if-range']

      for (const candidate of candidates) {
        try {
          const upstream = await fetch(candidate, { headers, redirect: 'error' })
          if (!upstream.ok && upstream.status !== 206) {
            logger.warn(`bilibili stream candidate failed: ${upstream.status}`, { id: data.id })
            continue
          }
          res.status(upstream.status)
          for (const name of [
            'content-type',
            'content-length',
            'content-range',
            'accept-ranges',
            'cache-control',
            'etag',
            'last-modified',
            'expires',
          ]) {
            const value = upstream.headers.get(name)
            if (value) res.setHeader(name, value)
          }
          const body = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream)
          body.on('error', () => res.destroy())
          req.on('close', () => body.destroy())
          body.pipe(res)
          return
        } catch (err) {
          logger.error('bilibili stream candidate fetch failed', err, { id: data.id })
        }
      }

      if (!res.headersSent) res.status(502).json({ error: 'bilibili 音频流获取失败' })
      else res.end()
    },
  ),
)

/**
 * bandcamp 音频流代理（直连失败时的兜底通道）：每次进入都重新解析页面获取
 * 新鲜 token 的流地址（token 时效短），转发 Range。正常情况下客户端直连
 * t4.bcbits.com，不走此路由。
 */
router.get(
  '/bandcamp/stream',
  validated(
    z.object({
      id: z
        .string()
        .max(500)
        .regex(
          /^https:\/\/[A-Za-z0-9-]+\.bandcamp\.com\/(?:track|album)\/[A-Za-z0-9._%-]+(?:#\d+)?$/,
          '无效的 bandcamp 页面地址',
        ),
      bitrate: z.coerce.number().int().min(1).max(999).default(320),
    }),
    'Bandcamp stream proxy',
    async (data, req, res) => {
      const result = await musicProvider.getStreamUrlResult('bandcamp', data.id, data.bitrate)
      if (!result.url) {
        res.status(502).json({ error: result.detail ?? '无法获取 bandcamp 播放链接' })
        return
      }

      const headers: Record<string, string> = { 'User-Agent': BANDCAMP_UA }
      if (typeof req.headers.range === 'string') headers.Range = req.headers.range
      if (typeof req.headers['if-range'] === 'string') headers['If-Range'] = req.headers['if-range']

      try {
        const upstream = await fetch(result.url, { headers, redirect: 'error' })
        if (!upstream.ok && upstream.status !== 206) {
          logger.warn(`bandcamp stream upstream failed: ${upstream.status}`, { id: data.id })
          res.status(502).json({ error: 'bandcamp 音频流获取失败' })
          return
        }
        res.status(upstream.status)
        for (const name of [
          'content-type',
          'content-length',
          'content-range',
          'accept-ranges',
          'cache-control',
          'etag',
          'last-modified',
          'expires',
        ]) {
          const value = upstream.headers.get(name)
          if (value) res.setHeader(name, value)
        }
        const body = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream)
        body.on('error', () => res.destroy())
        req.on('close', () => body.destroy())
        body.pipe(res)
      } catch (err) {
        logger.error('bandcamp stream fetch failed', err, { id: data.id })
        if (!res.headersSent) res.status(502).json({ error: 'bandcamp 音频流获取失败' })
        else res.end()
      }
    },
  ),
)

/**
 * YouTube 音频流代理。
 *
 * 必须由服务端代理，不能把直链下发给客户端：googlevideo 的 URL 绑定生成时
 * 请求方的 IP（实测同一 URL 生成 IP 拉取 206、换 IP 403）。客户端分布在各处，
 * 直连必然失败。因此服务端解析 + 服务端转发，与 bilibili 模式一致。
 *
 * 不支持 cookies（实测带登录态会触发 SABR/DRM 路径，只剩 storyboard）。
 *
 * ⚠️ **必须始终带 Range 请求上游**：googlevideo 对「不带 Range 的完整请求」会
 * 强制限速到约 12 KB/s（实测），而带 Range（bytes=0- / 0-N）时是 14-30 MB/s。
 * 浏览器首次请求媒体时通常**不带** Range，若原样透传就会被限速拖死
 * （实测 4MB 音频跑 95 秒只下了 1MB）。因此无 Range 时补 `bytes=0-`。
 */
router.get(
  '/youtube/stream',
  validated(
    z.object({
      id: z
        .string()
        .regex(/^[A-Za-z0-9_-]{11}$/, '无效的 YouTube 视频 ID'),
      bitrate: z.coerce.number().int().min(1).max(999).default(320),
    }),
    'YouTube stream proxy',
    async (data, req, res) => {
      const result = await musicProvider.getStreamUrlResult('youtube', data.id, data.bitrate)
      if (!result.url) {
        res.status(502).json({ error: result.detail ?? '无法获取 YouTube 播放链接' })
        return
      }

      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      }
      // 关键：无 Range 时补 bytes=0-，否则 googlevideo 会限速到 ~12KB/s（见上方注释）
      headers.Range = typeof req.headers.range === 'string' ? req.headers.range : 'bytes=0-'
      if (typeof req.headers['if-range'] === 'string') headers['If-Range'] = req.headers['if-range']

      try {
        const upstream = await fetch(result.url, { headers, redirect: 'error' })
        if (!upstream.ok && upstream.status !== 206) {
          logger.warn(`youtube stream upstream failed: ${upstream.status}`, { id: data.id })
          res.status(502).json({ error: 'YouTube 音频流获取失败' })
          return
        }
        res.status(upstream.status)
        for (const name of [
          'content-type',
          'content-length',
          'content-range',
          'accept-ranges',
          'cache-control',
          'etag',
          'last-modified',
          'expires',
        ]) {
          const value = upstream.headers.get(name)
          if (value) res.setHeader(name, value)
        }
        const body = Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream)
        body.on('error', () => res.destroy())
        req.on('close', () => body.destroy())
        body.pipe(res)
      } catch (err) {
        logger.error('youtube stream fetch failed', err, { id: data.id })
        if (!res.headersSent) res.status(502).json({ error: 'YouTube 音频流获取失败' })
        else res.end()
      }
    },
  ),
)

router.get(
  '/default-queue/tracks',
  validated(defaultQueueTracksQuerySchema, 'Default queue tracks', async (data, req, res) => {
    const identityUserId = req.identityUserId
    if (!identityUserId) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const room = roomRepo.get(data.roomId)
    if (!room) {
      res.status(404).json({ error: 'Room not found' })
      return
    }
    const user = room.users.find((u) => u.id === identityUserId)
    if (!user || (user.role !== 'owner' && user.role !== 'admin')) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }

    const ids = [...new Set(data.ids.split(',').map((id) => id.trim()).filter(Boolean))].slice(0, 50)
    if (ids.length === 0) {
      res.status(400).json({ error: 'No track ids provided' })
      return
    }

    const byId = new Map(room.defaultQueue.map((ref) => [ref.id, ref]))
    const refs = ids
      .map((id) => byId.get(id))
      .filter((ref): ref is DefaultQueueTrackRef => Boolean(ref))
    const { tracks, missingIds } = await resolveDefaultQueueRefs(data.roomId, refs)
    const notFound = ids.filter((id) => !byId.has(id))
    res.json({ tracks, missingIds: [...missingIds, ...notFound] })
  }),
)

router.get(
  '/lyric',
  validated(lyricQuerySchema, 'Get lyric', async (data, _req, res) => {
    const { source, lyricId } = data
    const result = await musicProvider.getLyric(source, lyricId)
    res.json(result)
  }),
)

router.get(
  '/lyric/candidates',
  validated(lyricCandidatesQuerySchema, 'Search lyric candidates', async (data, _req, res) => {
    let sources: LyricSource[] | undefined
    if (data.sources) {
      const raw = data.sources
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const parsedSources: LyricSource[] = []
      for (const s of raw) {
        const parsed = lyricSourceSchema.safeParse(s)
        if (!parsed.success) {
          res.status(400).json({ error: `Invalid lyric source: ${s}` })
          return
        }
        if (!parsedSources.includes(parsed.data)) {
          parsedSources.push(parsed.data)
        }
      }
      if (parsedSources.length > 0) {
        sources = parsedSources
      }
    }

    const candidates = await searchLyricCandidates({
      title: data.title,
      artist: data.artist,
      album: data.album,
      duration: data.duration,
      keyword: data.keyword,
      sources,
      limit: data.limit,
    })
    res.json({ candidates })
  }),
)

router.get(
  '/lyric/match',
  validated(lyricMatchQuerySchema, 'Match lyric', async (data, _req, res) => {
    const result = await matchBestLyric({
      title: data.title,
      artist: data.artist,
      album: data.album,
      duration: data.duration,
      excludeSource: data.excludeSource,
    })
    res.json(result)
  }),
)

router.get(
  '/cover',
  validated(coverQuerySchema, 'Get cover', async (data, _req, res) => {
    const { source, picId, size } = data
    const url = await musicProvider.getCover(source, picId, size)
    res.json({ url })
  }),
)

router.get(
  '/playlist',
  validated(playlistQuerySchema, 'Get playlist', async (data, req, res) => {
    const { source, id, limit, offset, total, roomId, type } = data

    const auth = resolvePlaylistCookie(req, res, source, roomId)
    if (!auth.authorized) return

    try {
      const result = await musicProvider.getPlaylistPage(source, id, limit, offset, total, auth.cookie, type)
      res.json({ tracks: result.tracks, total: result.total, offset, hasMore: result.hasMore })
    } catch (error) {
      if (error instanceof PlaylistSearchLimitError) {
        respondPlaylistLimitError(res, error)
        return
      }
      throw error
    }
  }),
)

router.get(
  '/playlist/search',
  validated(playlistSearchQuerySchema, 'Search playlist', async (data, req, res) => {
    const { source, id, keyword, page, limit, total, roomId, type } = data
    const auth = resolvePlaylistCookie(req, res, source, roomId)
    if (!auth.authorized) return

    try {
      const result = await musicProvider.searchPlaylistTracks(
        source,
        id,
        keyword,
        page,
        limit,
        total,
        auth.cookie,
        type,
      )
      res.json({ tracks: result.tracks, total: result.total, page, hasMore: result.hasMore })
    } catch (error) {
      if (error instanceof PlaylistSearchLimitError) {
        respondPlaylistLimitError(res, error)
        return
      }
      throw error
    }
  }),
)

router.get(
  '/track',
  validated(trackQuerySchema, 'Get track by ID', async (data, _req, res) => {
    let cookie: string | null = null
    if (data.roomId) {
      const identityUserId = _req.identityUserId
      if (identityUserId) {
        const room = roomRepo.get(data.roomId)
        if (room && room.users.some((u) => u.id === identityUserId)) {
          cookie = authService.getUserCookie(identityUserId, data.source, data.roomId)
        }
      }
    }

    let track
    try {
      track = await musicProvider.getTrackById(data.source, data.id, cookie)
    } catch (error) {
      if (error instanceof KugouShortCodeError) {
        res.status(error.httpStatus).json({ error: error.message, code: error.code })
        return
      }
      throw error
    }
    if (!track) {
      res.status(404).json({ error: '歌曲未找到' })
      return
    }
    res.json({ track })
  }),
)

// ---------------------------------------------------------------------------
// 封面图片代理 — 解决外部 CDN（如 QQ 音乐 y.gtimg.cn）的 CORS 限制
// AMLL 的 BackgroundRender 用 WebGL 纹理加载图片，需要同源或 CORS 允许
// ---------------------------------------------------------------------------
router.get('/cover-proxy', async (req: Request, res: Response) => {
  const imageUrl = req.query.url as string | undefined
  if (!imageUrl) {
    res.status(400).json({ error: 'Missing url parameter' })
    return
  }

  try {
    const safeImageUrl = sanitizeCoverProxyUrl(imageUrl)
    if (!safeImageUrl) {
      res.status(403).json({ error: 'Host not allowed' })
      return
    }

    const response = await fetch(safeImageUrl, {
      signal: AbortSignal.timeout(10_000),
      headers: { 'User-Agent': 'Mozilla/5.0' },
      redirect: 'error',
    })

    if (!response.ok) {
      res.status(response.status).json({ error: 'Upstream fetch failed' })
      return
    }

    // 分块读取并限制实际（解压后）大小；读取异常仍会被当前 try/catch 捕获。
    const cover = await readCoverResponse(response)
    if (!cover.ok) {
      res.status(cover.status).json({ error: cover.error })
      return
    }

    res.setHeader('Content-Type', cover.contentType)
    res.setHeader('Content-Length', String(cover.buffer.length))
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'public, max-age=86400') // 24h 缓存
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.status(200).end(cover.buffer)
  } catch (err) {
    logger.error('Cover proxy failed', err, { imageUrl })
    if (!res.headersSent) {
      res.status(504).json({ error: 'Cover proxy failed' })
    } else {
      res.end()
    }
  }
})

// 外部歌单导入（Spotify / Apple Music）：解析与跨平台曲目匹配，自带校验与限流
router.use('/external-playlist', externalPlaylistRouter)

export default router
