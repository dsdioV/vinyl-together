import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import {
  applyManualLyric,
  fetchLyricCandidates,
  isLyricSource,
  LYRIC_SOURCE_LABELS,
  resetTrackLyric,
  setTrackLyricPersistence,
  updateTrackLyricOffset,
} from '@/lib/lyricLoader'
import { formatTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { usePlayerStore } from '@/stores/playerStore'
import type { LyricCandidate, LyricSource } from '@music-together/shared'
import { Check, Loader2, Minus, Plus, RotateCcw, Search } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

const SOURCE_FILTERS: ReadonlyArray<{ value: 'all' | LyricSource; label: string }> = [
  { value: 'all', label: '全部来源' },
  { value: 'netease', label: '网易云' },
  { value: 'tencent', label: 'QQ音乐' },
  { value: 'kugou', label: '酷狗' },
  { value: 'lrclib', label: 'LRCLIB' },
]

const OFFSET_STEP_MS = 500

function formatOffsetLabel(offsetMs: number): string {
  if (offsetMs === 0) return '0.0s'
  const sec = (offsetMs / 1000).toFixed(1)
  return `${offsetMs > 0 ? '+' : ''}${sec}s`
}

function formatDurationDiff(candidateDuration: number, trackDuration: number): { text: string; warn: boolean } | null {
  if (!candidateDuration || !trackDuration) return null
  const diff = Math.round(candidateDuration - trackDuration)
  if (Math.abs(diff) <= 1) return { text: '时长一致', warn: false }
  const sign = diff > 0 ? '+' : ''
  return { text: `${sign}${diff}s`, warn: Math.abs(diff) > 6 }
}

interface LyricSwitcherDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function LyricSwitcherDialog({ open, onOpenChange }: LyricSwitcherDialogProps) {
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const lyricMeta = usePlayerStore((s) => s.lyricMeta)
  const lyricOffsetMs = usePlayerStore((s) => s.lyricOffsetMs)

  const [keyword, setKeyword] = useState('')
  const [sourceFilter, setSourceFilter] = useState<'all' | LyricSource>('all')
  const [candidates, setCandidates] = useState<LyricCandidate[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [applyingKey, setApplyingKey] = useState<string | null>(null)
  const [rememberForTrack, setRememberForTrack] = useState(false)

  const searchAbortRef = useRef<AbortController | null>(null)
  const defaultQueryRef = useRef('')

  const runSearch = useCallback(
    async (customKeyword: string | undefined, filter: 'all' | LyricSource) => {
      if (!currentTrack) return
      searchAbortRef.current?.abort()
      const controller = new AbortController()
      searchAbortRef.current = controller

      setSearching(true)
      setSearchError(null)

      try {
        const trimmed = customKeyword?.trim()
        const useCustomKeyword = Boolean(trimmed && trimmed !== defaultQueryRef.current)
        const list = await fetchLyricCandidates(currentTrack, {
          keyword: useCustomKeyword ? trimmed : undefined,
          sources: filter === 'all' ? undefined : [filter],
          signal: controller.signal,
        })
        if (controller.signal.aborted) return
        setCandidates(list)
      } catch (err) {
        if (controller.signal.aborted) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        setSearchError('搜索候选歌词失败，请稍后重试')
      } finally {
        if (!controller.signal.aborted) {
          setSearching(false)
        }
      }
    },
    [currentTrack],
  )

  useEffect(() => {
    if (!open || !currentTrack) {
      searchAbortRef.current?.abort()
      return
    }

    const defaultQuery = [currentTrack.title, currentTrack.artist.join(' ')].filter(Boolean).join(' ').trim()
    defaultQueryRef.current = defaultQuery
    setKeyword(defaultQuery)
    setSourceFilter('all')
    setRememberForTrack(lyricMeta.persisted)
    void runSearch(defaultQuery, 'all')

    return () => {
      searchAbortRef.current?.abort()
    }
    // 仅在弹窗打开或当前曲目切换时重新初始化搜索
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, currentTrack?.id])

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    void runSearch(keyword, sourceFilter)
  }

  const handleSourceFilterChange = (next: 'all' | LyricSource) => {
    setSourceFilter(next)
    void runSearch(keyword, next)
  }

  const handleSelectCandidate = async (candidate: LyricCandidate) => {
    if (!currentTrack || applyingKey) return
    const key = `${candidate.source}:${candidate.lyricId}`
    setApplyingKey(key)
    setSearchError(null)
    try {
      const ok = await applyManualLyric(currentTrack, candidate, {
        persist: rememberForTrack,
        offsetMs: 0,
      })
      if (!ok) {
        setSearchError('该候选暂不可用，请尝试其他结果')
      }
    } finally {
      setApplyingKey(null)
    }
  }

  const handleRememberChange = (checked: boolean) => {
    setRememberForTrack(checked)
    if (currentTrack && isLyricSource(lyricMeta.source) && lyricMeta.lyricId) {
      setTrackLyricPersistence(currentTrack, checked)
    }
  }

  const handleOffsetStep = (deltaMs: number) => {
    updateTrackLyricOffset(currentTrack, lyricOffsetMs + deltaMs)
  }

  const handleResetOffset = () => {
    updateTrackLyricOffset(currentTrack, 0)
  }

  const handleResetDefault = async () => {
    if (!currentTrack) return
    setRememberForTrack(false)
    await resetTrackLyric(currentTrack)
  }

  const canResetDefault = lyricMeta.mode === 'manual' || lyricMeta.persisted || lyricOffsetMs !== 0

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="flex max-h-[85vh] flex-col gap-3 p-4 sm:max-w-lg sm:p-5">
        <ResponsiveDialogHeader className="space-y-1 text-left">
          <ResponsiveDialogTitle className="text-base font-semibold">切换歌词源</ResponsiveDialogTitle>
          <ResponsiveDialogDescription className="truncate text-xs">
            {currentTrack
              ? `${currentTrack.title}${currentTrack.artist.length ? ` · ${currentTrack.artist.join(' / ')}` : ''}${
                  currentTrack.duration > 0 ? ` (${formatTime(currentTrack.duration)})` : ''
                }`
              : '仅对当前浏览器生效，不影响房间内其他成员'}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        {/* 搜索栏 */}
        <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="输入歌名或歌手重新搜索歌词..."
              className="h-9 pl-8 text-sm"
            />
          </div>
          <Button type="submit" size="sm" variant="secondary" disabled={searching} className="h-9 shrink-0">
            {searching ? <Loader2 className="size-4 animate-spin" /> : '搜索'}
          </Button>
        </form>

        {/* 来源筛选 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {SOURCE_FILTERS.map((item) => {
            const active = sourceFilter === item.value
            return (
              <Button
                key={item.value}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                onClick={() => handleSourceFilterChange(item.value)}
                className="h-7 rounded-full px-2.5 text-xs"
              >
                {item.label}
              </Button>
            )
          })}
        </div>

        {/* 候选列表 */}
        <ScrollArea className="h-[40vh] min-h-48 pr-2 sm:h-72">
          {searching ? (
            <div className="flex h-44 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-5 animate-spin" />
              <span>正在检索多平台歌词...</span>
            </div>
          ) : searchError ? (
            <div className="flex h-44 flex-col items-center justify-center gap-2 text-center text-sm text-muted-foreground">
              <p>{searchError}</p>
              <Button type="button" size="sm" variant="outline" onClick={() => void runSearch(keyword, sourceFilter)}>
                重试
              </Button>
            </div>
          ) : candidates.length === 0 ? (
            <div className="flex h-44 flex-col items-center justify-center gap-1 text-center text-sm text-muted-foreground">
              <p>未找到可用歌词</p>
              <p className="text-xs opacity-75">可以尝试简化歌名或切换「全部来源」后重试</p>
            </div>
          ) : (
            <div className="space-y-2 pb-1">
              {candidates.map((candidate) => {
                const key = `${candidate.source}:${candidate.lyricId}`
                const isActive = lyricMeta.source === candidate.source && lyricMeta.lyricId === candidate.lyricId
                const isApplying = applyingKey === key
                const diffInfo = currentTrack ? formatDurationDiff(candidate.duration, currentTrack.duration) : null

                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => void handleSelectCandidate(candidate)}
                    disabled={Boolean(applyingKey)}
                    className={cn(
                      'w-full rounded-lg border p-3 text-left transition-colors',
                      isActive
                        ? 'border-primary/70 bg-primary/10'
                        : 'border-border/60 bg-card/40 hover:border-border hover:bg-accent/40',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={isActive ? 'default' : 'secondary'} className="px-1.5 py-0 text-[11px]">
                            {LYRIC_SOURCE_LABELS[candidate.source]}
                          </Badge>
                          <span className="truncate text-sm font-medium">{candidate.title}</span>
                          {candidate.hasWordByWord && (
                            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                              逐词
                            </Badge>
                          )}
                          {candidate.hasTranslation && (
                            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                              翻译
                            </Badge>
                          )}
                          {!candidate.hasSynced && (
                            <Badge variant="outline" className="px-1.5 py-0 text-[10px] text-muted-foreground">
                              纯文本
                            </Badge>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                          <span className="truncate">
                            {candidate.artist.length > 0 ? candidate.artist.join(' / ') : '未知歌手'}
                          </span>
                          {candidate.album && <span className="truncate opacity-75">· {candidate.album}</span>}
                          {candidate.duration > 0 && (
                            <span className="shrink-0 tabular-nums">{formatTime(candidate.duration)}</span>
                          )}
                          {diffInfo && (
                            <span
                              className={cn(
                                'shrink-0 tabular-nums',
                                diffInfo.warn ? 'text-amber-500' : 'text-emerald-500/90',
                              )}
                            >
                              {diffInfo.text}
                            </span>
                          )}
                        </div>

                        {candidate.previewLines.length > 0 && (
                          <div className="space-y-0.5 pt-0.5 text-xs text-muted-foreground/85">
                            {candidate.previewLines.slice(0, 2).map((line, idx) => (
                              <p key={idx} className="truncate">
                                {line}
                              </p>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex size-6 shrink-0 items-center justify-center pt-0.5">
                        {isApplying ? (
                          <Loader2 className="size-4 animate-spin text-primary" />
                        ) : isActive ? (
                          <Check className="size-4 text-primary" />
                        ) : null}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </ScrollArea>

        <Separator />

        {/* 时间轴微调 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <p className="text-xs font-medium">时间轴微调</p>
            <p className="text-[11px] text-muted-foreground">提前 (+) 或延后 (-) 歌词显示，仅本地生效</p>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => handleOffsetStep(-OFFSET_STEP_MS)}
              className="h-8 px-2 text-xs"
              aria-label="延后 0.5 秒"
            >
              <Minus className="mr-0.5 size-3.5" />
              0.5s
            </Button>
            <button
              type="button"
              onClick={handleResetOffset}
              disabled={lyricOffsetMs === 0}
              title={lyricOffsetMs !== 0 ? '点击归零' : undefined}
              className={cn(
                'min-w-14 rounded-md border px-2 py-1 text-center text-xs font-medium tabular-nums transition-colors',
                lyricOffsetMs !== 0
                  ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/20'
                  : 'border-border/60 text-muted-foreground',
              )}
            >
              {formatOffsetLabel(lyricOffsetMs)}
            </button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => handleOffsetStep(OFFSET_STEP_MS)}
              className="h-8 px-2 text-xs"
              aria-label="提前 0.5 秒"
            >
              <Plus className="mr-0.5 size-3.5" />
              0.5s
            </Button>
          </div>
        </div>

        {/* 记住设置 & 恢复默认 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <Switch checked={rememberForTrack} onCheckedChange={handleRememberChange} />
            <span>记住这首歌的歌词设置（仅本地）</span>
          </label>
          {canResetDefault && (
            <Button type="button" size="sm" variant="ghost" onClick={() => void handleResetDefault()} className="h-7 px-2 text-xs">
              <RotateCcw className="mr-1 size-3.5" />
              恢复默认
            </Button>
          )}
        </div>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
