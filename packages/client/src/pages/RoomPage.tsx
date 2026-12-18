import { useState, useEffect, useCallback, useRef, useMemo, type CSSProperties } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { EVENTS, ERROR_CODE, type MusicSource } from '@music-together/shared'
import { motion } from 'motion/react'
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import { InteractionGate } from '@/components/InteractionGate'
import { BackgroundLayer } from '@/components/Appearance/BackgroundLayer'
import { AudioPlayer } from '@/components/Player/AudioPlayer'
import { ChatPanel } from '@/components/Chat/ChatPanel'
import { RoomHeader } from '@/components/Room/RoomHeader'
import { SearchDialog, type SearchDialogSection } from '@/components/Overlays/SearchDialog'
import { QueueDrawer } from '@/components/Overlays/QueueDrawer'
import { HistoryDrawer } from '@/components/Overlays/HistoryDrawer'
import { SettingsDialog, type SettingsTab } from '@/components/Overlays/SettingsDialog'
import { LocalAudioDropOverlay } from '@/components/Overlays/LocalAudioDropOverlay'
import { PasswordDialog } from '@/components/Lobby/PasswordDialog'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { cn } from '@/lib/utils'
import { isAudioUnlocked, unlockAudio } from '@/lib/audioUnlock'
import { SERVER_URL } from '@/lib/config'
import { useRoom } from '@/hooks/useRoom'
import { usePlayer } from '@/hooks/usePlayer'
import { useQueue } from '@/hooks/useQueue'
import { useIsMobile } from '@/hooks/useIsMobile'
import { useRoomStore } from '@/stores/roomStore'
import { useChatStore } from '@/stores/chatStore'
import { useAuthNoticeStore } from '@/stores/authNoticeStore'
import { useSocketContext } from '@/providers/socketContext'
import { AbilityProvider } from '@/providers/AbilityProvider'
import { useClockSync } from '@/hooks/useClockSync'
import { useMusicRelay } from '@/hooks/useMusicRelay'
import { useLocalAudioFileQueue } from '@/hooks/useLocalAudioFileQueue'
import { useSnapshotRestore } from '@/hooks/useSnapshotRestore'
import { useAlbumCoverUrl } from '@/hooks/useAlbumCoverUrl'
import { consumePendingSnapshotRestore } from '@/lib/pendingSnapshotRestore'
import { readLocalSnapshot } from '@/lib/defaultQueueArchive'
import { storage } from '@/lib/storage'
import { getActiveBackgroundImage, resolveStageAppearance } from '@/lib/appearance'
import { useSettingsStore } from '@/stores/settingsStore'

/** Invisible component that runs NTP clock-sync only while in a room. */
function ClockSyncRunner() {
  useClockSync()
  return null
}

/** Invisible component that answers QQ music relay requests while in a room. */
function MusicRelayRunner() {
  useMusicRelay()
  return null
}

interface RoomCheckInfo {
  name: string
  hasPassword: boolean
  userCount: number
}

