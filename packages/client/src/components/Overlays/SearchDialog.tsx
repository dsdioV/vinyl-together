import { Button } from '@/components/ui/button'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { Input } from '@/components/ui/input'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { VirtualTrackList, type VirtualTrackListRef } from '@/components/VirtualTrackList'
import { PLATFORM_ACTIVE, PLATFORM_TEXT } from '@/lib/platform'
import { cn, toQueueTrackInput, trackKey } from '@/lib/utils'
import { emitInChunks } from '@/lib/batchQueueAdd'
import { useRoomStore } from '@/stores/roomStore'
import { useSearch, type SearchType } from '@/hooks/useSearch'
import { usePlaylist, parsePlaylistInput } from '@/hooks/usePlaylist'
import { useAuth } from '@/hooks/useAuth'
import { usePlatformAutoSwitch } from '@/hooks/usePlatformAutoSwitch'
import { useSocketContext } from '@/providers/socketContext'
import { EVENTS, parseExternalPlaylistUrl } from '@music-together/shared'
import type { MusicSource, Track, Playlist } from '@music-together/shared'
import { AlertCircle, Compass, Loader2, Music2, RefreshCw, Search, ListMusic, Hash } from 'lucide-react'
import { motion } from 'motion/react'
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useEffect } from 'react'
import { toast } from 'sonner'
import { PlaylistDetail } from './Settings/PlaylistDetail'
import { LocalAudioPanel } from './LocalAudioPanel'
import { ExternalPlaylistImportPanel } from './ExternalPlaylistImportDialog'
import { DiscoverPanel } from './DiscoverPanel'

const EMPTY_QUEUE: Track[] = []

type PlaylistDetailContext = {
  playlist: Playlist
  source: MusicSource
  type: 'album' | 'playlist'
}

const SOURCES: { id: MusicSource; label: string }[] = [
  { id: 'netease', label: '网易云' },
  { id: 'tencent', label: 'QQ' },
  { id: 'kugou', label: '酷狗' },
  { id: 'bilibili', label: 'Bilibili' },
  { id: 'bandcamp', label: 'Bandcamp' },
  { id: 'youtube', label: 'YouTube' },
]

/** 不支持歌单搜索的平台（无歌单概念） */
const PLAYLIST_UNSUPPORTED: ReadonlySet<MusicSource> = new Set(['bilibili', 'bandcamp'])
/** 不支持专辑搜索的平台 */
const ALBUM_UNSUPPORTED: ReadonlySet<MusicSource> = new Set(['bilibili'])
/** 支持「视频」页签的平台（目前只有 YouTube） */
const VIDEO_SUPPORTED: ReadonlySet<MusicSource> = new Set(['youtube'])

function supportsSearchType(id: MusicSource, type: 'song' | 'album' | 'playlist' | 'video'): boolean {
  if (type === 'album') return !ALBUM_UNSUPPORTED.has(id)
  if (type === 'playlist') return !PLAYLIST_UNSUPPORTED.has(id)
  if (type === 'video') return VIDEO_SUPPORTED.has(id)
  return true
}

interface SearchDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAddToQueue: (track: Track) => void
  onInsertAfterCurrent: (track: Track) => void
  initialSection?: SearchDialogSection
}

export type SearchDialogSection = 'online' | 'discover' | 'external' | 'local'

