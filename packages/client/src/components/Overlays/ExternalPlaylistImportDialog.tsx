import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { emitInChunks } from '@/lib/batchQueueAdd'
import { dedupeRefs, restoreSnapshotToRoom } from '@/lib/defaultQueueArchive'
import {
  mapWithConcurrency,
  matchExternalPlaylistTrack,
  matchExternalPlaylistTracksBatch,
  parseExternalPlaylist,
} from '@/lib/externalPlaylist'
import { formatDuration } from '@/lib/format'
import { PLATFORM_ACTIVE, PLATFORM_SHORT_LABELS, PLATFORM_TEXT } from '@/lib/platform'
import { cn, toQueueTrackInput } from '@/lib/utils'
import { AbilityContext } from '@/providers/AbilityProvider'
import { useSocketContext } from '@/providers/SocketProvider'
import { useRoomStore } from '@/stores/roomStore'
import { EVENTS, LIMITS } from '@music-together/shared'
import type {
  DefaultQueueTrackRef,
  ExternalPlaylistResult,
  ExternalPlaylistTrack,
  ExternalTrackMatchConfidence,
  ExternalTrackMatchResult,
  MusicSource,
  Track,
} from '@music-together/shared'
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  CircleCheck,
  Link2,
  ListMusic,
  ListPlus,
  Loader2,
  Music2,
  RefreshCw,
  Search,
  TriangleAlert,
} from 'lucide-react'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'

type PresetId = 'netease' | 'tencent' | 'kugou' | 'youtube'

interface SourcePreset {
  id: PresetId
  label: string
  sources: readonly MusicSource[]
}

/** 音源优先级预设：每种预设都是四个在线音源的完整排序 */
const SOURCE_PRESETS: readonly SourcePreset[] = [
  { id: 'netease', label: '网易云优先', sources: ['netease', 'tencent', 'kugou', 'youtube'] },
  { id: 'tencent', label: 'QQ 优先', sources: ['tencent', 'netease', 'kugou', 'youtube'] },
  { id: 'kugou', label: '酷狗优先', sources: ['kugou', 'netease', 'tencent', 'youtube'] },
  { id: 'youtube', label: 'YouTube 优先', sources: ['youtube', 'netease', 'tencent', 'kugou'] },
]
const DEFAULT_PRESET_ID: PresetId = 'netease'
/** 单次批量匹配曲目数：低于服务端上限 10，兼顾进度刷新与避免触碰限流 */
const BATCH_MATCH_SIZE = 5

function getPresetSources(id: PresetId): readonly MusicSource[] {
  return SOURCE_PRESETS.find((preset) => preset.id === id)?.sources ?? SOURCE_PRESETS[0].sources
}

type ParsePhase = 'idle' | 'parsing' | 'error' | 'ready'

type RowStatus = 'pending' | 'matching' | 'done' | 'error'

/** 单首外部曲目的匹配状态；selected 是当前采用的音源曲目（默认推荐或用户改选的候选） */
interface MatchRow {
  status: RowStatus
  result: ExternalTrackMatchResult | null
  error: string | null
  selected: Track | null
  checked: boolean
  expanded: boolean
}

function createPendingRows(tracks: readonly ExternalPlaylistTrack[]): MatchRow[] {
  return tracks.map(() => ({
    status: 'pending',
    result: null,
    error: null,
    selected: null,
    checked: false,
    expanded: false,
  }))
}

function patchRow(rows: MatchRow[], index: number, patch: Partial<MatchRow>): MatchRow[] {
  return rows.map((row, i) => (i === index ? { ...row, ...patch } : row))
}

function patchRows(rows: MatchRow[], updates: ReadonlyMap<number, Partial<MatchRow>>): MatchRow[] {
  if (updates.size === 0) return rows
  return rows.map((row, i) => {
    const patch = updates.get(i)
    return patch ? { ...row, ...patch } : row
  })
}

/** 匹配成功后的行状态：精准/模糊默认勾选，未匹配不勾选 */
function donePatch(result: ExternalTrackMatchResult): Partial<MatchRow> {
  return {
    status: 'done',
    result,
    error: null,
    selected: result.track,
    checked: result.track !== null && result.confidence !== 'unmatched',
    expanded: false,
  }
}

