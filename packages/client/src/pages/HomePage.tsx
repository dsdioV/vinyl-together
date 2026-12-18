import { ActionCards } from '@/components/Lobby/ActionCards'
import { BackgroundLayer } from '@/components/Appearance/BackgroundLayer'
import { AppearanceDialog } from '@/components/Overlays/AppearanceDialog'
import { CreateRoomDialog } from '@/components/Lobby/CreateRoomDialog'
import { HeroSection } from '@/components/Lobby/HeroSection'
import { NicknameDialog } from '@/components/Lobby/NicknameDialog'
import { PasswordDialog } from '@/components/Lobby/PasswordDialog'
import { RoomListSection } from '@/components/Lobby/RoomListSection'
import { UserPopover } from '@/components/Lobby/UserPopover'
import { Separator } from '@/components/ui/separator'
import { Button } from '@/components/ui/button'
import { useLobby } from '@/hooks/useLobby'
import { unlockAudio } from '@/lib/audioUnlock'
import { ACTION_LOADING_TIMEOUT_MS } from '@/lib/constants'
import { storage } from '@/lib/storage'
import { setPendingSnapshotRestore } from '@/lib/pendingSnapshotRestore'
import { useSocketContext } from '@/providers/socketContext'
import { useRoomStore } from '@/stores/roomStore'
import { useChatStore } from '@/stores/chatStore'
import { useVersionCheck } from '@/hooks/useVersionCheck'
import { EVENTS, ERROR_CODE, type RoomListItem, type RoomState } from '@music-together/shared'
import { Github, Headphones, Palette } from 'lucide-react'
import { motion } from 'motion/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'

