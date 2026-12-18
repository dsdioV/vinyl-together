// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSearch } from './useSearch'

describe('useSearch error vs empty distinction and retry', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('surfaces upstream 503 error message and clears it when retry succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: 'QQ 音乐搜索暂时不可用，请稍后重试', code: 'SEARCH_UPSTREAM_FAILED' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          tracks: [
            {
              id: 't1',
              title: 'Still Alive',
              artist: ['Lisa Miskovsky'],
              album: 'Mirror Edge',
              duration: 274,
              cover: '',
              source: 'tencent',
              sourceId: 'mid-1',
            },
          ],
          hasMore: false,
        }),
      })

    const { result } = renderHook(() => useSearch('tencent', 'song'))

    act(() => {
      result.current.search('still alive')
    })

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.error).toBe('QQ 音乐搜索暂时不可用，请稍后重试')
    })
    expect(result.current.results).toEqual([])

    act(() => {
      result.current.retry()
    })

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.results).toHaveLength(1)
    })
    expect(result.current.error).toBeNull()
  })

  it('keeps error null when search genuinely returns 0 results', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ tracks: [], hasMore: false }),
    })

    const { result } = renderHook(() => useSearch('tencent', 'song'))

    act(() => {
      result.current.search('nonexistent')
    })

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.hasSearched).toBe(true)
    })
    expect(result.current.error).toBeNull()
    expect(result.current.results).toEqual([])
  })
})
