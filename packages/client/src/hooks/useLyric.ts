import { abortActiveLyricLoad, loadTrackLyric } from '@/lib/lyricLoader'
import type { Track } from '@music-together/shared'
import { useCallback, useEffect } from 'react'

export function useLyric() {
  // Abort any in-flight lyric request on unmount
  useEffect(
    () => () => {
      abortActiveLyricLoad()
    },
    [],
  )

  const fetchLyric = useCallback(async (track: Track) => {
    await loadTrackLyric(track)
  }, [])

  return { fetchLyric }
}