export function SearchDialog({
  open,
  onOpenChange,
  onAddToQueue,
  onInsertAfterCurrent,
  initialSection,
}: SearchDialogProps) {
  const [section, setSection] = useState<SearchDialogSection>('online')
  const [source, setSource] = useState<MusicSource>('netease')
  const [addedIds, setAddedIds] = useState<Set<string>>(new Set())
  const { platformStatus, myStatus } = useAuth()
  const { preferredSearchPlatform } = usePlatformAutoSwitch(platformStatus, myStatus)

  // Auto-switch search platform based on VIP status rules
  // Adjusting state during render is preferred over useEffect for this pattern
  const [prevPreferred, setPrevPreferred] = useState(preferredSearchPlatform)
  if (preferredSearchPlatform !== prevPreferred) {
    setPrevPreferred(preferredSearchPlatform)
    if (preferredSearchPlatform && preferredSearchPlatform !== source) {
      setSource(preferredSearchPlatform)
      setAddedIds(new Set())
    }
  }

  const [searchType, setSearchType] = useState<SearchType>('song') // SearchType from useSearch
  const [keyword, setKeyword] = useState('')
  const [showIdInput, setShowIdInput] = useState(false)
  const [idInput, setIdInput] = useState('')
  const [idLoading, setIdLoading] = useState(false)
  const [discoverMounted, setDiscoverMounted] = useState(false)
  const [externalMounted, setExternalMounted] = useState(false)
  const [externalInitialUrl, setExternalInitialUrl] = useState('')
  // 其它平台歌单「去搜索」发起的单曲搜索：等 source / searchType 状态落地后只执行一次
  const pendingTrackSearchRef = useRef<{ keyword: string; source: MusicSource } | null>(null)
  const [pendingSearchTrigger, setPendingSearchTrigger] = useState(0)
  const listRef = useRef<VirtualTrackListRef>(null)
  const sourceContainerRef = useRef<HTMLDivElement>(null)
  const [pillStyle, setPillStyle] = useState({ left: 0, width: 0 })
  const queue = useRoomStore((s) => s.room?.queue ?? EMPTY_QUEUE)
  const queueKeys = useMemo(() => new Set(queue.map(trackKey)), [queue])
  const { socket } = useSocketContext()

  // Album Detail view state
  const [selectedAlbum, setSelectedAlbum] = useState<PlaylistDetailContext | null>(null)
  const {
    playlistTracks,
    playlistError,
    playlistTotal,
    tracksLoading,
    loadingMore: albumLoadingMore,
    hasMoreTracks,
    playlistSearchTracks,
    playlistSearchTotal,
    playlistSearchPage,
    playlistSearchHasMore,
    playlistSearchLoading,
    playlistSearchError,
    fetchPlaylistTracks,
    loadMoreTracks,
    searchPlaylistTracks,
    clearPlaylistSearch,
    fetchTrackById,
  } = usePlaylist()

  const { results, loading, loadingMore, hasMore, hasSearched, error, search, retry, loadMore, resetState } = useSearch(
    source,
    searchType,
  )

  // Auto re-search when source or type changes
  const prevSourceRef = useRef(source)
  const prevTypeRef = useRef(searchType)
  useEffect(() => {
    const pending = pendingTrackSearchRef.current
    if (pending) {
      // Wait until the requested source/type have been applied to state
      if (source !== pending.source || searchType !== 'song') return
      pendingTrackSearchRef.current = null
      prevSourceRef.current = source
      prevTypeRef.current = searchType
      search(pending.keyword)
      listRef.current?.scrollToTop()
      return
    }
    const sourceChanged = prevSourceRef.current !== source
    const typeChanged = prevTypeRef.current !== searchType
    prevSourceRef.current = source
    prevTypeRef.current = searchType
    if ((sourceChanged || typeChanged) && keyword.trim()) {
      search(keyword.trim())
      if (searchType === 'song') listRef.current?.scrollToTop()
    }
  }, [source, searchType, keyword, search, pendingSearchTrigger])

  // Measure active source button position for sliding pill
  const measurePill = useCallback(() => {
    const container = sourceContainerRef.current
    if (!container) return
    const activeBtn = container.querySelector<HTMLButtonElement>(`[data-source="${source}"]`)
    if (!activeBtn) return
    setPillStyle({ left: activeBtn.offsetLeft, width: activeBtn.offsetWidth })
  }, [source])

  useLayoutEffect(() => {
    measurePill()
  }, [measurePill])

  // Re-measure when dialog opens or returns to online search view, and on resize
  useEffect(() => {
    if (!open || section !== 'online' || selectedAlbum) return
    const frameId = requestAnimationFrame(measurePill)
    window.addEventListener('resize', measurePill)
    return () => {
      cancelAnimationFrame(frameId)
      window.removeEventListener('resize', measurePill)
    }
  }, [open, section, selectedAlbum, measurePill])

  // Keep active platform visible when the platform strip overflows horizontally
  useEffect(() => {
    if (!open || section !== 'online' || selectedAlbum) return
    const activeBtn = sourceContainerRef.current?.querySelector<HTMLButtonElement>(`[data-source="${source}"]`)
    if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
      activeBtn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    }
  }, [open, section, selectedAlbum, source])

  const openExternalTab = useCallback((url?: string) => {
    setSelectedAlbum(null)
    setExternalMounted(true)
    setSection('external')
    if (url !== undefined) setExternalInitialUrl(url)
  }, [])

  useEffect(() => {
    if (!open || !initialSection) return
    const frameId = requestAnimationFrame(() => {
      setSection(initialSection)
      if (initialSection === 'discover') setDiscoverMounted(true)
      if (initialSection === 'external') setExternalMounted(true)
      if (initialSection !== 'online' && initialSection !== 'discover') setSelectedAlbum(null)
    })
    return () => cancelAnimationFrame(frameId)
  }, [initialSection, open])

  // Reset album detail and external playlist state when dialog closes
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (!open) {
      setSelectedAlbum(null)
      setDiscoverMounted(false)
      setExternalMounted(false)
      setExternalInitialUrl('')
    }
  }

  const handleSearch = (overrideKeyword?: string) => {
    const searchKeyword = (overrideKeyword ?? keyword).trim()
    if (!searchKeyword) return
    if (parseExternalPlaylistUrl(searchKeyword)) {
      openExternalTab(searchKeyword)
      return
    }
    if (overrideKeyword !== undefined) setKeyword(overrideKeyword)
    setAddedIds(new Set())
    search(searchKeyword)
    if (searchType === 'song') {
      listRef.current?.scrollToTop()
    }
  }

  const handleAdd = useCallback(
    (track: Track) => {
      const key = trackKey(track)
      if (queueKeys.has(key) || addedIds.has(key)) {
        toast.info(`「${track.title}」已在队列中`)
        return
      }
      onAddToQueue(track)
      setAddedIds((prev) => new Set(prev).add(key))
      // Removed duplicate toast.success since onAddToQueue (from useQueue) usually already handles it
      // or the UI handles feedback.
    },
    [onAddToQueue, queueKeys, addedIds],
  )

  const handleInsertAfterCurrent = useCallback(
    (track: Track) => {
      const key = trackKey(track)
      if (queueKeys.has(key) || addedIds.has(key)) {
        toast.info(`「${track.title}」已在队列中`)
        return
      }
      onInsertAfterCurrent(track)
      setAddedIds((prev) => new Set(prev).add(key))
      // Removed duplicate toast.success
    },
    [onInsertAfterCurrent, queueKeys, addedIds],
  )

  const handleAddBatch = useCallback(
    (tracks: Track[], playlistName?: string) => {
      if (tracks.length === 0) return
      void emitInChunks(tracks, (chunk, index) => {
        socket.emit(EVENTS.QUEUE_ADD_BATCH, {
          tracks: chunk.map(toQueueTrackInput),
          ...(index === 0 && playlistName ? { playlistName } : {}),
        })
      })
      setAddedIds((prev) => {
        const next = new Set(prev)
        for (const t of tracks) next.add(trackKey(t))
        return next
      })
      toast.success(`开始添加 ${tracks.length} 首歌曲`)
    },
    [socket],
  )

  const isTrackAdded = useCallback(
    (track: Track) => {
      const key = trackKey(track)
      return addedIds.has(key) || queueKeys.has(key)
    },
    [addedIds, queueKeys],
  )

  const handleSelectAlbum = (album: Playlist) => {
    const type = searchType as 'album' | 'playlist'
    setSelectedAlbum({ playlist: album, source, type })
    fetchPlaylistTracks(source, album.id, album.trackCount, type)
  }

  const handleSelectDiscoverPlaylist = useCallback(
    (playlist: Playlist, plSource: MusicSource) => {
      setSelectedAlbum({ playlist, source: plSource, type: 'playlist' })
      fetchPlaylistTracks(plSource, playlist.id, playlist.trackCount || undefined, 'playlist')
    },
    [fetchPlaylistTracks],
  )

  const handleIdLookup = async () => {
    const trimmed = idInput.trim()
    if (!trimmed) return

    // Spotify / Apple Music links are routed to the 其它平台歌单 tab
    if (parseExternalPlaylistUrl(trimmed)) {
      openExternalTab(trimmed)
      return
    }

    // Song mode: fetch a single track by ID and add directly to queue
    if (searchType === 'song') {
      const parsedId = parsePlaylistInput(trimmed, source)
      if (!parsedId) {
        toast.error('无法识别该 ID 或链接，请检查后重试')
        return
      }

      setIdLoading(true)
      const result = await fetchTrackById(source, parsedId)
      setIdLoading(false)

      if (!result.ok) {
        toast.error(result.message)
        return
      }
      const track = result.track

      const key = trackKey(track)
      if (queueKeys.has(key) || addedIds.has(key)) {
        toast.info(`「${track.title}」已在队列中`)
        return
      }
      onAddToQueue(track)
      setAddedIds((prev) => new Set(prev).add(key))
      setIdInput('')
      setShowIdInput(false)
      return
    }

    // Album/Playlist mode: open detail view
    const parsedId = parsePlaylistInput(trimmed, source)
    if (!parsedId) {
      toast.error('无法识别该 ID 或链接，请检查后重试')
      return
    }

    setIdLoading(true)
    const fakePlaylist: Playlist = {
      id: parsedId,
      name: `歌单 · ${parsedId}`,
      cover: '',
      trackCount: 0,
      source,
    }
    const type = searchType as 'album' | 'playlist'
    setSelectedAlbum({ playlist: fakePlaylist, source, type })
    fetchPlaylistTracks(source, parsedId, undefined, type).finally(() => {
      setIdLoading(false)
    })
  }

  const handleExternalSearchTrack = useCallback((query: string, preferredSource: MusicSource) => {
    setSection('online')
    setSelectedAlbum(null)
    setKeyword(query)
    setSearchType('song')
    setSource(preferredSource)
    setAddedIds(new Set())
    pendingTrackSearchRef.current = { keyword: query, source: preferredSource }
    setPendingSearchTrigger((n) => n + 1)
  }, [])

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent
        className={cn(
          'flex flex-col overflow-hidden sm:h-auto',
          section === 'external' && !selectedAlbum
            ? 'h-[85vh] sm:max-h-[85vh] sm:max-w-3xl'
            : 'h-[70vh] sm:max-h-[80vh] sm:max-w-2xl',
        )}
      >
        <ResponsiveDialogHeader>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:pr-8">
            <ResponsiveDialogTitle className="shrink-0">
              {selectedAlbum ? selectedAlbum.playlist.name : '点歌'}
            </ResponsiveDialogTitle>
            {!selectedAlbum && (
              <Tabs
                value={section}
                onValueChange={(value) => {
                  const next = value as SearchDialogSection
                  setSection(next)
                  if (next === 'discover') setDiscoverMounted(true)
                  if (next === 'external') setExternalMounted(true)
                  if (next !== 'online' && next !== 'discover') setSelectedAlbum(null)
                }}
              >
                <TabsList className="group-data-[orientation=horizontal]/tabs:h-8 bg-muted/60">
                  <TabsTrigger value="online" className="flex-none px-2.5 text-xs">
                    在线音乐
                  </TabsTrigger>
                  <TabsTrigger value="discover" className="flex-none px-2.5 text-xs">
                    发现
                  </TabsTrigger>
                  <TabsTrigger value="external" className="flex-none px-2.5 text-xs">
                    其它平台歌单
                  </TabsTrigger>
                  <TabsTrigger value="local" className="flex-none px-2.5 text-xs">
                    本地音频
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            )}
          </div>
        </ResponsiveDialogHeader>

        <ResponsiveDialogBody className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
          {open && (discoverMounted || section === 'discover') && (
            <div
              className={cn(
                'min-h-0 flex-1 flex-col overflow-hidden',
                section === 'discover' && !selectedAlbum ? 'flex' : 'hidden',
              )}
            >
              <DiscoverPanel
                active={open && section === 'discover' && !selectedAlbum}
                isTrackAdded={isTrackAdded}
                onAddTrack={handleAdd}
                onInsertAfterCurrent={handleInsertAfterCurrent}
                onAddBatch={handleAddBatch}
                onSelectPlaylist={handleSelectDiscoverPlaylist}
                onArtistClick={handleExternalSearchTrack}
                onCloseDialog={() => onOpenChange(false)}
              />
            </div>
          )}

          {open && (externalMounted || section === 'external') && !selectedAlbum && (
            <div className={cn('min-h-0 flex-1 flex-col overflow-hidden', section === 'external' ? 'flex' : 'hidden')}>
              <ExternalPlaylistImportPanel
                active={open}
                initialUrl={externalInitialUrl}
                onImported={() => onOpenChange(false)}
                onSearchTrack={handleExternalSearchTrack}
              />
            </div>
          )}

          {section === 'local' && !selectedAlbum ? (
            <LocalAudioPanel />
          ) : selectedAlbum ? (
            <PlaylistDetail
              key={`${selectedAlbum.source}:${selectedAlbum.type}:${selectedAlbum.playlist.id}`}
              playlist={selectedAlbum.playlist}
              playlistSource={selectedAlbum.source}
              playlistId={selectedAlbum.playlist.id}
              playlistType={selectedAlbum.type}
              tracks={playlistTracks}
              loading={tracksLoading}
              loadError={playlistError}
              loadingMore={albumLoadingMore}
              hasMore={hasMoreTracks}
              total={playlistTotal}
              searchTracks={playlistSearchTracks}
              searchTotal={playlistSearchTotal}
              searchResultPage={playlistSearchPage}
              searchHasMore={playlistSearchHasMore}
              searchLoading={playlistSearchLoading}
              searchError={playlistSearchError}
              onBack={() => setSelectedAlbum(null)}
              onAddTrack={handleAdd}
              onInsertAfterCurrent={handleInsertAfterCurrent}
              onAddAll={handleAddBatch}
              onLoadMore={loadMoreTracks}
              onSearch={searchPlaylistTracks}
              onClearSearch={clearPlaylistSearch}
            />
          ) : section === 'online' ? (
            <>
              {/* Online platform selector */}
              <div className="shrink-0 overflow-x-auto scrollbar-hide">
                <div
                  ref={sourceContainerRef}
                  role="radiogroup"
                  aria-label="选择在线音乐平台"
                  className="bg-muted/50 relative inline-flex items-center rounded-lg p-0.5"
                >
                  <motion.div
                    aria-hidden="true"
                    className={cn(
                      'absolute inset-y-0.5 rounded-md transition-opacity',
                      pillStyle.width > 0 ? 'opacity-100' : 'opacity-0',
                      PLATFORM_ACTIVE[source],
                    )}
                    animate={{ left: pillStyle.left, width: pillStyle.width }}
                    transition={{ type: 'spring', bounce: 0.15, duration: 0.3 }}
                  />
                  {SOURCES.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      role="radio"
                      aria-checked={source === s.id}
                      data-source={s.id}
                      className={cn(
                        'relative z-10 shrink-0 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors',
                        source === s.id ? PLATFORM_TEXT[s.id] : 'text-muted-foreground hover:text-foreground',
                      )}
                      onClick={() => {
                        setSource(s.id)
                        resetState()
                        setAddedIds(new Set())
                        if (!supportsSearchType(s.id, searchType)) setSearchType('song')
                      }}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Type tabs */}
              <Tabs
                value={searchType}
                onValueChange={(v) => {
                  setSearchType(v as SearchType)
                  resetState()
                  setAddedIds(new Set())
                }}
              >
                <TabsList
                  variant="line"
                  className="group-data-[orientation=horizontal]/tabs:h-8 w-full justify-start gap-4 border-b border-border/60 p-0"
                >
                  <TabsTrigger
                    value="song"
                    className="h-full flex-none rounded-none px-1 py-1.5 text-xs sm:text-sm group-data-[orientation=horizontal]/tabs:after:bottom-[-1px]"
                  >
                    单曲
                  </TabsTrigger>
                  {!ALBUM_UNSUPPORTED.has(source) && (
                    <TabsTrigger
                      value="album"
                      className="h-full flex-none rounded-none px-1 py-1.5 text-xs sm:text-sm group-data-[orientation=horizontal]/tabs:after:bottom-[-1px]"
                    >
                      专辑
                    </TabsTrigger>
                  )}
                  {!PLAYLIST_UNSUPPORTED.has(source) && (
                    <TabsTrigger
                      value="playlist"
                      className="h-full flex-none rounded-none px-1 py-1.5 text-xs sm:text-sm group-data-[orientation=horizontal]/tabs:after:bottom-[-1px]"
                    >
                      歌单
                    </TabsTrigger>
                  )}
                  {VIDEO_SUPPORTED.has(source) && (
                    <TabsTrigger
                      value="video"
                      className="h-full flex-none rounded-none px-1 py-1.5 text-xs sm:text-sm group-data-[orientation=horizontal]/tabs:after:bottom-[-1px]"
                    >
                      视频
                    </TabsTrigger>
                  )}
                </TabsList>
              </Tabs>

              {/* Search input */}
              <div className="flex gap-2">
                <Input
                  placeholder={
                    searchType === 'song'
                      ? source === 'bilibili'
                        ? '搜索视频标题、UP 主...'
                        : '搜索歌曲、歌手...'
                      : searchType === 'album'
                        ? '搜索专辑...'
                        : searchType === 'video'
                          ? '搜索视频...'
                          : '搜索歌单...'
                  }
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
                  onPaste={(e) => {
                    const text = e.clipboardData.getData('text')
                    if (!parseExternalPlaylistUrl(text)) return
                    e.preventDefault()
                    openExternalTab(text.trim())
                  }}
                  className="flex-1"
                  autoFocus
                  aria-label="搜索关键词"
                />
                <Button onClick={() => handleSearch()} disabled={loading} aria-label="搜索">
                  {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                </Button>
                <Button
                  variant={showIdInput ? 'default' : 'outline'}
                  size="icon"
                  onClick={() => setShowIdInput((v) => !v)}
                  aria-label="按 ID 查找"
                  title="按 ID / 链接精确查找"
                >
                  <Hash className="h-4 w-4" />
                </Button>
              </div>

              {/* ID lookup input */}
              {showIdInput && (
                <div className="flex gap-2">
                  <Input
                    placeholder={searchType === 'song' ? '输入歌曲 ID 或链接' : '输入歌单 ID 或链接'}
                    value={idInput}
                    onChange={(e) => setIdInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && handleIdLookup()}
                    onPaste={(e) => {
                      const text = e.clipboardData.getData('text')
                      if (!parseExternalPlaylistUrl(text)) return
                      e.preventDefault()
                      openExternalTab(text.trim())
                    }}
                    className="flex-1 text-sm"
                    aria-label={searchType === 'song' ? '歌曲 ID 或链接' : '歌单 ID 或链接'}
                  />
                  <Button onClick={handleIdLookup} disabled={idLoading} size="sm" aria-label="按 ID 查找">
                    {idLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : '查找'}
                  </Button>
                </div>
              )}

                {/* Results area — virtual scrolling with auto-load */}
                {hasSearched ? (
                  searchType === 'song' ? (
                    <VirtualTrackList
                      ref={listRef}
                      tracks={results as Track[]}
                      loading={loading}
                      hasMore={hasMore}
                      loadingMore={loadingMore}
                      onLoadMore={loadMore}
                      isTrackAdded={isTrackAdded}
                      onAddTrack={handleAdd}
                      onInsertAfterCurrent={handleInsertAfterCurrent}
                      onArtistClick={(artist) => {
                        setSearchType('song')
                        handleSearch(artist)
                      }}
                      emptyIcon={<Music2 className="h-8 w-8" />}
                      emptyMessage="暂无结果，换个关键词试试"
                      error={error}
                      onRetry={retry}
                    />
                  ) : (
                    <div className="min-h-0 flex-1 overflow-y-auto rounded-md border p-2">
                      {loading && results.length === 0 ? (
                        <div className="flex h-full items-center justify-center">
                          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                        </div>
                      ) : error && results.length === 0 ? (
                        <div className="flex h-48 flex-col items-center justify-center gap-2.5 px-4 text-center text-muted-foreground">
                          <AlertCircle className="h-8 w-8 text-amber-500" />
                          <span className="text-sm">{error}</span>
                          <Button variant="outline" size="sm" onClick={retry} className="gap-1.5">
                            <RefreshCw className="h-3.5 w-3.5" />
                            重新搜索
                          </Button>
                        </div>
                      ) : results.length === 0 ? (
                        <div className="flex h-48 flex-col items-center justify-center gap-2 text-muted-foreground">
                          <Music2 className="h-8 w-8" />
                          <span className="text-sm">暂无结果，换个关键词试试</span>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2">
                          {(results as Playlist[]).map((album, index) => (
                            <button
                              key={`${album.id}-${index}`}
                              className="hover:bg-accent flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-lg p-2 text-left transition-colors"
                              onClick={() => handleSelectAlbum(album)}
                            >
                              {album.cover ? (
                                <img
                                  src={album.cover}
                                  alt={album.name}
                                  className="h-12 w-12 shrink-0 rounded-md object-cover"
                                  loading="lazy"
                                />
                              ) : (
                                <div className="bg-muted flex h-12 w-12 shrink-0 items-center justify-center rounded-md">
                                  <ListMusic className="text-muted-foreground h-5 w-5" />
                                </div>
                              )}
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-sm font-medium">{album.name}</p>
                                <p className="text-muted-foreground truncate text-xs">
                                  {/* 曲目数为 0 视为「未知」（YouTube 搜索接口不返回曲目数），不显示 0 首 */}
                                  {album.trackCount > 0 ? `${album.trackCount} 首` : ''}
                                  {album.trackCount > 0 && album.creator ? ' · ' : ''}
                                  {album.creator ?? ''}
                                </p>
                              </div>
                            </button>
                          ))}
                          {hasMore && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="w-full mt-2"
                              onClick={loadMore}
                              disabled={loadingMore}
                            >
                              {loadingMore ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                              {loadingMore ? '加载中...' : '加载更多'}
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                ) : (
                  <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
                    <div className="flex h-48 flex-col items-center justify-center gap-3 text-muted-foreground">
                      <Music2 className="h-8 w-8" />
                      <span className="text-sm">输入关键词开始搜索</span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="gap-1.5 text-xs"
                        onClick={() => {
                          setDiscoverMounted(true)
                          setSection('discover')
                        }}
                      >
                        <Compass className="h-3.5 w-3.5" />
                        不知道听什么？去「发现」逛逛
                      </Button>
                    </div>
                  </div>
                )}
              </>
            ) : null}
          </ResponsiveDialogBody>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
  )
}
