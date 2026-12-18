/**
 * 自定义背景图片的本地持久化。
 *
 * 上传的图片可能是数 MB 的二进制，放进 localStorage 很容易触发配额限制，
 * 因此单独保存在 IndexedDB 中；远程图片链接仍由 localStorage 保存。
 * 所有函数在 IndexedDB 不可用（无痕模式、被禁用等）时静默降级，
 * 不阻断当前会话内的背景预览。
 */

const DB_NAME = 'vinyl-together-appearance'
const STORE_NAME = 'assets'
const DB_VERSION = 1
const BACKGROUND_KEY = 'custom-background'

function openAppearanceDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'))
      return
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('无法打开本地图片存储'))
    request.onblocked = () => reject(new Error('本地图片存储被占用'))
  })
}

/** 保存上传的图片（data URL）；成功返回 true，失败返回 false */
export async function saveBackgroundImage(dataUrl: string): Promise<boolean> {
  try {
    const db = await openAppearanceDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).put(dataUrl, BACKGROUND_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('保存图片失败'))
        tx.onabort = () => reject(tx.error ?? new Error('保存图片被中止'))
      })
      return true
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

/** 读取已保存的上传图片；不存在或不可用时返回 null */
export async function loadBackgroundImage(): Promise<string | null> {
  try {
    const db = await openAppearanceDb()
    try {
      return await new Promise<string | null>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const request = tx.objectStore(STORE_NAME).get(BACKGROUND_KEY)
        request.onsuccess = () => {
          resolve(typeof request.result === 'string' ? request.result : null)
        }
        request.onerror = () => reject(request.error ?? new Error('读取图片失败'))
        tx.onabort = () => reject(tx.error ?? new Error('读取图片被中止'))
      })
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/** 删除已保存的上传图片；失败时静默忽略 */
export async function deleteBackgroundImage(): Promise<void> {
  try {
    const db = await openAppearanceDb()
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).delete(BACKGROUND_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('删除图片失败'))
        tx.onabort = () => reject(tx.error ?? new Error('删除图片被中止'))
      })
    } finally {
      db.close()
    }
  } catch {
    // 存储不可用时无需报错
  }
}

/** 将本地文件读为 data URL */
export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === 'undefined') {
      reject(new Error('当前浏览器不支持读取本地图片'))
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result)
      else reject(new Error('图片读取失败，请重试'))
    }
    reader.onerror = () => reject(reader.error ?? new Error('图片读取失败，请重试'))
    reader.onabort = () => reject(new Error('图片读取已取消'))
    reader.readAsDataURL(file)
  })
}