function errorPatch(error: unknown): Partial<MatchRow> {
  return {
    status: 'error',
    result: null,
    error: errorMessage(error, '匹配失败，请重试'),
    selected: null,
    checked: false,
    expanded: false,
  }
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return fallback
}

function sourceLabel(source: Track['source']): string {
  return source === 'local' ? '本地' : PLATFORM_SHORT_LABELS[source]
}

/** 收集已勾选且已选定曲目的行，按 id 与 source:sourceId 双重去重并保持歌单顺序 */
function collectSelectedTracks(rows: readonly MatchRow[]): Track[] {
  const seenIds = new Set<string>()
  const seenKeys = new Set<string>()
  const tracks: Track[] = []
  for (const row of rows) {
    if (!row.checked || !row.selected) continue
    const track = row.selected
    const key = `${track.source}:${track.sourceId}`
    if (seenIds.has(track.id) || seenKeys.has(key)) continue
    seenIds.add(track.id)
    seenKeys.add(key)
    tracks.push(track)
  }
  return tracks
}

function ConfidenceBadge({ confidence }: { confidence: ExternalTrackMatchConfidence }) {
  if (confidence === 'exact') {
    return (
      <Badge variant="outline" className="gap-1 border-emerald-500/30 bg-emerald-500/10 text-emerald-600">
        <CircleCheck className="h-3 w-3" />
        精准匹配
      </Badge>
    )
  }
  if (confidence === 'fuzzy') {
    return (
      <Badge variant="outline" className="gap-1 border-amber-500/40 bg-amber-500/15 text-amber-600">
        <TriangleAlert className="h-3 w-3" />
        模糊匹配
      </Badge>
    )
  }
  return (
    <Badge variant="outline" className="text-muted-foreground gap-1">
      <CircleAlert className="h-3 w-3" />
      未匹配
    </Badge>
  )
}

export interface ExternalPlaylistImportPanelProps {
  /** 面板是否处于激活生命周期；变为 false 时中止请求并重置状态 */
  active: boolean
  initialUrl?: string
  onImported?: () => void
  onSearchTrack?: (query: string, preferredSource: MusicSource) => void
}

export interface ExternalPlaylistImportDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialUrl?: string
  onSearchTrack?: (query: string, preferredSource: MusicSource) => void
}

