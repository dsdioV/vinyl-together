import { create } from 'zustand'
import type { LyricQuerySource, Track } from '@music-together/shared'
import type { LyricLine as AMLLLyricLine } from '@applemusic-like-lyrics/core'
import { storage } from '@/lib/storage'

export type LyricMode = 'native' | 'auto-matched' | 'manual' | 'none'

export interface LyricMeta {
  source: LyricQuerySource | 'local' | null
  lyricId: string | null
  mode: LyricMode
  isWordByWord: boolean
  isPlainText: boolean
  persisted: boolean
  label?: string
}

export const EMPTY_LYRIC_META: LyricMeta = {
  source: null,
  lyricId: null,
  mode: 'none',
  isWordByWord: false,
  isPlainText: false,
  persisted: false,
}

interface PlayerStore {
  currentTrack: Track | null
  isPlaying: boolean
  currentTime: number
  duration: number
  volume: number
  lyric: string
  tlyric: string
  ttmlLines: AMLLLyricLine[] | null
  lyricLoading: boolean
  lyricMeta: LyricMeta
  lyricOffsetMs: number
  syncDrift: number

  setCurrentTrack: (track: Track | null) => void
  setIsPlaying: (playing: boolean) => void
  setCurrentTime: (time: number) => void
  setDuration: (duration: number) => void
  setVolume: (volume: number) => void
  setLyric: (lyric: string, tlyric?: string) => void
  setTtmlLines: (lines: AMLLLyricLine[] | null) => void
  setLyricLoading: (loading: boolean) => void
  setLyricMeta: (meta: LyricMeta) => void
  setLyricOffsetMs: (offsetMs: number) => void
  setSyncDrift: (drift: number) => void
  reset: () => void
}

export const usePlayerStore = create<PlayerStore>((set) => ({
  currentTrack: null,
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  volume: storage.getVolume(),
  lyric: '',
  tlyric: '',
  ttmlLines: null,
  lyricLoading: false,
  lyricMeta: EMPTY_LYRIC_META,
  lyricOffsetMs: 0,
  syncDrift: 0,

  setCurrentTrack: (track) => set({ currentTrack: track }),
  setIsPlaying: (playing) => set({ isPlaying: playing }),
  setCurrentTime: (time) => set({ currentTime: time }),
  setDuration: (duration) => set({ duration }),
  setVolume: (volume) => {
    storage.setVolume(volume)
    set({ volume })
  },
  setLyric: (lyric, tlyric) => set({ lyric, tlyric: tlyric ?? '' }),
  setTtmlLines: (lines) => set({ ttmlLines: lines }),
  setLyricLoading: (loading) => set({ lyricLoading: loading }),
  setLyricMeta: (meta) => set({ lyricMeta: meta }),
  setLyricOffsetMs: (offsetMs) => set({ lyricOffsetMs: offsetMs }),
  setSyncDrift: (drift) => set({ syncDrift: drift }),
  reset: () =>
    set({
      currentTrack: null,
      isPlaying: false,
      currentTime: 0,
      duration: 0,
      lyric: '',
      tlyric: '',
      ttmlLines: null,
      lyricLoading: false,
      lyricMeta: EMPTY_LYRIC_META,
      lyricOffsetMs: 0,
      syncDrift: 0,
    }),
}))
