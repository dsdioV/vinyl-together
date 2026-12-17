// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))

vi.mock('sonner', () => ({ toast: toastMock }))

import { useSettingsStore } from '@/stores/settingsStore'
import { AppearanceSection } from './AppearanceSection'

// Node 25 自带的全局 localStorage 占位在 jsdom 下不可用；换成内存实现
function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key) => (data.has(key) ? (data.get(key) as string) : null),
    key: (index) => Array.from(data.keys())[index] ?? null,
    removeItem: (key) => {
      data.delete(key)
    },
    setItem: (key, value) => {
      data.set(key, String(value))
    },
  }
}

Object.defineProperty(globalThis, 'localStorage', {
  value: createMemoryStorage(),
  configurable: true,
  writable: true,
})

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', {
  value: ResizeObserverMock,
  configurable: true,
  writable: true,
})

beforeEach(async () => {
  localStorage.clear()
  await useSettingsStore.getState().resetAppearance()
  toastMock.success.mockClear()
  toastMock.error.mockClear()
})

afterEach(cleanup)

describe('AppearanceSection', () => {
  it('switches and persists themes from the theme picker', () => {
    render(<AppearanceSection />)

    const group = screen.getByRole('group', { name: '配色主题' })
    expect(within(group).getAllByRole('button')).toHaveLength(8)

    const daylight = within(group).getByRole('button', { name: /^晴空主题/ })
    fireEvent.click(daylight)

    expect(useSettingsStore.getState().theme).toBe('daylight')
    expect(localStorage.getItem('mt-theme')).toBe('daylight')
    expect(daylight.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText('当前：晴空 · 浅色')).toBeTruthy()
  })

  it('switches background mode and selects a gradient preset', () => {
    render(<AppearanceSection />)

    fireEvent.click(screen.getByRole('radio', { name: /^渐变/ }))
    expect(useSettingsStore.getState().backgroundMode).toBe('gradient')
    expect(localStorage.getItem('mt-backgroundMode')).toBe('gradient')

    const gradients = screen.getByRole('radiogroup', { name: '渐变背景' })
    expect(within(gradients).getAllByRole('radio').length).toBeGreaterThanOrEqual(8)

    const peach = within(gradients).getByRole('radio', { name: '蜜桃渐变背景' })
    fireEvent.click(peach)
    expect(useSettingsStore.getState().backgroundGradient).toBe('peach')
    expect(localStorage.getItem('mt-backgroundGradient')).toBe('peach')
    expect(peach.getAttribute('aria-checked')).toBe('true')
  })

  it('applies solid color presets and commits valid custom hex colors on blur / Enter', () => {
    render(<AppearanceSection />)
    fireEvent.click(screen.getByRole('radio', { name: /^纯色/ }))

    const input = screen.getByLabelText('自定义颜色') as HTMLInputElement
    fireEvent.click(screen.getByRole('button', { name: /^暖沙/ }))
    expect(useSettingsStore.getState().backgroundColor).toBe('#f3e8dc')
    expect(input.value).toBe('#f3e8dc')

    fireEvent.change(input, { target: { value: '#12345' } })
    expect(input.getAttribute('aria-invalid')).toBe('true')
    fireEvent.blur(input)
    expect(input.value).toBe('#f3e8dc')
    expect(useSettingsStore.getState().backgroundColor).toBe('#f3e8dc')

    fireEvent.change(input, { target: { value: 'abc' } })
    expect(input.getAttribute('aria-invalid')).toBe('false')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(useSettingsStore.getState().backgroundColor).toBe('#aabbcc')
    expect(localStorage.getItem('mt-backgroundColor')).toBe('#aabbcc')
    expect(input.value).toBe('#aabbcc')
  })

  it('validates and applies remote background image URLs', async () => {
    render(<AppearanceSection />)
    fireEvent.click(screen.getByRole('radio', { name: /^图片/ }))

    const input = screen.getByLabelText('或粘贴图片链接')
    const applyButton = screen.getByRole('button', { name: '应用链接' })

    fireEvent.change(input, { target: { value: 'ftp://example.com/bg.jpg' } })
    fireEvent.click(applyButton)
    expect((await screen.findByRole('alert')).textContent).toContain('http:// 或 https://')
    expect(useSettingsStore.getState().bgImageSource).toBe('none')

    fireEvent.change(input, { target: { value: 'https://example.com/bg.jpg' } })
    fireEvent.click(applyButton)
    await waitFor(() => expect(useSettingsStore.getState().bgImageSource).toBe('url'))
    expect(useSettingsStore.getState().bgImageUrl).toBe('https://example.com/bg.jpg')
    expect(localStorage.getItem('mt-backgroundImageUrl')).toBe('https://example.com/bg.jpg')
    expect(toastMock.success).toHaveBeenCalledWith('已应用背景图片链接')
  })

  it('restores every appearance setting to defaults', async () => {
    render(<AppearanceSection />)

    fireEvent.click(screen.getByRole('button', { name: /^樱花主题/ }))
    fireEvent.click(screen.getByRole('radio', { name: /^纯色/ }))
    fireEvent.click(screen.getByRole('button', { name: /^暖沙/ }))
    expect(useSettingsStore.getState().theme).toBe('sakura')
    expect(useSettingsStore.getState().backgroundColor).toBe('#f3e8dc')

    fireEvent.click(screen.getByRole('button', { name: '恢复默认外观' }))
    await waitFor(() => expect(useSettingsStore.getState().theme).toBe('midnight'))
    expect(useSettingsStore.getState().backgroundMode).toBe('album')
    expect(useSettingsStore.getState().backgroundColor).toBe('#09090b')
    expect(localStorage.getItem('mt-theme')).toBe('midnight')
    expect(toastMock.success).toHaveBeenCalledWith('外观已恢复默认设置')
  })
})