export default function HomePage() {
  const navigate = useNavigate()
  const { socket, isConnected } = useSocketContext()
  const { rooms, isLoading, createRoom, joinRoom } = useLobby()
  const hasUpdate = useVersionCheck()

  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [passwordDialog, setPasswordDialog] = useState<{ open: boolean; room: RoomListItem | null }>({
    open: false,
    room: null,
  })
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [actionLoading, setActionLoading] = useState(false)
  const actionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [directRoomId, setDirectRoomId] = useState('')
  const [nicknameDialogOpen, setNicknameDialogOpen] = useState(false)
  const [appearanceOpen, setAppearanceOpen] = useState(false)

  // Stores the pending join action while waiting for nickname input
  const pendingJoinRef = useRef<{ type: 'room'; room: RoomListItem } | { type: 'direct'; roomId: string } | null>(null)

  // Refs for onError closure to always read the latest values
  const passwordDialogRef = useRef(passwordDialog)
  const directRoomIdRef = useRef(directRoomId)
  useEffect(() => {
    passwordDialogRef.current = passwordDialog
    directRoomIdRef.current = directRoomId
  }, [passwordDialog, directRoomId])
  const lastJoinedRoomIdRef = useRef('')
  /** 建房时勾选的「自动恢复默认歌单存档」，等 ROOM_CREATED 成功后转为 pending（失败则丢弃） */
  const createAutoFillRef = useRef<boolean | null>(null)

  const setRoom = useRoomStore((s) => s.setRoom)
  const savedNickname = storage.getNickname()

  /** 未连接时直接拦截建房/进房操作，避免 emit 石沉大海后只报笼统的「操作超时」 */
  const requireConnection = useCallback(() => {
    if (isConnected) return true
    toast.error('尚未连接到服务器，请稍候再试')
    return false
  }, [isConnected])

  // Safety timeout: reset actionLoading after 15s to prevent stuck button
  useEffect(() => {
    if (actionLoading) {
      actionTimeoutRef.current = setTimeout(() => {
        setActionLoading(false)
        toast.error('操作超时，请重试')
      }, ACTION_LOADING_TIMEOUT_MS)
    } else {
      if (actionTimeoutRef.current) {
        clearTimeout(actionTimeoutRef.current)
        actionTimeoutRef.current = null
      }
    }
    return () => {
      if (actionTimeoutRef.current) {
        clearTimeout(actionTimeoutRef.current)
        actionTimeoutRef.current = null
      }
    }
  }, [actionLoading])

  // Listen for room created / room state / chat history events for navigation
  useEffect(() => {
    const onCreated = () => {
      // currentUser will be auto-derived when onState fires and calls setRoom
      setActionLoading(false)
      setCreateDialogOpen(false)
      // 创建成功，转交「自动填充存档」意图给 RoomPage 在进房后执行
      if (createAutoFillRef.current) {
        setPendingSnapshotRestore(true)
        createAutoFillRef.current = null
      }
      // Navigation is handled by onState which fires right after onCreated
    }

    const onState = (roomState: RoomState) => {
      // setRoom automatically derives currentUser from room.users
      setRoom(roomState)
      setActionLoading(false)
      setPasswordDialog({ open: false, room: null })
      setPasswordError(null)
      navigate(`/room/${roomState.id}`)
    }

    const onRejoinToken = (data: { roomId: string; token: string; expiresAt: number }) => {
      storage.setRejoinToken(data.roomId, data.token, data.expiresAt)
    }

    // 服务端在 ROOM_JOIN 后同时 emit ROOM_STATE + CHAT_HISTORY，
    // 若不在这里监听 CHAT_HISTORY，消息会在 navigate 之前丢失
    // （RoomPage 的 useChatSync 尚未挂载）。
    const onChatHistory = (messages: import('@music-together/shared').ChatMessage[]) => {
      useChatStore.getState().setMessages(messages)
    }

    const onError = (error: { code: string; message: string }) => {
      setActionLoading(false)
      // 建房失败时丢弃未生效的自动填充意图，避免下次进房误触发
      createAutoFillRef.current = null
      if (error.code === ERROR_CODE.WRONG_PASSWORD) {
        // 记住的密码失效（房主改过密码）：清除，避免下次继续用错密码
        const failedRoomId = lastJoinedRoomIdRef.current || directRoomIdRef.current.trim()
        if (failedRoomId) storage.forgetRoomPassword(failedRoomId)

        // If password dialog is already open, show error
        if (passwordDialogRef.current.open) {
          setPasswordError('密码错误，请重试')
        } else {
          // Direct join hit a password-protected room — open password dialog
          const targetRoomId = failedRoomId
          if (targetRoomId) {
            setPasswordDialog({
              open: true,
              room: {
                id: targetRoomId,
                name: targetRoomId,
                hasPassword: true,
                userCount: 0,
                currentTrackTitle: null,
                currentTrackArtist: null,
              },
            })
            setPasswordError(null)
          } else {
            toast.error(error.message)
          }
        }
      } else {
        toast.error(error.message)
      }
    }

    socket.on(EVENTS.ROOM_CREATED, onCreated)
    socket.on(EVENTS.ROOM_STATE, onState)
    socket.on(EVENTS.ROOM_REJOIN_TOKEN, onRejoinToken)
    socket.on(EVENTS.CHAT_HISTORY, onChatHistory)
    socket.on(EVENTS.ROOM_ERROR, onError)

    return () => {
      socket.off(EVENTS.ROOM_CREATED, onCreated)
      socket.off(EVENTS.ROOM_STATE, onState)
      socket.off(EVENTS.ROOM_REJOIN_TOKEN, onRejoinToken)
      socket.off(EVENTS.CHAT_HISTORY, onChatHistory)
      socket.off(EVENTS.ROOM_ERROR, onError)
    }
  }, [socket, navigate, setRoom])

  const handleCreateRoom = async (
    nickname: string,
    roomName?: string,
    password?: string,
    persistent?: boolean,
    persistentTtlHours?: number,
    customRoomId?: string,
    autoFillDefaultQueue?: boolean,
  ) => {
    if (!requireConnection()) return
    await unlockAudio()
    storage.setNickname(nickname)
    createAutoFillRef.current = autoFillDefaultQueue ?? null
    setActionLoading(true)
    createRoom(nickname, roomName, password, persistent, persistentTtlHours, customRoomId)
  }

  /**
   * 密码房间：本地记住过密码就直接带上，避免每次进房都弹密码框。
   * 密码已失效时服务端会返回 WRONG_PASSWORD，此时清除记忆并回退到密码弹窗。
   */
  const joinWithRememberedPassword = useCallback(
    (room: RoomListItem, nickname: string): boolean => {
      const remembered = storage.getRoomPassword(room.id)
      if (!remembered) return false
      lastJoinedRoomIdRef.current = room.id
      setActionLoading(true)
      joinRoom(room.id, nickname, remembered)
      return true
    },
    [joinRoom],
  )

  const handleRoomClick = async (room: RoomListItem) => {
    if (actionLoading) return
    if (!requireConnection()) return
    if (!savedNickname) {
      pendingJoinRef.current = { type: 'room', room }
      setNicknameDialogOpen(true)
      return
    }

    await unlockAudio()

    if (room.hasPassword) {
      if (joinWithRememberedPassword(room, savedNickname)) return
      setPasswordDialog({ open: true, room })
      setPasswordError(null)
    } else {
      setActionLoading(true)
      joinRoom(room.id, savedNickname)
    }
  }

  const handlePasswordSubmit = (password: string) => {
    if (!passwordDialog.room) return
    if (!requireConnection()) return
    if (!savedNickname) return
    setActionLoading(true)
    setPasswordError(null)
    joinRoom(passwordDialog.room.id, savedNickname, password)
  }

  const handleDirectJoin = async () => {
    if (actionLoading) return
    if (!directRoomId.trim()) {
      toast.error('请输入房间号')
      return
    }
    if (!requireConnection()) return
    if (!savedNickname) {
      pendingJoinRef.current = { type: 'direct', roomId: directRoomId.trim() }
      setNicknameDialogOpen(true)
      return
    }
    await unlockAudio()
    lastJoinedRoomIdRef.current = directRoomId.trim()
    setActionLoading(true)
    joinRoom(directRoomId.trim(), savedNickname)
  }

  /** Called after the user sets their nickname in NicknameDialog */
  const handleNicknameConfirm = useCallback(
    async (nickname: string) => {
      setNicknameDialogOpen(false)
      const pending = pendingJoinRef.current
      pendingJoinRef.current = null
      if (!pending) return
      if (!requireConnection()) return

      await unlockAudio()

      if (pending.type === 'room') {
        const room = pending.room
        if (room.hasPassword) {
          if (!joinWithRememberedPassword(room, nickname)) {
            setPasswordDialog({ open: true, room })
            setPasswordError(null)
          }
        } else {
          setActionLoading(true)
          joinRoom(room.id, nickname)
        }
      } else {
        lastJoinedRoomIdRef.current = pending.roomId
        setActionLoading(true)
        joinRoom(pending.roomId, nickname)
      }
    },
    [joinRoom, joinWithRememberedPassword, requireConnection],
  )

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      className="relative isolate flex min-h-screen flex-col overflow-hidden bg-background"
    >
      <BackgroundLayer variant="page" />

      {/* Header */}
      <header className="relative z-10 border-b border-border/50 bg-background/80 backdrop-blur-xl">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3">
          <div className="flex items-center gap-2.5">
            <Headphones className="h-5 w-5 text-primary" />
            <span className="text-base font-semibold tracking-tight text-foreground">Vinyl Together</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 rounded-full border border-border/60"
              onClick={() => setAppearanceOpen(true)}
              aria-label="打开主题与背景设置"
              title="主题与背景"
            >
              <Palette className="h-4 w-4" />
            </Button>
            <UserPopover />
          </div>
        </div>
      </header>

      {/* Main */}
      <main className="relative z-10 flex-1">
        <div className="mx-auto max-w-5xl px-4 py-8">
          <HeroSection />

          <ActionCards
            directRoomId={directRoomId}
            onDirectRoomIdChange={setDirectRoomId}
            onCreateClick={() => setCreateDialogOpen(true)}
            onDirectJoin={handleDirectJoin}
            actionLoading={actionLoading}
          />

          <Separator className="mb-8" />

          <RoomListSection
            rooms={rooms}
            isLoading={isLoading}
            isConnected={isConnected}
            onRoomClick={handleRoomClick}
          />
        </div>
      </main>

      {/* Footer */}
      <footer className="relative z-10 border-t border-border/50">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-4">
          <div className="text-xs text-muted-foreground">
            <div>
              Vinyl Together · Made by Voidsd ·{' '}
              <a
                href="https://github.com/dsdioV/vinyl-together/blob/main/package.json"
                target="_blank"
                rel="noopener noreferrer"
                className="relative inline-flex items-center transition-colors hover:text-foreground"
              >
                v{__APP_VERSION__}
                {hasUpdate && (
                  <span
                    className="absolute -right-2 -top-1 h-2 w-2 rounded-full bg-red-500"
                    title="有新版本可用，刷新页面以更新"
                  />
                )}
              </a>
            </div>
            <div>
              基于{' '}
              <a
                href="https://github.com/Yueby/music-together"
                target="_blank"
                rel="noopener noreferrer"
                className="transition-colors hover:text-foreground"
              >
                Music Together
              </a>{' '}
              二次开发
            </div>
          </div>
          <a
            href="https://github.com/dsdioV/vinyl-together"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            <Github className="h-3.5 w-3.5" />
            GitHub
          </a>
        </div>
      </footer>

      {/* Dialogs */}
      <CreateRoomDialog
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        onCreateRoom={handleCreateRoom}
        defaultNickname={savedNickname}
        isLoading={actionLoading}
      />

      <NicknameDialog
        open={nicknameDialogOpen}
        onOpenChange={setNicknameDialogOpen}
        onConfirm={handleNicknameConfirm}
      />

      <PasswordDialog
        open={passwordDialog.open}
        onOpenChange={(open: boolean) => {
          setPasswordDialog((prev) => ({ ...prev, open }))
          if (!open) setPasswordError(null)
        }}
        roomName={passwordDialog.room?.name ?? ''}
        onSubmit={handlePasswordSubmit}
        error={passwordError}
        isLoading={actionLoading}
        initialPassword={passwordDialog.room ? (storage.getRoomPassword(passwordDialog.room.id) ?? '') : ''}
      />

      <AppearanceDialog open={appearanceOpen} onOpenChange={setAppearanceOpen} />
    </motion.div>
  )
}