export default function RoomPage() {
  const { roomId } = useParams<{ roomId: string }>()
  const navigate = useNavigate()
  const { socket, isConnected } = useSocketContext()
  const { leaveRoom, updateSettings, setUserRole } = useRoom()
  const { seek } = usePlayer()
  const { addTrack, insertAfterCurrent, removeTrack, reorderTracks, clearQueue } = useQueue()

  const room = useRoomStore((s) => s.room)
  const currentUser = useRoomStore((s) => s.currentUser)
  const chatOpen = useChatStore((s) => s.isChatOpen)
  const setChatOpen = useChatStore((s) => s.setIsChatOpen)
  const chatUnreadCount = useChatStore((s) => s.unreadCount)
  const toggleChat = useCallback(() => {
    setChatOpen(!useChatStore.getState().isChatOpen)
  }, [setChatOpen])
  const isMobile = useIsMobile()
  const albumCoverUrl = useAlbumCoverUrl()
  const theme = useSettingsStore((s) => s.theme)
  const backgroundMode = useSettingsStore((s) => s.backgroundMode)
  const backgroundGradient = useSettingsStore((s) => s.backgroundGradient)
  const backgroundColor = useSettingsStore((s) => s.backgroundColor)
  const hasBackgroundImage = useSettingsStore((s) => getActiveBackgroundImage(s) !== '')
  const stageAppearance = useMemo(
    () =>
      resolveStageAppearance({
        themeId: theme,
        mode: backgroundMode,
        hasAlbumArt: Boolean(albumCoverUrl),
        hasImage: hasBackgroundImage,
        gradientId: backgroundGradient,
        solidColor: backgroundColor,
      }),
    [theme, backgroundMode, albumCoverUrl, hasBackgroundImage, backgroundGradient, backgroundColor],
  )

  // --- Pre-check state ---
  const [checking, setChecking] = useState(true)
  const [roomInfo, setRoomInfo] = useState<RoomCheckInfo | null>(null)

  // Gate: audio must be unlocked before joining the room.
  // From lobby: isAudioUnlocked() is already true → gate skipped, auto-join runs immediately.
  // Direct URL / page refresh: gate blocks until user clicks "开始收听".
  const [gateOpen, setGateOpen] = useState(() => isAudioUnlocked())
  const [gatePasswordError, setGatePasswordError] = useState<string | null>(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchInitialSection, setSearchInitialSection] = useState<SearchDialogSection | undefined>(undefined)
  const [queueOpen, setQueueOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab | undefined>(undefined)
  const [settingsInitialPlatform, setSettingsInitialPlatform] = useState<MusicSource | undefined>(undefined)
  const enqueueLocalAudioFiles = useLocalAudioFileQueue()

  // 响应账号过期轻提示中的「去重新登录」按钮，直接跳到设置 → 账号并定位对应平台
  useEffect(() => {
    const openFromTarget = (target: ReturnType<typeof useAuthNoticeStore.getState>['pendingSettingsTarget']) => {
      if (!target) return
      useAuthNoticeStore.getState().consumeSettingsTarget()
      setSettingsInitialTab(target.tab)
      setSettingsInitialPlatform(target.platform)
      setSettingsOpen(true)
    }

    const unsubscribe = useAuthNoticeStore.subscribe((state, prev) => {
      if (state.pendingSettingsTarget && state.pendingSettingsTarget.nonce !== prev.pendingSettingsTarget?.nonce) {
        openFromTarget(state.pendingSettingsTarget)
      }
    })
    return unsubscribe
  }, [])

  // Fallback password dialog state (edge case: password changed after pre-check)
  const [passwordNeeded, setPasswordNeeded] = useState(false)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [passwordLoading, setPasswordLoading] = useState(false)

  const joiningRef = useRef(false)
  const isLeavingRef = useRef(false)
  const passwordRef = useRef<string | undefined>(undefined)
  /** 建房时勾选的存档自动填充只在首次进房执行一次（防 StrictMode 双执行与重渲染重复触发） */
  const snapshotRestoreConsumedRef = useRef(false)
  const restoreSnapshot = useSnapshotRestore()

  // 建房弹窗勾选「自动恢复存档」→ ROOM_CREATED 后进入本页：以 owner/admin 身份自动填充默认播放列表
  useEffect(() => {
    if (snapshotRestoreConsumedRef.current) return
    if (!room || !currentUser || !roomId || room.id !== roomId) return
    if (currentUser.role !== 'owner' && currentUser.role !== 'admin') return
    // 房间已有默认列表内容时不自动追加，避免意外污染
    if (room.defaultQueue.length > 0) return
    snapshotRestoreConsumedRef.current = true
    if (!consumePendingSnapshotRestore()) return
    const snapshot = readLocalSnapshot()
    if (!snapshot) {
      toast.info('本地没有默认歌单存档，已跳过自动填充')
      return
    }
    void restoreSnapshot(socket, snapshot.tracks, room.defaultQueue)
  }, [room, currentUser, roomId, socket, restoreSnapshot])

  // --- Pre-check: fetch room existence & password requirement ---
  useEffect(() => {
    if (!roomId) {
      navigate('/', { replace: true })
      return
    }

    // If already in this room (e.g. navigated from lobby), skip pre-check
    if (room && room.id === roomId) {
      setChecking(false)
      return
    }

    let cancelled = false
    const controller = new AbortController()

    async function checkRoom() {
      try {
        const res = await fetch(`${SERVER_URL}/api/rooms/${roomId}/check`, {
          signal: controller.signal,
          credentials: 'include',
        })
        if (cancelled) return

        if (!res.ok) {
          // Room not found
          toast.error('房间不存在')
          navigate('/', { replace: true })
          return
        }

        const data = await res.json()
        setRoomInfo({
          name: data.name,
          hasPassword: data.hasPassword,
          userCount: data.userCount,
        })
      } catch (err) {
        if (cancelled) return
        // Network error — still allow the user to try (gate will show, join may fail)
        console.warn('Room pre-check failed:', err)
        setRoomInfo(null)
      } finally {
        if (!cancelled) setChecking(false)
      }
    }

    checkRoom()
    return () => {
      cancelled = true
      controller.abort()
    }
    // `room` is excluded intentionally — this effect only runs on mount / roomId change.
    // `navigate` is stable (React Router guarantee) and would cause unnecessary re-runs if included.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomId])

  // --- Gate start handler (receives password from gate if applicable) ---
  // 密码房间：用户输入过的密码会按房间号记住，刷新/重连后自动填入并直接复用，
  // 无需每次重新输入（与昵称的持久化行为一致）。
  const handleGateStart = useCallback(
    async (password?: string) => {
      await unlockAudio()
      if (password) {
        passwordRef.current = password
        if (roomId) storage.rememberRoomPassword(roomId, password)
      } else if (roomId) {
        passwordRef.current = storage.getRoomPassword(roomId) ?? undefined
      }
      setGatePasswordError(null)
      setGateOpen(true)
    },
    [roomId],
  )

  // --- Auto-join if room state is missing (e.g. page refresh, direct URL access) ---
  // Only after the interaction gate is open — avoids autoplay warnings.
  useEffect(() => {
    if (!gateOpen) return
    if (isLeavingRef.current) return
    if (!room && isConnected && !joiningRef.current && roomId) {
      joiningRef.current = true
      const nickname = storage.getNickname()
      if (!nickname) {
        joiningRef.current = false
        setGateOpen(false) // Re-show InteractionGate so user can set nickname
        return
      }
      // 优先使用用户本次输入的密码，其次使用本地记住的密码（刷新后门禁不会再有输入）
      socket.emit(EVENTS.ROOM_JOIN, {
        roomId,
        nickname,
        password: passwordRef.current || storage.getRoomPassword(roomId) || undefined,
        rejoinToken: storage.getRejoinToken(roomId) ?? undefined,
      })
    }
    if (room) {
      joiningRef.current = false
    }
  }, [gateOpen, room, isConnected, socket, roomId])

  // --- Handle ROOM_ERROR — password errors, fallback dialog ---
  useEffect(() => {
    const onRoomError = (error: { code: string; message: string }) => {
      joiningRef.current = false

      if (error.code === ERROR_CODE.WRONG_PASSWORD) {
        // 记住的密码可能已失效（房主改过密码）：清掉，避免每次重连都用错密码
        if (roomId) storage.forgetRoomPassword(roomId)
        passwordRef.current = undefined

        // If we came through the gate, revert to gate with error
        if (!passwordNeeded && !gateOpen) {
          // Gate was not yet open — shouldn't happen, but handle gracefully
          setPasswordNeeded(true)
          return
        }

        if (gateOpen && !passwordNeeded) {
          // Password was sent from gate but rejected (e.g. race condition / password changed)
          // Reset gate so user can re-enter password
          setGateOpen(false)
          setGatePasswordError('密码错误，请重试')
          return
        }

        // Fallback password dialog path
        if (passwordNeeded) {
          setPasswordError('密码错误，请重试')
          setPasswordLoading(false)
        } else {
          setPasswordNeeded(true)
          setPasswordLoading(false)
        }
      }
    }

    // On successful join, dismiss any password state
    const onRoomState = () => {
      if (passwordNeeded) {
        setPasswordNeeded(false)
        setPasswordError(null)
        setPasswordLoading(false)
      }
      setGatePasswordError(null)
    }

    socket.on(EVENTS.ROOM_ERROR, onRoomError)
    socket.on(EVENTS.ROOM_STATE, onRoomState)
    socket.on(EVENTS.ROOM_DELETED, () => {
      navigate('/')
    })
    return () => {
      socket.off(EVENTS.ROOM_ERROR, onRoomError)
      socket.off(EVENTS.ROOM_STATE, onRoomState)
      socket.off(EVENTS.ROOM_DELETED)
    }
  }, [socket, passwordNeeded, gateOpen, navigate, roomId])

  // No unmount cleanup needed — the server handles room membership:
  // - On disconnect: server's disconnect handler removes user
  // - On join/create another room: server auto-leaves old room
  // - On explicit leave: user clicks the leave button below

  const handlePasswordSubmit = useCallback(
    (password: string) => {
      if (!roomId) return
      const nickname = storage.getNickname()
      if (!nickname) return
      setPasswordLoading(true)
      setPasswordError(null)
      storage.rememberRoomPassword(roomId, password)
      socket.emit(EVENTS.ROOM_JOIN, {
        roomId,
        nickname,
        password,
        rejoinToken: storage.getRejoinToken(roomId) ?? undefined,
      })
    },
    [socket, roomId],
  )

  // If password dialog is dismissed without submitting, navigate home
  const handlePasswordOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        setPasswordNeeded(false)
        setPasswordError(null)
        navigate('/', { replace: true })
      }
    },
    [navigate],
  )

  const handleOpenMembers = useCallback(() => {
    setSettingsInitialTab('members')
    setSettingsOpen(true)
  }, [])

  const handleOpenAppearance = useCallback(() => {
    setSettingsInitialTab('appearance')
    setSettingsOpen(true)
  }, [])

  const handleOpenSearch = useCallback((section?: SearchDialogSection) => {
    setSearchInitialSection(section)
    setSearchOpen(true)
  }, [])

  const handleDroppedLocalAudioFiles = useCallback(
    (files: File[]) => {
      const result = enqueueLocalAudioFiles(files)
      if (!result.hasFiles || !result.canUpload) return
      setQueueOpen(false)
      setHistoryOpen(false)
      setSettingsOpen(false)
      setSearchInitialSection('local')
      setSearchOpen(true)
    },
    [enqueueLocalAudioFiles],
  )

  const handleLeaveRoom = useCallback(() => {
    isLeavingRef.current = true
    leaveRoom()
    navigate('/', { replace: true })
  }, [leaveRoom, navigate])

  // --- Loading state during pre-check ---
  if (checking) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-background">
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex flex-col items-center gap-4">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
          <p className="text-sm text-muted-foreground">正在检查房间...</p>
        </motion.div>
      </div>
    )
  }

  // --- Interaction gate (audio unlock + optional password) ---
  if (!gateOpen) {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
      >
        <InteractionGate
          onStart={handleGateStart}
          roomName={roomInfo?.name}
          hasPassword={roomInfo?.hasPassword || !!gatePasswordError}
          passwordError={gatePasswordError}
          initialPassword={roomId ? (storage.getRoomPassword(roomId) ?? '') : ''}
        />
      </motion.div>
    )
  }

  return (
    <AbilityProvider>
      <ClockSyncRunner />
      <MusicRelayRunner />
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.2 }}
      >
        <div
          className="stage-surface relative isolate flex h-dvh flex-col overflow-hidden bg-background"
          style={
            {
              '--stage-foreground': stageAppearance.color,
              '--stage-inverse': stageAppearance.tone === 'light' ? '#0b0b0f' : '#ffffff',
            } as CSSProperties
          }
          data-stage-tone={stageAppearance.tone}
        >
          <BackgroundLayer variant="stage" />
          <LocalAudioDropOverlay enabled={Boolean(room?.id && currentUser)} onFiles={handleDroppedLocalAudioFiles} />
          <RoomHeader
            onOpenSearch={handleOpenSearch}
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenAppearance={handleOpenAppearance}
            onOpenMembers={handleOpenMembers}
            onLeaveRoom={handleLeaveRoom}
          />

          <div className="relative z-10 flex min-h-0 flex-1 overflow-hidden p-2 md:p-3 lg:p-4">
            <div className="min-w-0 flex-1 overflow-hidden rounded-2xl">
              <AudioPlayer
                onSeek={seek}
                onOpenChat={toggleChat}
                onOpenQueue={() => setQueueOpen(true)}
                onOpenHistory={() => setHistoryOpen(true)}
                chatUnreadCount={chatUnreadCount}
              />
            </div>

            {/* Desktop: inline chat panel that squeezes the player */}
            <div
              className={cn(
                'hidden h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out md:block',
                chatOpen ? 'w-[320px] pl-3' : 'w-0',
              )}
            >
              <div className="flex h-full w-[320px] flex-col">{chatOpen && <ChatPanel />}</div>
            </div>
          </div>

          {/* Mobile: chat drawer from bottom */}
          {isMobile && (
            <Drawer open={chatOpen} onOpenChange={setChatOpen}>
              <DrawerContent className="flex h-[70vh] flex-col p-0">
                <DrawerHeader className="sr-only">
                  <DrawerTitle>聊天</DrawerTitle>
                </DrawerHeader>
                <ChatPanel />
              </DrawerContent>
            </Drawer>
          )}

          <SearchDialog
            open={searchOpen}
            onOpenChange={(nextOpen) => {
              setSearchOpen(nextOpen)
              if (!nextOpen) setSearchInitialSection(undefined)
            }}
            initialSection={searchInitialSection}
            onAddToQueue={addTrack}
            onInsertAfterCurrent={insertAfterCurrent}
          />
          <QueueDrawer
            open={queueOpen}
            onOpenChange={setQueueOpen}
            onRemoveFromQueue={removeTrack}
            onReorderQueue={reorderTracks}
            onClearQueue={clearQueue}
          />
          <HistoryDrawer open={historyOpen} onOpenChange={setHistoryOpen} />
          <SettingsDialog
            open={settingsOpen}
            onOpenChange={(open) => {
              setSettingsOpen(open)
              if (!open) {
                setSettingsInitialTab(undefined)
                setSettingsInitialPlatform(undefined)
              }
            }}
            onUpdateSettings={updateSettings}
            onSetUserRole={setUserRole}
            initialTab={settingsInitialTab}
            initialPlatform={settingsInitialPlatform}
          />
        </div>

        {/* Fallback password dialog for edge cases (password changed after pre-check) */}
        <PasswordDialog
          open={passwordNeeded}
          onOpenChange={handlePasswordOpenChange}
          roomName={room?.name ?? roomId ?? ''}
          onSubmit={handlePasswordSubmit}
          error={passwordError}
          isLoading={passwordLoading}
          initialPassword={roomId ? (storage.getRoomPassword(roomId) ?? '') : ''}
        />
      </motion.div>
    </AbilityProvider>
  )
}
