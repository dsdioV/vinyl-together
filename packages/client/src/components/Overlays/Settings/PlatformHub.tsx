import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useAuth } from '@/hooks/useAuth'
import { usePlaylist } from '@/hooks/usePlaylist'
import { usePlatformAutoSwitch } from '@/hooks/usePlatformAutoSwitch'
import { PLATFORM_SHORT_LABELS, PLATFORM_COLORS, getPlatformStatus, getMyPlatformStatus } from '@/lib/platform'
import { storage } from '@/lib/storage'
import { AbilityContext } from '@/providers/abilityContext'
import { useRoomStore } from '@/stores/roomStore'
import { LIMITS, type MusicSource, type Playlist } from '@music-together/shared'
import { useState, useCallback, useContext, useMemo } from 'react'
import { LoginSection } from './LoginSection'
import { ManualCookieDialog } from './ManualCookieDialog'
import { QrLoginDialog } from './QrLoginDialog'
import { PlaylistDetail } from './PlaylistDetail'
import { PlaylistSection } from './PlaylistSection'

type ViewState = { type: 'list' } | { type: 'detail'; playlist: Playlist; source: MusicSource }

interface PlatformHubProps {
  initialPlatform?: MusicSource
}

export function PlatformHub({ initialPlatform }: PlatformHubProps = {}) {
  const auth = useAuth()
  const playlist = usePlaylist()
  const ability = useContext(AbilityContext)
  const defaultQueueSize = useRoomStore((s) => s.room?.defaultQueue.length ?? 0)
  const { preferredSettingsPlatform } = usePlatformAutoSwitch(auth.platformStatus, auth.myStatus)

  const [activePlatform, setActivePlatform] = useState<MusicSource>(initialPlatform ?? 'netease')

  // External target (e.g. clicking "去重新登录" on an expiry toast) takes priority over auto-switch
  const [prevInitial, setPrevInitial] = useState(initialPlatform)
  if (initialPlatform !== prevInitial) {
    setPrevInitial(initialPlatform)
    if (initialPlatform && initialPlatform !== activePlatform) {
      setActivePlatform(initialPlatform)
    }
  }

  // Auto-switch settings platform based on VIP or login status (only when no explicit target was requested)
  // Adjusting state during render is preferred over useEffect for this pattern
  const [prevPreferred, setPrevPreferred] = useState(preferredSettingsPlatform)
  if (preferredSettingsPlatform !== prevPreferred) {
    setPrevPreferred(preferredSettingsPlatform)
    if (!initialPlatform && preferredSettingsPlatform && preferredSettingsPlatform !== activePlatform) {
      setActivePlatform(preferredSettingsPlatform)
    }
  }

  const [qrDialogOpen, setQrDialogOpen] = useState(false)
  const [cookieDialogOpen, setCookieDialogOpen] = useState(false)
  const [cookieDialogPlatform, setCookieDialogPlatform] = useState<MusicSource>('netease')
  const [viewState, setViewState] = useState<ViewState>({ type: 'list' })

  const platforms: MusicSource[] = ['netease', 'tencent', 'kugou']

  // Show "verifying…" only while waiting for the first AUTH_MY_STATUS response.
  // Once the server responds, use the actual status — no more guessing from localStorage.
  const verifyingPlatforms = useMemo(() => {
    if (auth.statusLoaded) return {} // Server has responded — use actual myStatus
    const result: Partial<Record<MusicSource, boolean>> = {}
    for (const p of platforms) {
      result[p] = storage.hasAuthCookie(p)
    }
    return result
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth.statusLoaded, auth.myStatus])

  // 回调必须保持引用稳定：它们会进入子组件的 effect 依赖数组，
  // 内联箭头函数会让子组件每次渲染都重建定时器/重复请求。
  const handleQrLogin = useCallback(() => {
    auth.requestQrCode(activePlatform)
    setQrDialogOpen(true)
  }, [auth, activePlatform])

  const handleQrRefresh = useCallback(() => {
    auth.requestQrCode(auth.qrPlatform)
  }, [auth])

  const handleQrDialogOpenChange = useCallback(
    (open: boolean) => {
      setQrDialogOpen(open)
      if (!open) auth.resetQr()
    },
    [auth],
  )

  const handleCheckQrStatus = useCallback(
    (key: string) => {
      auth.checkQrStatus(key)
    },
    [auth],
  )

  const handleCookieLogin = useCallback((platform: MusicSource) => {
    setCookieDialogPlatform(platform)
    setCookieDialogOpen(true)
  }, [])

  const handleCookieSubmit = useCallback(
    (cookie: string) => {
      auth.setCookie(cookieDialogPlatform, cookie)
      setCookieDialogOpen(false)
    },
    [auth, cookieDialogPlatform],
  )

  const handleSelectPlaylist = useCallback(
    (pl: Playlist) => {
      setViewState({ type: 'detail', playlist: pl, source: activePlatform })
      playlist.fetchPlaylistTracks(activePlatform, pl.id, pl.trackCount)
    },
    [activePlatform, playlist],
  )

  const handleBack = useCallback(() => {
    setViewState({ type: 'list' })
  }, [])

  // Detail view — flex-1 min-h-0 so PlaylistDetail gets proper height for virtual scroll
  if (viewState.type === 'detail') {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <PlaylistDetail
            key={`${viewState.source}:playlist:${viewState.playlist.id}`}
            playlist={viewState.playlist}
            playlistSource={viewState.source}
            playlistId={viewState.playlist.id}
            playlistType="playlist"
            tracks={playlist.playlistTracks}
            loading={playlist.tracksLoading}
            loadError={playlist.playlistError}
            loadingMore={playlist.loadingMore}
            hasMore={playlist.hasMoreTracks}
            total={playlist.playlistTotal}
            searchTracks={playlist.playlistSearchTracks}
            searchTotal={playlist.playlistSearchTotal}
            searchResultPage={playlist.playlistSearchPage}
            searchHasMore={playlist.playlistSearchHasMore}
            searchLoading={playlist.playlistSearchLoading}
            searchError={playlist.playlistSearchError}
            onBack={handleBack}
            onAddTrack={playlist.addTrackToQueue}
            onInsertAfterCurrent={playlist.insertTrackAfterCurrent}
            onAddAll={playlist.addBatchToQueue}
            onAddToDefault={ability.can('add', 'DefaultQueue') ? playlist.addBatchToDefaultQueue : undefined}
            maxDefaultAddCount={Math.max(0, LIMITS.DEFAULT_QUEUE_MAX_SIZE - defaultQueueSize)}
            onLoadMore={playlist.loadMoreTracks}
            onSearch={playlist.searchPlaylistTracks}
            onClearSearch={playlist.clearPlaylistSearch}
          />
        </div>
      </div>
    )
  }

  // List view — wrapped in ScrollArea since login + playlists may overflow
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="shrink-0">
        <h3 className="pr-8 text-base font-semibold">平台账号 & 歌单</h3>
        <p className="text-muted-foreground mb-3 text-xs">登录后可浏览和管理您的所有平台个人歌单。</p>
      </div>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
        <Tabs
          value={activePlatform}
          onValueChange={(v) => setActivePlatform(v as MusicSource)}
          className="overflow-hidden"
        >
          <TabsList className="grid w-full grid-cols-3">
            {platforms.map((p) => {
              const myPlatform = getMyPlatformStatus(p, auth.myStatus)
              const isExpired = !myPlatform?.loggedIn && Boolean(myPlatform?.expired)
              return (
                <TabsTrigger key={p} value={p} className={PLATFORM_COLORS[p]}>
                  <span className="inline-flex items-center gap-1.5">
                    {PLATFORM_SHORT_LABELS[p]}
                    {isExpired && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-label="登录已过期" />}
                  </span>
                </TabsTrigger>
              )
            })}
          </TabsList>

          {platforms.map((p) => (
            <TabsContent key={p} value={p} className="mt-4 space-y-4">
              {/* Login section */}
              <LoginSection
                platform={p}
                status={getPlatformStatus(p, auth.platformStatus)}
                myStatus={getMyPlatformStatus(p, auth.myStatus)}
                isVerifying={verifyingPlatforms[p]}
                onQrLogin={handleQrLogin}
                onCookieLogin={() => handleCookieLogin(p)}
                onLogout={() => auth.logout(p)}
              />

              <Separator />

              {/* Playlist section */}
              <PlaylistSection
                platform={p}
                myStatus={getMyPlatformStatus(p, auth.myStatus)}
                playlists={playlist.myPlaylists[p]}
                loading={playlist.playlistsLoading[p]}
                onFetchMyPlaylists={() => playlist.fetchMyPlaylists(p)}
                onSelectPlaylist={handleSelectPlaylist}
              />
            </TabsContent>
          ))}
        </Tabs>
      </div>

      {/* QR Dialog */}
      <QrLoginDialog
        open={qrDialogOpen}
        onOpenChange={handleQrDialogOpenChange}
        platform={auth.qrPlatform}
        qrData={auth.qrData}
        qrStatus={auth.qrStatus}
        isLoading={auth.isQrLoading}
        onRefresh={handleQrRefresh}
        onCheckStatus={handleCheckQrStatus}
      />

      {/* Manual Cookie Dialog */}
      <ManualCookieDialog
        open={cookieDialogOpen}
        onOpenChange={setCookieDialogOpen}
        platform={cookieDialogPlatform}
        onSubmit={handleCookieSubmit}
      />
    </div>
  )
}
