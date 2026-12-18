import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  clampRandomAddCount,
  getSavedRandomAddCount,
  pickRandomTracks,
  RANDOM_ADD_MAX,
  RANDOM_ADD_MIN,
  RANDOM_ADD_PRESETS,
  saveRandomAddCount,
} from '@/lib/randomPick'
import { cn } from '@/lib/utils'
import type { Track } from '@music-together/shared'
import { ChevronDown, Shuffle } from 'lucide-react'
import { useCallback, useState } from 'react'

interface RandomAddButtonProps {
  /** 已去重后的可添加候选曲目列表 */
  candidates: Track[]
  disabled?: boolean
  onPick: (tracks: Track[]) => void
  className?: string
}

/**
 * 可选数量的「随机加入」按钮（带二次确认）：
 * - 点击按钮弹出数量面板，预设上次记住的首数
 * - 点击预设首数（1/3/5/10/20）仅选中数量，不立即添加，避免误触
 * - 点击「确认加入 N 首」或回车后才真正随机抽取并加入
 */
export function RandomAddButton({ candidates, disabled = false, onPick, className }: RandomAddButtonProps) {
  const [savedCount, setSavedCount] = useState<number>(() => getSavedRandomAddCount(5))
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<string>(() => String(getSavedRandomAddCount(5)))

  const available = candidates.length
  const maxSelectable = Math.min(RANDOM_ADD_MAX, Math.max(RANDOM_ADD_MIN, available))
  const isDisabled = disabled || available === 0

  const parsedDraft = Number.parseInt(draft.trim(), 10)
  const hasValidDraft = Number.isFinite(parsedDraft) && parsedDraft >= RANDOM_ADD_MIN
  const confirmCount = hasValidDraft ? Math.min(parsedDraft, maxSelectable) : 0

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen)
      if (nextOpen) {
        const initial = available > 0 ? Math.min(savedCount, available) : savedCount
        setDraft(String(initial))
      }
    },
    [available, savedCount],
  )

  const handleSelectPreset = useCallback(
    (preset: number) => {
      const clamped = Math.min(preset, maxSelectable)
      setDraft(String(clamped))
    },
    [maxSelectable],
  )

  const handleConfirm = useCallback(() => {
    if (available === 0 || !hasValidDraft) return
    const normalized = clampRandomAddCount(parsedDraft, RANDOM_ADD_MAX)
    setSavedCount(normalized)
    saveRandomAddCount(normalized)
    const actualCount = Math.min(normalized, available)
    const picked = pickRandomTracks(candidates, actualCount)
    if (picked.length > 0) {
      onPick(picked)
    }
    setOpen(false)
  }, [available, candidates, hasValidDraft, onPick, parsedDraft])

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isDisabled}
          className={cn('h-8 shrink-0 gap-1 px-2.5 text-xs', className)}
          title={available > 0 ? '选择数量并随机加入歌曲' : '暂无可随机添加的歌曲'}
        >
          <Shuffle className="h-3.5 w-3.5" />
          <span>随机加入</span>
          <ChevronDown className="h-3 w-3 opacity-70" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 p-3">
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium">选择随机加入首数</span>
            <span className="text-muted-foreground text-[11px] tabular-nums">可选 {available} 首</span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {RANDOM_ADD_PRESETS.map((preset) => {
              const overLimit = preset > available
              const active = hasValidDraft && confirmCount === preset && !overLimit
              return (
                <Button
                  key={preset}
                  type="button"
                  variant={active ? 'default' : 'outline'}
                  size="sm"
                  disabled={overLimit}
                  onClick={() => handleSelectPreset(preset)}
                  className="h-7 min-w-10 px-2 text-xs tabular-nums"
                >
                  {preset} 首
                </Button>
              )
            })}
          </div>

          <div className="flex items-center gap-1.5 pt-1">
            <Input
              type="number"
              inputMode="numeric"
              min={RANDOM_ADD_MIN}
              max={maxSelectable}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  handleConfirm()
                }
              }}
              aria-label="自定义随机加入首数"
              placeholder="自定义首数"
              className="h-8 flex-1 text-xs tabular-nums"
            />
            <Button
              type="button"
              size="sm"
              onClick={handleConfirm}
              disabled={!hasValidDraft || available === 0}
              className="h-8 shrink-0 px-3 text-xs tabular-nums"
            >
              {hasValidDraft ? `确认加入 ${confirmCount} 首` : '确认加入'}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