export function ExternalPlaylistImportPanel({
  active,
  initialUrl,
  onImported,
  onSearchTrack,
}: ExternalPlaylistImportPanelProps) {
  const [urlInput, setUrlInput] = useState('')
  const [parsePhase, setParsePhase] = useState<ParsePhase>('idle')
  const [parseError, setParseError] = useState<string | null>(null)
  const [playlist, setPlaylist] = useState<ExternalPlaylistResult | null>(null)
  const [rows, setRows] = useState<MatchRow[]>([])
  const [presetId, setPresetId] = useState<PresetId>(DEFAULT_PRESET_ID)
  const [importingQueue, setImportingQueue] = useState(false)
  const [importingDefault, setImportingDefault] = useState(false)

  const parseControllerRef = useRef<AbortController | null>(null)
  const parseTokenRef = useRef(0)
  const matchControllerRef = useRef<AbortController | null>(null)
  const matchRunIdRef = useRef(0)
  const retryControllersRef = useRef<Map<number, AbortController>>(new Map())

  const { socket } = useSocketContext()
  const ability = useContext(AbilityContext)
  const canAddToDefault = ability.can('add', 'DefaultQueue')

  const preferredSources = getPresetSources(presetId)
  const parsing = parsePhase === 'parsing'

  const abortRetries = useCallback(() => {
    for (const controller of retryControllersRef.current.values()) controller.abort()
    retryControllersRef.current.clear()
  }, [])

  const abortActiveRequests = useCallback(() => {
    parseControllerRef.current?.abort()
    parseControllerRef.current = null
    matchControllerRef.current?.abort()
    matchControllerRef.current = null
    abortRetries()
  }, [abortRetries])

  const startParse = useCallback(
    (rawUrl: string) => {
      const trimmed = rawUrl.trim()
      if (!trimmed) {
        abortActiveRequests()
        parseTokenRef.current += 1
        matchRunIdRef.current += 1
        const message = '请输入 Spotify 或 Apple Music 歌单或专辑链接'
        setParsePhase('error')
        setParseError(message)
        setPlaylist(null)
        setRows([])
        toast.error(message)
        return
      }

      // 重新解析：中止旧的解析/匹配/重试，并清空上一份歌单的状态
      abortActiveRequests()
      const controller = new AbortController()
      parseControllerRef.current = controller
      const token = ++parseTokenRef.current
      matchRunIdRef.current += 1
      setParsePhase('parsing')
      setParseError(null)
      setPlaylist(null)
      setRows([])

      void (async () => {
        try {
          const result = await parseExternalPlaylist(trimmed, controller.signal)
          if (controller.signal.aborted || parseTokenRef.current !== token) return
          setPlaylist(result)
          setRows(createPendingRows(result.tracks))
          setParsePhase('ready')
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted || parseTokenRef.current !== token) return
          const message = errorMessage(error, '歌单解析失败，请稍后重试')
          setParsePhase('error')
          setParseError(message)
          toast.error(message)
        } finally {
          if (parseControllerRef.current === controller) parseControllerRef.current = null
        }
      })()
    },
    [abortActiveRequests],
  )

  // 关闭或卸载时中止全部请求并重置
  useEffect(() => {
    if (!active) {
      abortActiveRequests()
      parseTokenRef.current += 1
      matchRunIdRef.current += 1
      setUrlInput('')
      setParsePhase('idle')
      setParseError(null)
      setPlaylist(null)
      setRows([])
      setPresetId(DEFAULT_PRESET_ID)
      setImportingQueue(false)
      setImportingDefault(false)
      return
    }
    return () => {
      abortActiveRequests()
    }
  }, [active, abortActiveRequests])

  // 激活且带初始链接时自动解析（支持已打开状态下再次粘贴新链接）
  useEffect(() => {
    if (!active) return
    const url = initialUrl?.trim()
    if (!url) return
    setUrlInput(url)
    startParse(url)
  }, [active, initialUrl, startParse])

  // 受控批量并发匹配：歌单就绪后自动开始；切换音源优先级时从头重跑
  useEffect(() => {
    if (!active || !playlist) return
    const controller = new AbortController()
    matchControllerRef.current = controller
    const runId = ++matchRunIdRef.current
    abortRetries()
    setRows(createPendingRows(playlist.tracks))

    const chunks: Array<{ indices: number[]; tracks: ExternalPlaylistTrack[] }> = []
    for (let start = 0; start < playlist.tracks.length; start += BATCH_MATCH_SIZE) {
      const tracks = playlist.tracks.slice(start, start + BATCH_MATCH_SIZE)
      const indices = tracks.map((_, offset) => start + offset)
      chunks.push({ indices, tracks })
    }

    void (async () => {
      try {
        await mapWithConcurrency(
          chunks,
          async (chunk) => {
            if (controller.signal.aborted || matchRunIdRef.current !== runId) return
            const matchingUpdates = new Map<number, Partial<MatchRow>>()
            for (const index of chunk.indices) {
              matchingUpdates.set(index, { status: 'matching', error: null })
            }
            setRows((prev) => patchRows(prev, matchingUpdates))
            try {
              const results = await matchExternalPlaylistTracksBatch(chunk.tracks, preferredSources, controller.signal)
              if (controller.signal.aborted || matchRunIdRef.current !== runId) return
              const doneUpdates = new Map<number, Partial<MatchRow>>()
              chunk.indices.forEach((index, offset) => {
                const result = results[offset]
                doneUpdates.set(index, result ? donePatch(result) : errorPatch(new Error('匹配结果缺失，请重试')))
              })
              setRows((prev) => patchRows(prev, doneUpdates))
            } catch (error) {
              if (controller.signal.aborted || matchRunIdRef.current !== runId) {
                if (isAbortError(error)) throw error
                return
              }
              const errPatch = errorPatch(error)
              const errUpdates = new Map<number, Partial<MatchRow>>()
              for (const index of chunk.indices) {
                errUpdates.set(index, errPatch)
              }
              setRows((prev) => patchRows(prev, errUpdates))
            }
          },
          { concurrency: 2, signal: controller.signal },
        )
      } catch (error) {
        // 取消导致的拒绝静默忽略；其余异常只提示一次，不覆盖各行状态
        if (isAbortError(error) || controller.signal.aborted) return
        toast.error(`匹配中断：${errorMessage(error, '未知错误')}`)
      }
    })()

    return () => {
      controller.abort()
      abortRetries()
      if (matchControllerRef.current === controller) matchControllerRef.current = null
    }
  }, [active, playlist, preferredSources, abortRetries])

  const handleRetryRow = (index: number) => {
    if (!playlist) return
    const externalTrack = playlist.tracks[index]
    if (!externalTrack) return

    retryControllersRef.current.get(index)?.abort()
    const controller = new AbortController()
    retryControllersRef.current.set(index, controller)
    const runId = matchRunIdRef.current
    setRows((prev) =>
      patchRow(prev, index, {
        status: 'matching',
        error: null,
        result: null,
        selected: null,
        checked: false,
        expanded: false,
      }),
    )

    void (async () => {
      try {
        const result = await matchExternalPlaylistTrack(externalTrack, preferredSources, controller.signal)
        if (controller.signal.aborted || matchRunIdRef.current !== runId) return
        setRows((prev) => patchRow(prev, index, donePatch(result)))
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted || matchRunIdRef.current !== runId) return
        setRows((prev) => patchRow(prev, index, errorPatch(error)))
      } finally {
        if (retryControllersRef.current.get(index) === controller) retryControllersRef.current.delete(index)
      }
    })()
  }

  const handleGoSearch = (external: ExternalPlaylistTrack) => {
    const query = `${external.title} ${external.artist[0] ?? ''}`.trim()
    onSearchTrack?.(query, preferredSources[0] ?? 'netease')
  }

  const handleToggleChecked = (index: number, checked: boolean) => {
    setRows((prev) => patchRow(prev, index, { checked }))
  }

  const handleToggleExpanded = (index: number) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, expanded: !row.expanded } : row)))
  }

  const handleSelectCandidate = (index: number, candidate: Track) => {
    setRows((prev) => patchRow(prev, index, { selected: candidate, checked: true }))
  }

  const selectedTracks = useMemo(() => collectSelectedTracks(rows), [rows])
  const totalCount = rows.length
  const finishedCount = rows.reduce(
    (count, row) => count + (row.status === 'done' || row.status === 'error' ? 1 : 0),
    0,
  )
  const progressPercent = totalCount === 0 ? 0 : Math.round((finishedCount / totalCount) * 100)

  const handleImportToQueue = async () => {
    if (importingQueue || importingDefault) return
    if (selectedTracks.length === 0) {
      toast.error('请先勾选要导入的歌曲')
      return
    }
    const room = useRoomStore.getState().room
    const currentQueueLength = room?.queue.length ?? 0
    const maxQueueSize = room?.maxQueueSize ?? LIMITS.QUEUE_MAX_SIZE_DEFAULT
    const remaining = Math.max(0, maxQueueSize - currentQueueLength)
    if (remaining === 0) {
      toast.error(`当前播放队列已满（上限 ${maxQueueSize} 首）`)
      return
    }
    const toImport = selectedTracks.slice(0, remaining)
    const dropped = selectedTracks.length - toImport.length

    setImportingQueue(true)
    try {
      const playlistName = playlist?.name
      await emitInChunks(toImport, (chunk, index) => {
        socket.emit(EVENTS.QUEUE_ADD_BATCH, {
          tracks: chunk.map(toQueueTrackInput),
          ...(index === 0 && playlistName ? { playlistName } : {}),
        })
      })
      if (dropped > 0) {
        toast.warning(`已导入 ${toImport.length} 首歌曲到当前队列，${dropped} 首超出队列容量（上限 ${maxQueueSize} 首）`)
      } else {
        toast.success(`已导入 ${toImport.length} 首歌曲到当前队列`)
      }
      onImported?.()
    } catch (error) {
      toast.error(`导入当前队列失败：${errorMessage(error, '未知错误')}`)
    } finally {
      setImportingQueue(false)
    }
  }

  const handleAddToDefault = async () => {
    if (!canAddToDefault || importingDefault || importingQueue) return
    if (selectedTracks.length === 0) {
      toast.error('请先勾选要加入的歌曲')
      return
    }
    const refs: DefaultQueueTrackRef[] = []
    for (const track of selectedTracks) {
      if (track.source === 'local') continue
      refs.push({
        id: track.id,
        source: track.source,
        sourceId: track.sourceId,
        title: track.title,
        artist: [...track.artist],
        ...(track.mediaMid ? { mediaMid: track.mediaMid } : {}),
      })
    }
    const { unique, duplicates } = dedupeRefs(refs)
    if (unique.length === 0) {
      toast.error('所选歌曲中没有可加入默认播放列表的在线歌曲')
      return
    }

    setImportingDefault(true)
    try {
      const currentRefs = useRoomStore.getState().room?.defaultQueue ?? []
      const result = await restoreSnapshotToRoom({ socket, tracks: unique, currentRefs })
      const skipped = duplicates + result.skippedDuplicates
      const parts = [`已加入默认播放列表 ${result.queued} 首`]
      if (skipped > 0) parts.push(`跳过重复 ${skipped} 首`)
      if (result.truncated > 0) parts.push(`${result.truncated} 首超出默认播放列表容量`)
      if (result.queued === 0) {
        toast.info(parts.join('，'))
      } else {
        toast.success(parts.join('，'))
      }
      onImported?.()
    } catch (error) {
      toast.error(`加入默认播放列表失败：${errorMessage(error, '未知错误')}`)
    } finally {
      setImportingDefault(false)
    }
  }

  const renderRowActions = (index: number, external: ExternalPlaylistTrack) => (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-9 gap-1.5 px-2.5 text-xs sm:h-8"
        onClick={() => handleRetryRow(index)}
        aria-label={`重试匹配：${external.title}`}
      >
        <RefreshCw className="h-4 w-4" />
        重试
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-9 gap-1.5 px-2.5 text-xs sm:h-8"
        onClick={() => handleGoSearch(external)}
        aria-label={`去搜索：${external.title}`}
      >
        <Search className="h-4 w-4" />
        去搜索
      </Button>
    </div>
  )

  const trackCountText = playlist
    ? playlist.truncated
      ? `共 ${playlist.trackCount} 首，仅导入前 ${playlist.tracks.length} 首`
      : `共 ${playlist.trackCount} 首`
    : ''

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
        <form
          className="flex shrink-0 flex-col gap-2 sm:flex-row"
          onSubmit={(event) => {
            event.preventDefault()
            startParse(urlInput)
          }}
        >
          <Input
            value={urlInput}
            onChange={(event) => setUrlInput(event.target.value)}
            placeholder="粘贴 Spotify 或 Apple Music 歌单 / 专辑链接"
            aria-label="其它平台歌单链接"
            className="h-10 flex-1 text-sm sm:h-9"
            disabled={parsing}
            autoComplete="off"
            inputMode="url"
            spellCheck={false}
          />
          <Button type="submit" disabled={parsing} className="h-10 shrink-0 sm:h-9" aria-label="解析歌单链接">
            {parsing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Link2 className="h-4 w-4" />}
            {parsing ? '解析中…' : '解析'}
          </Button>
        </form>

          {parsePhase === 'error' && parseError && (
            <div
              role="alert"
              className="border-destructive/30 bg-destructive/10 text-destructive flex shrink-0 items-start gap-2 rounded-md border px-3 py-2 text-xs sm:text-sm"
            >
              <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{parseError}</span>
            </div>
          )}

          {playlist && (
            <section
              aria-label="歌单信息"
              className="bg-muted/30 flex shrink-0 items-start gap-3 rounded-lg border p-2.5 sm:p-3"
            >
              {playlist.cover ? (
                <img
                  src={playlist.cover}
                  alt={playlist.name}
                  className="h-16 w-16 shrink-0 rounded-md object-cover sm:h-20 sm:w-20"
                  loading="lazy"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <div className="bg-muted flex h-16 w-16 shrink-0 items-center justify-center rounded-md sm:h-20 sm:w-20">
                  <ListMusic className="text-muted-foreground h-6 w-6" />
                </div>
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <h3 className="truncate text-sm font-semibold sm:text-base" title={playlist.name}>
                  {playlist.name}
                </h3>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge
                    variant="outline"
                    className={cn(
                      playlist.provider === 'spotify'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600'
                        : 'border-rose-500/30 bg-rose-500/10 text-rose-600',
                    )}
                  >
                    {playlist.provider === 'spotify' ? 'Spotify' : 'Apple Music'}
                  </Badge>
                  <Badge variant="secondary">{playlist.kind === 'album' ? '专辑' : '歌单'}</Badge>
                  <span
                    className={cn(
                      'text-xs',
                      playlist.truncated ? 'font-medium text-amber-600' : 'text-muted-foreground',
                    )}
                  >
                    {trackCountText}
                  </span>
                </div>
                {playlist.creator && (
                  <p className="text-muted-foreground truncate text-xs" title={playlist.creator}>
                    创建者：{playlist.creator}
                  </p>
                )}
              </div>
            </section>
          )}

          <section className="shrink-0 space-y-1.5" aria-label="音源优先级">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground text-xs font-medium">音源优先级</span>
              {playlist && (
                <span className="text-muted-foreground hidden text-[11px] sm:inline">切换后将按新顺序重新匹配</span>
              )}
            </div>
            <div role="group" aria-label="选择音源优先级" className="flex flex-wrap gap-1.5">
              {SOURCE_PRESETS.map((preset) => {
                const active = preset.id === presetId
                const lead = preset.sources[0] ?? 'netease'
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setPresetId(preset.id)}
                    className={cn(
                      'inline-flex h-9 items-center rounded-full border px-3.5 text-xs font-medium transition-colors sm:h-8 sm:px-3',
                      active
                        ? cn(PLATFORM_ACTIVE[lead], PLATFORM_TEXT[lead], 'border-transparent')
                        : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground',
                    )}
                  >
                    {preset.label}
                  </button>
                )
              })}
            </div>
            <p className="text-muted-foreground text-[11px]">
              当前顺序：{preferredSources.map((source) => PLATFORM_SHORT_LABELS[source]).join(' → ')}
            </p>
          </section>

          {playlist && (
            <section className="shrink-0 space-y-1.5" aria-label="匹配进度">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground font-medium">
                  匹配进度 {finishedCount} / {totalCount}
                </span>
                <span className="text-muted-foreground tabular-nums">{progressPercent}%</span>
              </div>
              <div
                role="progressbar"
                aria-label="匹配进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPercent}
                className="bg-muted h-2 w-full overflow-hidden rounded-full"
              >
                <div
                  className="bg-primary h-full rounded-full transition-[width] duration-300 ease-out"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </section>
          )}

          {playlist ? (
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg border">
              {rows.length === 0 ? (
                <div className="text-muted-foreground flex h-32 flex-col items-center justify-center gap-2">
                  <Music2 className="h-6 w-6" />
                  <span className="text-sm">该歌单暂无可导入的曲目</span>
                </div>
              ) : (
                <ul className="divide-y" aria-label="外部歌单曲目">
                  {rows.map((row, index) => {
                    const external = playlist.tracks[index]
                    if (!external) return null
                    const result = row.result
                    const candidates = result ? result.candidates.slice(0, 3) : []
                    const isFuzzy = row.status === 'done' && result?.confidence === 'fuzzy'
                    const isUnmatched = row.status === 'done' && result?.confidence === 'unmatched'
                    const recommended = result?.track ?? null
                    return (
                      <li
                        key={`${index}:${external.title}:${external.artist.join(',')}`}
                        className={cn(
                          'px-3 py-3 transition-colors sm:px-4',
                          row.status === 'matching' && 'bg-muted/20',
                        )}
                      >
                        <div className="flex items-start gap-2 sm:gap-3">
                          <span className="text-muted-foreground mt-0.5 w-5 shrink-0 text-right text-xs tabular-nums">
                            {index + 1}
                          </span>
                          <div className="min-w-0 flex-1 space-y-2">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <p className="text-sm font-medium break-words">{external.title}</p>
                                <p className="text-muted-foreground truncate text-xs">
                                  {external.artist.join(' / ')}
                                  {external.album ? ` · ${external.album}` : ''}
                                </p>
                              </div>
                              <span className="text-muted-foreground mt-0.5 shrink-0 text-xs tabular-nums">
                                {formatDuration(external.duration)}
                              </span>
                            </div>

                            {(row.status === 'pending' || row.status === 'matching') && (
                              <div className="text-muted-foreground flex items-center gap-2 text-xs" role="status">
                                {row.status === 'matching' ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <span className="bg-muted-foreground/40 h-1.5 w-1.5 rounded-full" />
                                )}
                                {row.status === 'matching' ? '匹配中…' : '等待匹配'}
                              </div>
                            )}

                            {row.status === 'error' && (
                              <div className="border-destructive/30 bg-destructive/10 space-y-2 rounded-md border px-2.5 py-2">
                                <p className="text-destructive flex items-start gap-1.5 text-xs break-words">
                                  <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" />
                                  <span className="min-w-0 flex-1">匹配失败：{row.error ?? '请稍后重试'}</span>
                                </p>
                                {renderRowActions(index, external)}
                              </div>
                            )}

                            {row.status === 'done' && result && (
                              <div className="space-y-1.5">
                                <div
                                  className={cn(
                                    'flex items-start gap-2 rounded-md border px-2.5 py-2',
                                    isFuzzy ? 'border-amber-500/40 bg-amber-500/5' : 'bg-muted/40 border-transparent',
                                  )}
                                >
                                  <input
                                    type="checkbox"
                                    checked={row.checked}
                                    disabled={!row.selected}
                                    onChange={(event) => handleToggleChecked(index, event.target.checked)}
                                    aria-label={`选择匹配结果：${external.title}`}
                                    className="accent-primary mt-0.5 h-4 w-4 shrink-0 cursor-pointer disabled:cursor-not-allowed"
                                  />
                                  <div className="min-w-0 flex-1 space-y-0.5">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {row.selected ? (
                                        <p className="min-w-0 truncate text-sm font-medium">{row.selected.title}</p>
                                      ) : (
                                        <p className="text-muted-foreground text-sm">未找到匹配歌曲</p>
                                      )}
                                      <ConfidenceBadge confidence={result.confidence} />
                                    </div>
                                    {row.selected ? (
                                      <p className="text-muted-foreground truncate text-xs">
                                        {row.selected.artist.join(' / ')}
                                      </p>
                                    ) : (
                                      <p className="text-muted-foreground text-xs">
                                        {candidates.length > 0
                                          ? '可展开候选手动选择，或重试 / 去搜索'
                                          : '可重试或去搜索'}
                                      </p>
                                    )}
                                    {isFuzzy && (
                                      <p className="flex items-center gap-1 text-xs font-medium text-amber-600">
                                        <TriangleAlert className="h-3.5 w-3.5 shrink-0" />
                                        模糊匹配，请核对歌名与歌手后再导入
                                      </p>
                                    )}
                                  </div>
                                  {candidates.length > 0 && (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      className="text-muted-foreground hover:text-foreground h-9 shrink-0 gap-1 px-2 text-xs sm:h-8"
                                      onClick={() => handleToggleExpanded(index)}
                                      aria-expanded={row.expanded}
                                      aria-label={`${row.expanded ? '收起' : '展开'}候选：${external.title}`}
                                    >
                                      {row.expanded ? (
                                        <ChevronUp className="h-4 w-4" />
                                      ) : (
                                        <ChevronDown className="h-4 w-4" />
                                      )}
                                      <span>{row.expanded ? '收起' : `候选 ${candidates.length}`}</span>
                                    </Button>
                                  )}
                                </div>

                                {row.expanded && candidates.length > 0 && (
                                  <ul
                                    className="space-y-1 rounded-md border border-dashed p-1.5"
                                    aria-label={`候选匹配：${external.title}`}
                                  >
                                    {candidates.map((candidate, candidateIndex) => {
                                      const isSelected =
                                        row.selected !== null &&
                                        row.selected.id === candidate.id &&
                                        row.selected.source === candidate.source
                                      const isRecommended =
                                        recommended !== null &&
                                        candidate.id === recommended.id &&
                                        candidate.source === recommended.source
                                      const showScore = candidateIndex === 0 || isRecommended
                                      return (
                                        <li key={`${candidate.source}:${candidate.sourceId}:${candidateIndex}`}>
                                          <button
                                            type="button"
                                            onClick={() => handleSelectCandidate(index, candidate)}
                                            aria-pressed={isSelected}
                                            className={cn(
                                              'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors',
                                              isSelected ? 'bg-primary/10 ring-primary/30 ring-1' : 'hover:bg-accent',
                                            )}
                                          >
                                            <div className="min-w-0 flex-1">
                                              <p className="truncate text-xs font-medium sm:text-sm">
                                                {candidate.title}
                                              </p>
                                              <p className="text-muted-foreground truncate text-[11px] sm:text-xs">
                                                {candidate.artist.join(' / ')}
                                              </p>
                                            </div>
                                            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                              {sourceLabel(candidate.source)}
                                            </Badge>
                                            {showScore && (
                                              <span className="text-muted-foreground shrink-0 text-[11px] tabular-nums">
                                                {Math.round(result.score * 100)}%
                                              </span>
                                            )}
                                            {isRecommended && (
                                              <Badge variant="default" className="gap-0.5 px-1.5 py-0 text-[10px]">
                                                <Check className="h-3 w-3" />
                                                推荐
                                              </Badge>
                                            )}
                                            {isSelected && !isRecommended && (
                                              <Badge variant="secondary" className="gap-0.5 px-1.5 py-0 text-[10px]">
                                                <Check className="h-3 w-3" />
                                                已选
                                              </Badge>
                                            )}
                                          </button>
                                        </li>
                                      )
                                    })}
                                  </ul>
                                )}

                                {isUnmatched && renderRowActions(index, external)}
                              </div>
                            )}
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          ) : (
            <div className="text-muted-foreground flex min-h-32 flex-1 flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 text-center">
              {parsing ? (
                <>
                  <Loader2 className="h-6 w-6 animate-spin" />
                  <p className="text-sm">正在解析链接，请稍候…</p>
                </>
              ) : parsePhase === 'error' ? (
                <>
                  <CircleAlert className="h-6 w-6" />
                  <p className="text-sm">请修正链接后重新解析</p>
                </>
              ) : (
                <>
                  <Link2 className="h-6 w-6" />
                  <p className="text-sm">支持 Spotify / Apple Music 的公开歌单与专辑链接</p>
                  <p className="text-xs">解析成功后会自动按所选音源优先级匹配可播放歌曲</p>
                </>
              )}
            </div>
          )}
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-muted-foreground text-sm">
          已选 <span className="text-foreground font-semibold">{selectedTracks.length}</span> 首
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Button
            type="button"
            className="h-10 w-full sm:h-9 sm:w-auto"
            disabled={selectedTracks.length === 0 || importingQueue || importingDefault}
            onClick={() => void handleImportToQueue()}
            aria-label="导入到当前队列"
          >
            {importingQueue ? <Loader2 className="h-4 w-4 animate-spin" /> : <ListPlus className="h-4 w-4" />}
            {importingQueue ? '导入中…' : '导入到当前队列'}
          </Button>
          {canAddToDefault && (
            <Button
              type="button"
              variant="outline"
              className="h-10 w-full sm:h-9 sm:w-auto"
              disabled={selectedTracks.length === 0 || importingQueue || importingDefault}
              onClick={() => void handleAddToDefault()}
              aria-label="加入默认播放列表"
            >
              {importingDefault ? <Loader2 className="h-4 w-4 animate-spin" /> : <BookmarkPlus className="h-4 w-4" />}
              {importingDefault ? '加入中…' : '加入默认播放列表'}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

export function ExternalPlaylistImportDialog({
  open,
  onOpenChange,
  initialUrl,
  onSearchTrack,
}: ExternalPlaylistImportDialogProps) {
  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="flex h-[90vh] flex-col gap-0 overflow-hidden p-0 sm:h-auto sm:max-h-[85vh] sm:max-w-3xl">
        <ResponsiveDialogHeader className="shrink-0 gap-1 border-b px-4 py-3 pr-12 text-left sm:gap-1.5 sm:px-6 sm:py-4 sm:pr-14">
          <ResponsiveDialogTitle className="flex items-center gap-2 text-base sm:text-lg">
            <Link2 className="text-primary h-5 w-5 shrink-0" />
            导入其它平台歌单
          </ResponsiveDialogTitle>
          <p className="text-muted-foreground text-xs sm:text-sm">
            粘贴 Spotify 或 Apple Music 的歌单 / 专辑链接，自动匹配可播放歌曲后导入。
          </p>
        </ResponsiveDialogHeader>

        <ResponsiveDialogBody className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-3 sm:px-6 sm:py-4">
          <ExternalPlaylistImportPanel
            active={open}
            initialUrl={initialUrl}
            onImported={() => onOpenChange(false)}
            onSearchTrack={
              onSearchTrack
                ? (query, preferredSource) => {
                    onSearchTrack(query, preferredSource)
                    onOpenChange(false)
                  }
                : undefined
            }
          />
        </ResponsiveDialogBody>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
