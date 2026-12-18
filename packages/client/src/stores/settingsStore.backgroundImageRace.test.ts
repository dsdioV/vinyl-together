// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  readFileAsDataUrl: vi.fn(),
  saveBackgroundImage: vi.fn(),
  loadBackgroundImage: vi.fn(),
  deleteBackgroundImage: vi.fn(),
}))

vi.mock('@/lib/backgroundImageStore', () => ({
  readFileAsDataUrl: mocks.readFileAsDataUrl,
  saveBackgroundImage: mocks.saveBackgroundImage,
  loadBackgroundImage: mocks.loadBackgroundImage,
  deleteBackgroundImage: mocks.deleteBackgroundImage,
}))

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'bg.png', { type: 'image/png' })

async function loadStore() {
  vi.resetModules()
  const mod = await import('./settingsStore')
  return mod.useSettingsStore
}

beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  mocks.deleteBackgroundImage.mockResolvedValue(undefined)
  mocks.loadBackgroundImage.mockResolvedValue(null)
  mocks.saveBackgroundImage.mockResolvedValue(true)
})

describe('background image async races', () => {
  it('drops an upload that finishes reading after the image was cleared', async () => {
    const store = await loadStore()
    const read = deferred<string>()
    mocks.readFileAsDataUrl.mockReturnValueOnce(read.promise)

    const uploadPromise = store.getState().uploadBgImage(pngFile)
    await store.getState().clearBgImage()

    read.resolve('data:image/png;base64,OLD')
    await expect(uploadPromise).resolves.toEqual({ persisted: false, applied: false })
    expect(store.getState().bgImageSource).toBe('none')
    expect(store.getState().bgImageData).toBe('')
    expect(mocks.saveBackgroundImage).not.toHaveBeenCalled()
    expect(mocks.deleteBackgroundImage).toHaveBeenCalledTimes(1)
  })

  it('ignores a late save after clear and deletes the stale IndexedDB image after it', async () => {
    const store = await loadStore()
    const save = deferred<boolean>()
    const events: string[] = []
    mocks.readFileAsDataUrl.mockResolvedValueOnce('data:image/png;base64,OLD')
    mocks.saveBackgroundImage.mockImplementationOnce(async () => {
      events.push('save-start')
      const result = await save.promise
      events.push('save-end')
      return result
    })
    mocks.deleteBackgroundImage.mockImplementation(async () => {
      events.push('delete')
    })

    const uploadPromise = store.getState().uploadBgImage(pngFile)
    await vi.waitFor(() => expect(mocks.saveBackgroundImage).toHaveBeenCalledTimes(1))
    expect(store.getState().bgImageData).toBe('data:image/png;base64,OLD')

    const clearPromise = store.getState().clearBgImage()
    expect(store.getState().bgImageSource).toBe('none')
    expect(store.getState().bgImageData).toBe('')

    save.resolve(true)
    await expect(uploadPromise).resolves.toEqual({ persisted: false, applied: false })
    await clearPromise

    expect(events).toEqual(['save-start', 'save-end', 'delete'])
    expect(store.getState().bgImageSource).toBe('none')
    expect(store.getState().bgImageData).toBe('')
  })

  it('does not let a stale startup restore overwrite a newer upload', async () => {
    localStorage.setItem('mt-backgroundImageSource', 'upload')
    const store = await loadStore()
    const restore = deferred<string | null>()
    mocks.loadBackgroundImage.mockReturnValueOnce(restore.promise)

    const restorePromise = store.getState().loadBgImageUpload()
    mocks.readFileAsDataUrl.mockResolvedValueOnce('data:image/png;base64,NEW')
    const uploadResult = await store.getState().uploadBgImage(pngFile)
    expect(uploadResult).toEqual({ persisted: true, applied: true })

    restore.resolve('data:image/png;base64,OLD')
    await restorePromise

    expect(store.getState().bgImageSource).toBe('upload')
    expect(store.getState().bgImageData).toBe('data:image/png;base64,NEW')
  })

  it('does not clear a newer upload when an empty startup restore resolves later', async () => {
    localStorage.setItem('mt-backgroundImageSource', 'upload')
    const store = await loadStore()
    const restore = deferred<string | null>()
    mocks.loadBackgroundImage.mockReturnValueOnce(restore.promise)

    const restorePromise = store.getState().loadBgImageUpload()
    mocks.readFileAsDataUrl.mockResolvedValueOnce('data:image/png;base64,NEW')
    await store.getState().uploadBgImage(pngFile)

    restore.resolve(null)
    await restorePromise

    expect(store.getState().bgImageSource).toBe('upload')
    expect(store.getState().bgImageData).toBe('data:image/png;base64,NEW')
    expect(localStorage.getItem('mt-backgroundImageSource')).toBe('upload')
  })

  it('serializes overlapping saves so the newest upload is the final IndexedDB write', async () => {
    const store = await loadStore()
    const save1 = deferred<boolean>()
    const save2 = deferred<boolean>()
    mocks.readFileAsDataUrl
      .mockResolvedValueOnce('data:image/png;base64,OLD')
      .mockResolvedValueOnce('data:image/png;base64,NEW')
    mocks.saveBackgroundImage.mockImplementationOnce(() => save1.promise).mockImplementationOnce(() => save2.promise)

    const first = store.getState().uploadBgImage(pngFile)
    await vi.waitFor(() => expect(mocks.saveBackgroundImage).toHaveBeenCalledTimes(1))

    const second = store.getState().uploadBgImage(pngFile)
    await vi.waitFor(() => expect(store.getState().bgImageData).toBe('data:image/png;base64,NEW'))
    // 第二次写入要在第一次写入结束后才执行
    expect(mocks.saveBackgroundImage).toHaveBeenCalledTimes(1)

    save1.resolve(true)
    await vi.waitFor(() => expect(mocks.saveBackgroundImage).toHaveBeenCalledTimes(2))
    expect(mocks.saveBackgroundImage.mock.calls[1][0]).toBe('data:image/png;base64,NEW')
    save2.resolve(true)

    await expect(first).resolves.toEqual({ persisted: false, applied: false })
    await expect(second).resolves.toEqual({ persisted: true, applied: true })
    expect(store.getState().bgImageData).toBe('data:image/png;base64,NEW')
  })
})
