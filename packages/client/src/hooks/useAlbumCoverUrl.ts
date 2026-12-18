import { useMemo } from 'react'
import { getTrackCoverUrl } from '@/lib/utils'
import { usePlayerStore } from '@/stores/playerStore'

/** 当前播放曲目的封面地址（已走同源代理）；无曲目或无封面时返回 undefined */
export function useAlbumCoverUrl(): string | undefined {
  const currentTrack = usePlayerStore((s) => s.currentTrack)
  return useMemo(() => (currentTrack ? getTrackCoverUrl(currentTrack) : undefined), [currentTrack])
}
