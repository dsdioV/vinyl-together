import { useState } from 'react'
import { Lock, Music, Loader2 } from 'lucide-react'
import { LIMITS } from '@music-together/shared'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { readLocalSnapshot } from '@/lib/defaultQueueArchive'

interface CreateRoomDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreateRoom: (
    nickname: string,
    roomName?: string,
    password?: string,
    persistent?: boolean,
    persistentTtlHours?: number,
    customRoomId?: string,
    autoFillDefaultQueue?: boolean,
  ) => void
  defaultNickname: string
  isLoading: boolean
}

export function CreateRoomDialog({
  open,
  onOpenChange,
  onCreateRoom,
  defaultNickname,
  isLoading,
}: CreateRoomDialogProps) {
  const [nickname, setNickname] = useState(defaultNickname)
  const [roomName, setRoomName] = useState('')
  const [customRoomId, setCustomRoomId] = useState('')
  const [passwordEnabled, setPasswordEnabled] = useState(false)
  const [password, setPassword] = useState('')
  const [persistent, setPersistent] = useState(false)
  const [persistentTtlHours, setPersistentTtlHours] = useState(24)
  // 默认歌单存档：默认不勾选——存档可能很大，建房即全量发送容易卡顿，需要时手动开启
  const [archiveAvailable, setArchiveAvailable] = useState(false)
  const [autoFillDefaultQueue, setAutoFillDefaultQueue] = useState(false)

  // Sync nickname from defaultNickname when the dialog opens
  const [prevSync, setPrevSync] = useState({ open: false, defaultNickname })
  if (open !== prevSync.open || defaultNickname !== prevSync.defaultNickname) {
    setPrevSync({ open, defaultNickname })
    if (open) {
      setNickname(defaultNickname)
      setCustomRoomId('')
      setPersistent(false)
      setPersistentTtlHours(24)
      setArchiveAvailable(readLocalSnapshot() !== null)
      setAutoFillDefaultQueue(false)
    }
  }

  const canSubmit = nickname.trim() && !(passwordEnabled && !password.trim())

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    onCreateRoom(
      nickname.trim(),
      roomName.trim() || undefined,
      passwordEnabled && password.trim() ? password.trim() : undefined,
      persistent,
      persistent ? persistentTtlHours : undefined,
      customRoomId.trim().toUpperCase() || undefined,
      archiveAvailable && autoFillDefaultQueue ? true : undefined,
    )
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-w-md">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle className="flex items-center gap-2 text-lg">
            <Music className="h-5 w-5 text-primary" />
            创建房间
          </ResponsiveDialogTitle>
        </ResponsiveDialogHeader>

        <ResponsiveDialogBody>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label className="text-sm font-medium text-foreground/80">昵称</Label>
              <Input
                placeholder="你的昵称..."
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                maxLength={LIMITS.NICKNAME_MAX_LENGTH}
                autoFocus
              />
            </div>

            <div className="space-y-2">
              <Label className="text-sm font-medium text-foreground/80">房间名 (可选)</Label>
              <Input
                placeholder="给房间起个名字..."
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
                maxLength={LIMITS.ROOM_NAME_MAX_LENGTH}
              />
            </div>

            <div className="space-y-2">
              <Label className="text-sm font-medium text-foreground/80">
                自定义房间号 <span className="text-xs text-muted-foreground">(可选，留空则随机生成)</span>
              </Label>
              <Input
                placeholder="4-10位大写字母或数字..."
                value={customRoomId}
                onChange={(e) => setCustomRoomId(e.target.value.toUpperCase())}
                maxLength={LIMITS.ROOM_ID_CUSTOM_MAX_LENGTH}
              />
            </div>

            <div className="space-y-3">
              <div className="flex items-center gap-2">
                <Switch id="password-toggle" checked={passwordEnabled} onCheckedChange={setPasswordEnabled} />
                <Label
                  htmlFor="password-toggle"
                  className="flex cursor-pointer items-center gap-1.5 text-sm text-muted-foreground"
                >
                  <Lock className="h-3.5 w-3.5" />
                  设置密码
                </Label>
              </div>

              {passwordEnabled && (
                <Input
                  type="password"
                  placeholder="设置房间密码..."
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  maxLength={LIMITS.ROOM_PASSWORD_MAX_LENGTH}
                  autoFocus
                />
              )}
            </div>

            <div className="flex items-center gap-2">
              <Switch id="persist-toggle" checked={persistent} onCheckedChange={setPersistent} />
              <Label
                htmlFor="persist-toggle"
                className="flex cursor-pointer items-center gap-1.5 text-sm text-muted-foreground"
              >
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                </svg>
                房间持久化
              </Label>
            </div>

            {persistent && (
              <div className="flex items-center gap-3 pl-7">
                <Label htmlFor="persist-ttl" className="text-xs text-muted-foreground shrink-0">
                  无人后自动清理
                </Label>
                <div className="flex items-center gap-1">
                  <Input
                    id="persist-ttl"
                    type="number"
                    min={1}
                    max={168}
                    value={persistentTtlHours}
                    onChange={(e) => {
                      const v = Math.min(168, Math.max(1, Number(e.target.value) || 1))
                      setPersistentTtlHours(v)
                    }}
                    className="h-7 w-16 text-sm text-center"
                  />
                  <span className="text-xs text-muted-foreground">小时后</span>
                </div>
              </div>
            )}

            {archiveAvailable && (
              <div className="flex items-center gap-2">
                <Switch id="auto-fill-default-queue" checked={autoFillDefaultQueue} onCheckedChange={setAutoFillDefaultQueue} />
                <Label
                  htmlFor="auto-fill-default-queue"
                  className="flex cursor-pointer items-center gap-1.5 text-sm text-muted-foreground"
                >
                  使用先前创建过的默认歌单
                </Label>
              </div>
            )}

            <Button type="submit" className="w-full" size="lg" disabled={isLoading || !canSubmit}>
              {isLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              创建房间
            </Button>
          </form>
        </ResponsiveDialogBody>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
