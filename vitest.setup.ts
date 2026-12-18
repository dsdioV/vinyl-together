/**
 * Node 25 在部分环境会暴露一个未绑定文件的全局 localStorage 占位，
 * 它没有 clear/getItem 等方法，会覆盖 jsdom 自己提供的 Storage，导致
 * 依赖 localStorage 的前端组件/工具测试报 "localStorage.clear is not a function"。
 *
 * 仅在 DOM 测试环境且现有 localStorage 不可用时安装内存实现，不影响 Node 测试与生产代码。
 */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const current = globalThis.localStorage as Partial<Storage> | undefined
  if (!current || typeof current.clear !== 'function' || typeof current.getItem !== 'function') {
    const data = new Map<string, string>()
    const memoryStorage: Storage = {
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
    for (const target of [globalThis, window]) {
      try {
        Object.defineProperty(target, 'localStorage', {
          value: memoryStorage,
          configurable: true,
          writable: true,
        })
      } catch {
        // 某些环境不允许重定义 window 属性，忽略即可
      }
    }
  }
}
