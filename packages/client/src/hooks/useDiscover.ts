import { SERVER_URL } from '@/lib/config'
import { useRoomStore } from '@/stores/roomStore'
import type {
  DiscoverFeedKind,
  DiscoverFeedResult,
  DiscoverSource,
  SimilarScope,
  SimilarTracksResult,
  Track,
} from '@music-together/shared'

export type SimilarTargetFilter = 'all' | 'netease' | 'tencent' | 'youtube'
import { useCallback, useEffect, useRef, useState } from 'react'

export function useDiscover() {
  const [feed, setFeed] = useState<DiscoverFeedResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [similar, setSimilar] = useState<SimilarTracksResult | null>(null)
  const [similarLoading, setSimilarLoading] = useState(false)
  const [similarError, setSimilarError] = useState<string | null>(null)

  const cacheRef = useRef<Map<string, DiscoverFeedResult>>(new Map())
  const feedAbortRef = useRef<AbortController | null>(null)
  const feedReqIdRef = useRef(0)

  const similarAbortRef = useRef<AbortController | null>(null)
  const similarReqIdRef = useRef(0)

  useEffect(() => {
    return () => {
      feedAbortRef.current?.abort()
      similarAbortRef.current?.abort()
    }
  }, [])

  const fetchFeed = useCallback(
    async (source: DiscoverSource, kind: DiscoverFeedKind, options?: { refresh?: boolean; authKey?: string }) => {
      const refresh = options?.refresh ?? false
      const roomId = useRoomStore.getState().room?.id
      const cacheKey = `${source}:${kind}:${roomId ?? ''}:${options?.authKey ?? ''}`

      if (!refresh && kind !== 'fm') {
        const cached = cacheRef.current.get(cacheKey)
        if (cached) {
          feedAbortRef.current?.abort()
          setFeed(cached)
          setError(null)
          setLoading(false)
          return
        }
      }

      feedAbortRef.current?.abort()
      const controller = new AbortController()
      feedAbortRef.current = controller
      const reqId = ++feedReqIdRef.current

      setLoading(true)
      setError(null)

      try {
        const params = new URLSearchParams({ source, kind })
        if (roomId) params.set('roomId', roomId)
        if (refresh) params.set('refresh', 'true')

        const res = await fetch(`${SERVER_URL}/api/music/discover?${params.toString()}`, {
          signal: controller.signal,
          credentials: 'include',
        })
        const data = (await res.json().catch(() => null)) as (DiscoverFeedResult & { error?: string }) | null

        if (feedReqIdRef.current !== reqId) return

        if (!res.ok || !data) {
          setError(data?.error || '获取推荐内容失败，请稍后重试')
          setFeed(null)
          return
        }

        setFeed(data)
        setError(null)
        if (!data.requiresLogin && kind !== 'fm' && (data.tracks.length > 0 || data.playlists.length > 0)) {
          cacheRef.current.set(cacheKey, data)
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return
        if (feedReqIdRef.current !== reqId) return
        setError('网络请求失败，请检查连接后重试')
        setFeed(null)
      } finally {
        if (feedReqIdRef.current === reqId) setLoading(false)
      }
    },
    [],
  )

  const fetchSimilar = useCallback(
    async (options: {
      scope: SimilarScope
      target: SimilarTargetFilter
      refresh?: boolean
      fallbackTrack?: Track | null
    }) => {
      similarAbortRef.current?.abort()
      const controller = new AbortController()
      similarAbortRef.current = controller
      const reqId = ++similarReqIdRef.current

      setSimilarLoading(true)
      setSimilarError(null)

      try {
        const roomId = useRoomStore.getState().room?.id
        const params = new URLSearchParams({ scope: options.scope })
        if (roomId) params.set('roomId', roomId)
        if (options.target !== 'all') params.set('targets', options.target)
        if (options.refresh) params.set('refresh', 'true')
        if (options.fallbackTrack) {
          params.set('source', options.fallbackTrack.source)
          params.set('sourceId', options.fallbackTrack.sourceId)
          if (options.fallbackTrack.title) params.set('title', options.fallbackTrack.title)
          if (options.fallbackTrack.artist.length > 0) params.set('artist', options.fallbackTrack.artist[0] ?? '')
        }

        const res = await fetch(`${SERVER_URL}/api/music/similar?${params.toString()}`, {
          signal: controller.signal,
          credentials: 'include',
        })
        const data = (await res.json().catch(() => null)) as (SimilarTracksResult & { error?: string }) | null

        if (similarReqIdRef.current !== reqId) return

        if (!res.ok || !data) {
          setSimilarError(data?.error || '获取相似歌曲失败，请稍后重试')
          setSimilar(null)
          return
        }

        setSimilar(data)
        setSimilarError(null)
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return
        if (similarReqIdRef.current !== reqId) return
        setSimilarError('网络请求失败，请检查连接后重试')
        setSimilar(null)
      } finally {
        if (similarReqIdRef.current === reqId) setSimilarLoading(false)
      }
    },
    [],
  )

  const clearCache = useCallback(() => {
    cacheRef.current.clear()
  }, [])

  return {
    feed,
    loading,
    error,
    fetchFeed,
    similar,
    similarLoading,
    similarError,
    fetchSimilar,
    clearCache,
  }
}
