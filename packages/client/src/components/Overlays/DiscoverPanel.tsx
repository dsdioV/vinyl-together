import { RandomAddButton } from '@/components/RandomAddButton'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { VirtualTrackList, type VirtualTrackListRef } from '@/components/VirtualTrackList'
import { useAuth } from '@/hooks/useAuth'
import { useDiscover, type SimilarTargetFilter } from '@/hooks/useDiscover'
import { getMyPlatformStatus, PLATFORM_ACTIVE, PLATFORM_LABELS, PLATFORM_TEXT } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { useAuthNoticeStore } from '@/stores/authNoticeStore'
import { useRoomStore } from '@/stores/roomStore'
import type {
  DiscoverFeedKind,
  DiscoverSource,
  MusicSource,
  PlayedTrack,
  Playlist,
  SimilarScope,
  Track,
} from '@music-together/shared'
import { AlertCircle, KeyRound, ListMusic, Loader2, Music2, RefreshCw, Sparkles } from 'lucide-react'
import { motion } from 'motion/react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

type DiscoverTab = DiscoverSource | 'similar'

const EMPTY_HISTORY: PlayedTrack[] = []
const EMPTY_QUEUE: Track[] = []

const DISCOVER_SOURCES: { id: DiscoverSource; label: string }[] = [
  { id: 'netease', label: '网易云' },
  { id: 'tencent', label: 'QQ' },
  { id: 'kugou', label: '酷狗' },
  { id: 'youtube', label: 'YouTube' },
]

const SIMILAR_TARGET_OPTIONS: { id: SimilarTargetFilter; label: string }[] = [
  { id: 'all', label: '全平台' },
  { id: 'netease', label: '网易云' },
  { id: 'tencent', label: 'QQ' },
  { id: 'youtube', label: 'YouTube' },
]

const PLATFORM_FEEDS: Record<DiscoverSource, Array<{ kind: DiscoverFeedKind; label: string }>> = {
  netease: [
    { kind: 'daily', label: '每日推荐' },
    { kind: 'fm', label: '私人漫游' },
    { kind: 'new', label: '精选新歌' },
    { kind: 'charts', label: '热门榜单' },
    { kind: 'playlists', label: '推荐歌单' },
  ],
  tencent: [
    { kind: 'daily', label: '每日推荐' },
    { kind: 'fm', label: '猜你喜欢' },
    { kind: 'charts', label: '热门榜单' },
    { kind: 'playlists', label: '热门歌单' },
  ],
  kugou: [
    { kind: 'daily', label: '每日推荐' },
    { kind: 'new', label: '人气精选' },
    { kind: 'charts', label: '热门榜单' },
  ],
  youtube: [
    { kind: 'new', label: '精选单曲' },
    { kind: 'playlists', label: '歌单与专辑' },
  ],
}

function defaultFeedFor(source: DiscoverSource, isLoggedIn: boolean): DiscoverFeedKind {
  if (source === 'youtube') return 'new'
  if (isLoggedIn) return 'daily'
  if (source === 'tencent') return 'charts'
  return 'new'
}

interface DiscoverPanelProps {
  active: boolean
  isTrackAdded: (track: Track) => boolean
  onAddTrack: (track: Track) => void
  onInsertAfterCurrent: (track: Track) => void
  onAddBatch: (tracks: Track[], label?: string) => void
  onSelectPlaylist: (playlist: Playlist, source: MusicSource) => void
  onArtistClick: (artist: string, source: MusicSource) => void
  onCloseDialog: () => void
}

