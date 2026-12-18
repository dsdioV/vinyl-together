import { Copy, Ellipsis, LogOut, Palette, Search, Settings, Users, Wifi, WifiOff } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { getMedianRTT } from '@/lib/clockSync'
import { PLATFORM_LABELS } from '@/lib/platform'
import { useAuthNoticeStore } from '@/stores/authNoticeStore'
import { useRoomStore } from '@/stores/roomStore'
import { getActiveLocalAudioTaskCount, useLocalAudioStore } from '@/stores/localAudioStore'
import { isLocalAudioTerminal, localAudioStatusProgress } from '@/lib/localAudioProtocol'
import { useSocketContext } from '@/providers/socketContext'
import { toast } from 'sonner'
import type { SearchDialogSection } from '@/components/Overlays/SearchDialog'

interface RoomHeaderProps {
  onOpenSearch: (section?: SearchDialogSection) => void
  onOpenSettings: () => void
  onOpenAppearance: () => void
  onOpenMembers: () => void
  onLeaveRoom: () => void
}

export function RoomHeader({
  onOpenSearch,
  onOpenSettings,
  onOpenAppearance,
  onOpenMembers,
  onLeaveRoom,
}: RoomHeaderProps) {
  // Fine-grained selectors to avoid re-renders from queue/playState changes
  const roomName = useRoomStore((s) => s.room?.name)
  const roomId = useRoomStore((s) => s.room?.id)
  const userCount = useRoomStore((s) => s.room?.users.length ?? 0)
  const expiredPlatforms = useAuthNoticeStore((s) => s.expiredPlatforms)
  const hasExpiredAuth = expiredPlatforms.length > 0
  const expiredAuthLabel = hasExpiredAuth
    ? `${expiredPlatforms.map((p) => PLATFORM_LABELS[p] ?? p).join('、')}登录已过期`
    : ''
  const localAudioTasks = useLocalAudioStore((state) => state.tasks)
  const activeUploadCount = getActiveLocalAudioTaskCount(localAudioTasks)
  const progressTask =
    localAudioTasks.find((task) => !isLocalAudioTerminal(task.stage) && task.stage !== 'waiting-upload') ??
    localAudioTasks.find((task) => !isLocalAudioTerminal(task.stage))
  const activeProgress = progressTask ? localAudioStatusProgress(progressTask) : null
  const roundedProgress = activeProgress === null ? null : Math.round(activeProgress)
  const taskBadge =
    activeUploadCount > 1
      ? `${activeUploadCount > 99 ? '99+' : activeUploadCount}${roundedProgress === null ? '' : ` · ${roundedProgress}%`}`
      : roundedProgress === null
        ? String(activeUploadCount)
        : `${roundedProgress}%`
  const { isConnected } = useSocketContext()

  // Poll RTT from clockSync module every 3s
  const [polledRtt, setPolledRtt] = useState(() => (isConnected ? getMedianRTT() : 0))
  useEffect(() => {
    if (!isConnected) return
    const immediate = setTimeout(() => setPolledRtt(getMedianRTT()), 0)
    const timer = setInterval(() => setPolledRtt(getMedianRTT()), 3000)
    return () => {
      clearTimeout(immediate)
      clearInterval(timer)
    }
  }, [isConnected])
  const rtt = isConnected ? polledRtt : 0

  const rttColor = !isConnected
    ? 'text-destructive'
    : rtt < 100
      ? 'text-emerald-500/60'
      : rtt < 300
        ? 'text-yellow-500/60'
        : 'text-destructive/60'

  const copyRoomLink = () => {
    if (roomId) {
      navigator.clipboard.writeText(window.location.href)
      toast.success('房间链接已复制')
    }
  }

  return (
    <header className="relative z-10 flex items-center justify-between border-b border-border/50 bg-background/80 px-2 py-2 backdrop-blur-xl sm:px-4">
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-3">
        {roomId && (
          <>
            <span
              className="max-w-[120px] cursor-pointer truncate text-sm font-semibold text-foreground active:opacity-70 sm:max-w-[200px] sm:cursor-default"
              onClick={copyRoomLink}
            >
              {roomName}
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="hidden h-7 max-w-[140px] gap-1 overflow-hidden border-border/50 px-2 font-mono text-xs sm:flex"
                  onClick={copyRoomLink}
                  aria-label="复制房间链接"
                >
                  <span className="truncate">{roomId}</span>
                  <Copy className="h-3 w-3 shrink-0" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>复制房间链接</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-1.5 text-sm text-muted-foreground"
                  onClick={onOpenMembers}
                  aria-label="查看成员"
                >
                  <Users className="h-3.5 w-3.5" />
                  {userCount}
                </Button>
              </TooltipTrigger>
              <TooltipContent>查看成员</TooltipContent>
            </Tooltip>
          </>
        )}
        {/* Connection status + RTT indicator */}
        <Tooltip>
          <TooltipTrigger asChild>
            <span
              className="flex items-center gap-1"
              role="status"
              aria-live="polite"
              aria-label={isConnected ? `已连接 · 延迟 ${Math.round(rtt)}ms` : '连接断开，正在重连'}
            >
              {isConnected ? (
                <Wifi className={`h-4 w-4 ${rttColor}`} />
              ) : (
                <WifiOff className="h-4 w-4 animate-pulse text-destructive" />
              )}
              {isConnected && <span className={`font-mono text-xs tabular-nums ${rttColor}`}>{Math.round(rtt)}ms</span>}
            </span>
          </TooltipTrigger>
          <TooltipContent>
            {isConnected ? `已连接 · 延迟 ${Math.round(rtt)}ms` : '连接断开，正在重连...'}
          </TooltipContent>
        </Tooltip>
      </div>

      <div className="flex items-center gap-0.5 sm:gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="relative h-8 w-8 min-h-11 min-w-11 sm:min-h-0 sm:min-w-0"
              onClick={() => onOpenSearch(activeUploadCount > 0 ? 'local' : undefined)}
              aria-label={
                activeUploadCount > 0
                  ? `点歌，${activeUploadCount} 个本地音频任务进行中${roundedProgress === null ? '' : `，当前进度 ${roundedProgress}%`}`
                  : '搜索点歌'
              }
            >
              <Search className="h-4 w-4" />
              {activeUploadCount > 0 && (
                <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 translate-x-1/3 -translate-y-1/3 items-center justify-center whitespace-nowrap rounded-full bg-primary px-1 text-[9px] font-semibold leading-none text-primary-foreground ring-2 ring-background">
                  {taskBadge}
                </span>
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            {activeUploadCount > 0
              ? `${activeUploadCount} 个本地音频任务${roundedProgress === null ? '' : ` · ${roundedProgress}%`}`
              : '搜索点歌'}
          </TooltipContent>
        </Tooltip>

        {/* Desktop: quick appearance entry */}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="hidden h-8 w-8 min-h-11 min-w-11 sm:flex sm:min-h-0 sm:min-w-0"
              onClick={onOpenAppearance}
              aria-label="主题与背景"
            >
              <Palette className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>主题与背景</TooltipContent>
        </Tooltip>

        {/* Desktop: inline settings & leave buttons */}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="relative hidden h-8 w-8 min-h-11 min-w-11 sm:flex sm:min-h-0 sm:min-w-0"
              onClick={onOpenSettings}
              aria-label={hasExpiredAuth ? `设置，${expiredAuthLabel}` : '设置'}
            >
              <Settings className="h-4 w-4" />
              {hasExpiredAuth && (
                <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-background" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{hasExpiredAuth ? `设置（${expiredAuthLabel}）` : '设置'}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="hidden h-8 w-8 min-h-11 min-w-11 sm:flex sm:min-h-0 sm:min-w-0"
              onClick={onLeaveRoom}
              aria-label="离开房间"
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>离开房间</TooltipContent>
        </Tooltip>

        {/* Mobile: dropdown menu */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="relative h-8 w-8 min-h-11 min-w-11 sm:hidden sm:min-h-0 sm:min-w-0"
              aria-label={hasExpiredAuth ? `更多操作，${expiredAuthLabel}` : '更多操作'}
            >
              <Ellipsis className="h-4 w-4" />
              {hasExpiredAuth && (
                <span className="absolute right-2 top-2 h-2 w-2 rounded-full bg-amber-500 ring-2 ring-background" />
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onOpenAppearance}>
              <Palette className="mr-2 h-4 w-4" />
              主题与背景
            </DropdownMenuItem>
            <DropdownMenuItem onClick={onOpenSettings}>
              <Settings className="mr-2 h-4 w-4" />
              <span className="flex-1">设置</span>
              {hasExpiredAuth && <span className="ml-2 h-2 w-2 rounded-full bg-amber-500" />}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={copyRoomLink}>
              <Copy className="mr-2 h-4 w-4" />
              复制房间链接
            </DropdownMenuItem>
            <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={onLeaveRoom}>
              <LogOut className="mr-2 h-4 w-4" />
              离开房间
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  )
}
