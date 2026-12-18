import { MarqueeText } from '@/components/ui/marquee-text'
import { cn, getSourceUrl, getTrackCoverUrl } from '@/lib/utils'
import { usePlayerStore } from '@/stores/playerStore'
import { Disc3, ExternalLink } from 'lucide-react'
import { motion } from 'motion/react'
import { useEffect, useState } from 'react'
import { LAYOUT_TRANSITION, SPRING } from './constants'

interface NowPlayingProps {
  /** Compact mode: small cover + song info in a single row (lyric view top bar) */
  compact?: boolean
  /** Called when the cover art is tapped (toggle lyric view) */
  onCoverClick?: () => void
}

export function NowPlaying({ compact = false, onCoverClick }: NowPlayingProps) {
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  const [failedCoverKey, setFailedCoverKey] = useState<string | null>(null)
  const coverUrl = currentTrack ? getTrackCoverUrl(currentTrack) : undefined
  const coverKey = currentTrack && coverUrl ? `${currentTrack.id}:${coverUrl}` : null
  const sourceUrl = currentTrack ? getSourceUrl(currentTrack) : null

  // Skip layoutId on first frame to prevent unwanted entry animation
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const frameId = requestAnimationFrame(() => setReady(true))
    return () => cancelAnimationFrame(frameId)
  }, [])
  const layoutId = ready ? 'cover-art' : undefined

  const showCover = Boolean(coverUrl && failedCoverKey !== coverKey)

  const coverContent = showCover ? (
    <img
      src={coverUrl}
      alt={currentTrack?.title ?? ''}
      className="h-full w-full object-cover"
      onError={() => setFailedCoverKey(coverKey)}
    />
  ) : (
    <div className="flex h-full w-full items-center justify-center bg-stage/10">
      <Disc3 className={cn('text-stage/25', compact ? 'h-6 w-6' : 'h-1/3 w-1/3')} />
    </div>
  )

  // ---------------------------------------------------------------------------
  // Compact mode: small cover + song info in a horizontal row (lyric view)
  // ---------------------------------------------------------------------------
  if (compact) {
    return (
      <div className="flex w-full items-center gap-3.5">
        <motion.div
          layoutId={layoutId}
          onClick={onCoverClick}
          whileTap={{ scale: 0.92 }}
          transition={LAYOUT_TRANSITION}
          className="h-14 w-14 shrink-0 cursor-pointer overflow-hidden rounded-lg shadow-md shadow-black/20"
        >
          {coverContent}
        </motion.div>
        <motion.div
          layoutId={ready ? 'song-info' : undefined}
          transition={LAYOUT_TRANSITION}
          className="min-w-0 flex-1"
        >
          <motion.div
            initial={{ fontSize: 20 }}
            animate={{ fontSize: 22 }}
            transition={SPRING}
            className="font-semibold leading-tight text-stage/90"
          >
            <MarqueeText>{currentTrack?.title ?? '暂无歌曲'}</MarqueeText>
          </motion.div>
          <motion.div
            initial={{ fontSize: 14 }}
            animate={{ fontSize: 16 }}
            transition={SPRING}
            className="text-stage/50"
          >
            <MarqueeText>{currentTrack ? currentTrack.artist.join(' / ') : '...'}</MarqueeText>
          </motion.div>
        </motion.div>
        {currentTrack && sourceUrl && (
          <a
            href={sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-stage/50 transition-all hover:bg-stage/10 hover:text-stage/80 active:scale-90"
            aria-label={`在源平台打开 ${currentTrack.title}`}
          >
            <ExternalLink className="size-4" />
          </a>
        )}
      </div>
    )
  }

  // ---------------------------------------------------------------------------
  // Default mode: cover only (song info is handled by SongInfoBar)
  // ---------------------------------------------------------------------------
  return (
    <motion.div
      layoutId={layoutId}
      onClick={onCoverClick}
      whileTap={onCoverClick ? { scale: 0.96 } : undefined}
      transition={LAYOUT_TRANSITION}
      style={{ width: 'min(100cqw, 100cqh)' }}
      className={cn(
        'relative mx-auto aspect-square overflow-hidden rounded-3xl shadow-lg shadow-black/15',
        onCoverClick && 'cursor-pointer',
      )}
    >
      {coverContent}
    </motion.div>
  )
}