export function DiscoverPanel({
  active,
  isTrackAdded,
  onAddTrack,
  onInsertAfterCurrent,
  onAddBatch,
  onSelectPlaylist,
  onArtistClick,
  onCloseDialog,
}: DiscoverPanelProps) {
  const { myStatus } = useAuth()
  const currentTrack = useRoomStore((s) => s.room?.currentTrack ?? null)
  const playedHistory = useRoomStore((s) => s.room?.playedHistory ?? EMPTY_HISTORY)
  const queue = useRoomStore((s) => s.room?.queue ?? EMPTY_QUEUE)
  const { feed, loading, error, fetchFeed, similar, similarLoading, similarError, fetchSimilar } = useDiscover()

  const hasSimilarSeeds = Boolean(currentTrack || playedHistory.length > 0 || queue.length > 0)
  // 统计房间全部已听去重首数（当前在播 + 全部播放历史），用于按钮展示与变更触发
  const allPlayedSeedCount = useMemo(() => {
    const keys = new Set<string>()
    if (currentTrack) keys.add(`${currentTrack.source}:${currentTrack.sourceId}`)
    for (const h of playedHistory) keys.add(`${h.track.source}:${h.track.sourceId}`)
    if (keys.size === 0) {
      for (const q of queue) keys.add(`${q.source}:${q.sourceId}`)
    }
    return keys.size
  }, [currentTrack, playedHistory, queue])

  // 用稳定指纹跟踪房间种子变化（当前曲目 + 历史长度与最新记录），避免切歌后相似推荐不刷新
  const recentSeedFingerprint = useMemo(() => {
    const parts: string[] = [`n=${allPlayedSeedCount}`]
    if (currentTrack) parts.push(`${currentTrack.source}:${currentTrack.sourceId}`)
    const latest = playedHistory[playedHistory.length - 1]
    if (latest) parts.push(`${latest.track.source}:${latest.track.sourceId}`)
    if (parts.length === 1 && queue[0]) parts.push(`${queue[0].source}:${queue[0].sourceId}`)
    return parts.join('|')
  }, [allPlayedSeedCount, currentTrack, playedHistory, queue])

  // 初始优先选中用户自己已登录的平台（网易云 → QQ → 酷狗），否则默认网易云
  const initialSource = useMemo<DiscoverSource>(() => {
    for (const src of ['netease', 'tencent', 'kugou'] as const) {
      if (getMyPlatformStatus(src, myStatus)?.loggedIn) return src
    }
    return 'netease'
    // 仅作为初始默认值计算，不随每次 myStatus 变动强行打断用户当前浏览的平台
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [tab, setTab] = useState<DiscoverTab>(initialSource)
  const [feedKind, setFeedKind] = useState<DiscoverFeedKind>(() =>
    defaultFeedFor(initialSource, Boolean(getMyPlatformStatus(initialSource, myStatus)?.loggedIn)),
  )
  const [similarScope, setSimilarScope] = useState<SimilarScope>('recent')
  const [similarTarget, setSimilarTarget] = useState<SimilarTargetFilter>('all')

  const listRef = useRef<VirtualTrackListRef>(null)
  const pillContainerRef = useRef<HTMLDivElement>(null)
  const [pillStyle, setPillStyle] = useState({ left: 0, width: 0 })

  const effectiveTab: DiscoverTab = tab === 'similar' && !hasSimilarSeeds ? 'netease' : tab
  const effectiveSimilarScope: SimilarScope = similarScope === 'current' && !currentTrack ? 'recent' : similarScope

  const activeSource: DiscoverSource | null = effectiveTab === 'similar' ? null : effectiveTab
  const activeLoggedIn = activeSource ? Boolean(getMyPlatformStatus(activeSource, myStatus)?.loggedIn) : false
  const authKey = activeSource
    ? `${activeLoggedIn ? 'in' : 'out'}:${getMyPlatformStatus(activeSource, myStatus)?.nickname ?? ''}`
    : ''

  const measurePill = useCallback(() => {
    const container = pillContainerRef.current
    if (!container) return
    const activeBtn = container.querySelector<HTMLButtonElement>(`[data-discover-tab="${effectiveTab}"]`)
    if (!activeBtn) return
    setPillStyle({ left: activeBtn.offsetLeft, width: activeBtn.offsetWidth })
  }, [effectiveTab])

  useLayoutEffect(() => {
    measurePill()
  }, [measurePill, hasSimilarSeeds])

  useEffect(() => {
    if (!active) return
    const frameId = requestAnimationFrame(measurePill)
    window.addEventListener('resize', measurePill)
    return () => {
      cancelAnimationFrame(frameId)
      window.removeEventListener('resize', measurePill)
    }
  }, [active, measurePill])

  // 触发数据拉取
  useEffect(() => {
    if (!active) return
    if (effectiveTab === 'similar') {
      if (!hasSimilarSeeds) return
      void fetchSimilar({
        scope: effectiveSimilarScope,
        target: similarTarget,
        fallbackTrack: currentTrack ?? playedHistory[playedHistory.length - 1]?.track ?? queue[0] ?? null,
      })
      return
    }
    void fetchFeed(effectiveTab, feedKind, { authKey })
    // recentSeedFingerprint 已覆盖 currentTrack / playedHistory / queue 种子变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active,
    effectiveTab,
    feedKind,
    authKey,
    hasSimilarSeeds,
    effectiveSimilarScope,
    similarTarget,
    recentSeedFingerprint,
    fetchFeed,
    fetchSimilar,
  ])

  const handleSelectTab = useCallback(
    (nextTab: DiscoverTab) => {
      setTab(nextTab)
      listRef.current?.scrollToTop()
      if (nextTab === 'similar') return
      const supported = PLATFORM_FEEDS[nextTab]
      if (!supported.some((f) => f.kind === feedKind)) {
        const loggedIn = Boolean(getMyPlatformStatus(nextTab, myStatus)?.loggedIn)
        setFeedKind(defaultFeedFor(nextTab, loggedIn))
      }
    },
    [feedKind, myStatus],
  )

  const handleRefresh = useCallback(() => {
    if (effectiveTab === 'similar') {
      if (!hasSimilarSeeds) return
      void fetchSimilar({
        scope: effectiveSimilarScope,
        target: similarTarget,
        refresh: true,
        fallbackTrack: currentTrack ?? playedHistory[playedHistory.length - 1]?.track ?? queue[0] ?? null,
      })
      listRef.current?.scrollToTop()
      return
    }
    void fetchFeed(effectiveTab, feedKind, { refresh: true, authKey })
    listRef.current?.scrollToTop()
  }, [
    effectiveTab,
    hasSimilarSeeds,
    fetchSimilar,
    effectiveSimilarScope,
    similarTarget,
    currentTrack,
    playedHistory,
    queue,
    fetchFeed,
    feedKind,
    authKey,
  ])

  const handleOpenLogin = useCallback(
    (source: DiscoverSource) => {
      onCloseDialog()
      useAuthNoticeStore.getState().requestOpenAccountSettings(source)
    },
    [onCloseDialog],
  )

  const displayTracks = useMemo(() => {
    if (effectiveTab === 'similar') return similar?.tracks ?? []
    return feed?.tracks ?? []
  }, [effectiveTab, feed?.tracks, similar?.tracks])

  const availableRandomTracks = useMemo(
    () => displayTracks.filter((t) => !isTrackAdded(t)),
    [displayTracks, isTrackAdded],
  )

  const isSimilarMode = effectiveTab === 'similar'
  const isPlaylistFeed = !isSimilarMode && (feedKind === 'charts' || feedKind === 'playlists')
  const isLoading = isSimilarMode ? similarLoading : loading
  const currentError = isSimilarMode ? similarError : error
  const feedLabel = isSimilarMode
    ? '相似推荐'
    : PLATFORM_FEEDS[effectiveTab].find((f) => f.kind === feedKind)?.label ?? '发现推荐'

  const similarSubtitle = useMemo(() => {
    if (!isSimilarMode) return ''
    if (effectiveSimilarScope === 'recent') {
      return `基于房间全部听过的歌曲${similarTarget === 'all' ? ' · 跨平台聚合' : ''}`
    }
    const seeds = similar?.seedTitles ?? []
    const primary = seeds[0] || currentTrack?.title || playedHistory[playedHistory.length - 1]?.track.title || ''
    if (!primary) return '基于当前播放歌曲推荐'
    return `基于「${primary}」${similarTarget === 'all' ? ' · 跨平台聚合' : ''}`
  }, [isSimilarMode, similar?.seedTitles, effectiveSimilarScope, similarTarget, currentTrack?.title, playedHistory])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden">
      {/* Top bar: Platform selector + 「听点类似的」 */}
      <div className="shrink-0 overflow-x-auto scrollbar-hide">
        <div
          ref={pillContainerRef}
          role="radiogroup"
          aria-label="选择发现推荐来源"
          className="bg-muted/50 relative inline-flex items-center rounded-lg p-0.5"
        >
          <motion.div
            aria-hidden="true"
            className={cn(
              'absolute inset-y-0.5 rounded-md transition-opacity',
              pillStyle.width > 0 ? 'opacity-100' : 'opacity-0',
              effectiveTab === 'similar' ? 'bg-primary/15' : PLATFORM_ACTIVE[effectiveTab],
            )}
            animate={{ left: pillStyle.left, width: pillStyle.width }}
            transition={{ type: 'spring', bounce: 0.15, duration: 0.3 }}
          />
          {DISCOVER_SOURCES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={effectiveTab === s.id}
              data-discover-tab={s.id}
              className={cn(
                'relative z-10 shrink-0 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors',
                effectiveTab === s.id ? PLATFORM_TEXT[s.id] : 'text-muted-foreground hover:text-foreground',
              )}
              onClick={() => handleSelectTab(s.id)}
            >
              {s.label}
            </button>
          ))}
          {hasSimilarSeeds && (
            <button
              type="button"
              role="radio"
              aria-checked={effectiveTab === 'similar'}
              data-discover-tab="similar"
              className={cn(
                'relative z-10 inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors',
                effectiveTab === 'similar' ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
              )}
              onClick={() => handleSelectTab('similar')}
              title="基于房间最近听过的歌曲跨平台推荐相似曲目"
            >
              <Sparkles className="h-3 w-3" />
              <span>听点类似的</span>
            </button>
          )}
        </div>
      </div>

      {/* Sub-channel tabs (platform mode) OR Scope + Target platform filters (similar mode) */}
      {isSimilarMode ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2">
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant={effectiveSimilarScope === 'recent' ? 'secondary' : 'ghost'}
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setSimilarScope('recent')
                listRef.current?.scrollToTop()
              }}
            >
              全部听过
            </Button>
            {currentTrack && (
              <Button
                type="button"
                variant={effectiveSimilarScope === 'current' ? 'secondary' : 'ghost'}
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => {
                  setSimilarScope('current')
                  listRef.current?.scrollToTop()
                }}
              >
                仅当前这首
              </Button>
            )}
          </div>

          <div className="flex items-center gap-1">
            {SIMILAR_TARGET_OPTIONS.map((opt) => (
              <Button
                key={opt.id}
                type="button"
                variant={similarTarget === opt.id ? 'secondary' : 'ghost'}
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => {
                  setSimilarTarget(opt.id)
                  listRef.current?.scrollToTop()
                }}
              >
                {opt.label}
              </Button>
            ))}
          </div>
        </div>
      ) : (
        <Tabs
          value={feedKind}
          onValueChange={(v) => {
            setFeedKind(v as DiscoverFeedKind)
            listRef.current?.scrollToTop()
          }}
        >
          <TabsList
            variant="line"
            className="group-data-[orientation=horizontal]/tabs:h-8 w-full justify-start gap-4 overflow-x-auto border-b border-border/60 p-0 scrollbar-hide"
          >
            {PLATFORM_FEEDS[effectiveTab].map((item) => (
              <TabsTrigger
                key={item.kind}
                value={item.kind}
                className="h-full flex-none rounded-none px-1 py-1.5 text-xs sm:text-sm group-data-[orientation=horizontal]/tabs:after:bottom-[-1px]"
              >
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}

      {/* Info + Quick Action bar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
          {isSimilarMode
            ? similarSubtitle
            : feed?.subtitle || `${PLATFORM_LABELS[effectiveTab as DiscoverSource]} · ${feedLabel}`}
        </p>

        <div className="flex shrink-0 items-center gap-1.5">
          {!isPlaylistFeed && !feed?.requiresLogin && displayTracks.length > 0 && (
            <RandomAddButton
              candidates={availableRandomTracks}
              disabled={isLoading}
              onPick={(picked) => onAddBatch(picked, feedLabel)}
            />
          )}
          {(isSimilarMode || feed?.refreshable) && !feed?.requiresLogin && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isLoading}
              onClick={handleRefresh}
              className="h-8 gap-1 px-2.5 text-xs"
            >
              <RefreshCw className={cn('h-3.5 w-3.5', isLoading && 'animate-spin')} />
              <span>{feedKind === 'fm' ? '换一批' : '刷新'}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Main Content */}
      {!isSimilarMode && !isLoading && feed?.requiresLogin ? (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
          <div className="flex h-full min-h-48 flex-col items-center justify-center gap-3 px-6 py-8 text-center">
            <div className="bg-muted flex h-11 w-11 items-center justify-center rounded-full">
              <KeyRound className="text-muted-foreground h-5 w-5" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium">{feed.subtitle || '登录后即可查看个性化推荐'}</p>
              <p className="text-muted-foreground text-xs">普通账号即可获取每日推荐与私人漫游，无需开通会员</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <Button size="sm" onClick={() => handleOpenLogin(effectiveTab)}>
                前往登录 {PLATFORM_LABELS[effectiveTab]}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setFeedKind(effectiveTab === 'tencent' ? 'charts' : 'new')}
              >
                先逛免登录推荐
              </Button>
            </div>
          </div>
        </div>
      ) : isPlaylistFeed ? (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border p-2">
          {isLoading && (!feed || feed.playlists.length === 0) ? (
            <div className="flex h-48 items-center justify-center">
              <Loader2 className="text-muted-foreground h-6 w-6 animate-spin" />
            </div>
          ) : currentError && (!feed || feed.playlists.length === 0) ? (
            <div className="text-muted-foreground flex h-48 flex-col items-center justify-center gap-2.5 px-4 text-center">
              <AlertCircle className="h-8 w-8 text-amber-500" />
              <span className="text-sm">{currentError}</span>
              <Button variant="outline" size="sm" onClick={handleRefresh} className="gap-1.5">
                <RefreshCw className="h-3.5 w-3.5" />
                重试
              </Button>
            </div>
          ) : !feed || feed.playlists.length === 0 ? (
            <div className="text-muted-foreground flex h-48 flex-col items-center justify-center gap-2">
              <Music2 className="h-8 w-8" />
              <span className="text-sm">暂无推荐内容</span>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              {feed.playlists.map((pl, index) => (
                <button
                  key={`${pl.source}-${pl.id}-${index}`}
                  type="button"
                  className="hover:bg-accent flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-lg p-2 text-left transition-colors"
                  onClick={() => onSelectPlaylist(pl, pl.source)}
                >
                  {pl.cover ? (
                    <img
                      src={pl.cover}
                      alt={pl.name}
                      className="h-12 w-12 shrink-0 rounded-md object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <div className="bg-muted flex h-12 w-12 shrink-0 items-center justify-center rounded-md">
                      <ListMusic className="text-muted-foreground h-5 w-5" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{pl.name}</p>
                    <p className="text-muted-foreground truncate text-xs">
                      {pl.trackCount > 0 ? `${pl.trackCount} 首` : ''}
                      {pl.trackCount > 0 && (pl.creator || pl.description) ? ' · ' : ''}
                      {pl.creator || pl.description || ''}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <VirtualTrackList
          ref={listRef}
          tracks={displayTracks}
          loading={isLoading}
          hasMore={false}
          loadingMore={false}
          onLoadMore={() => {}}
          isTrackAdded={isTrackAdded}
          onAddTrack={onAddTrack}
          onInsertAfterCurrent={onInsertAfterCurrent}
          showSourceBadge={isSimilarMode && similarTarget === 'all'}
          onArtistClick={(artist, clickedTrack) => {
            const targetSource: MusicSource =
              clickedTrack.source !== 'local'
                ? clickedTrack.source
                : isSimilarMode
                  ? (similar?.source ?? 'netease')
                  : effectiveTab
            onArtistClick(artist, targetSource)
          }}
          emptyIcon={<Music2 className="h-8 w-8" />}
          emptyMessage={isSimilarMode ? '暂未找到相似歌曲，换个平台或换首歌试试' : '暂无推荐歌曲，点刷新试试'}
          error={currentError}
          onRetry={handleRefresh}
        />
      )}
    </div>
  )
}
