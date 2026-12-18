import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const CLIENT_ROOT = path.resolve(import.meta.dirname, '../..')
const PUBLIC_DIR = path.join(CLIENT_ROOT, 'public')

/** Read width and height from a PNG IHDR chunk. */
function readPngSize(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath)
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  }
}

describe('PWA manifest and home-screen icons', () => {
  it('declares a valid standalone web app manifest with matching PNG icons', () => {
    const manifestPath = path.join(PUBLIC_DIR, 'manifest.webmanifest')
    expect(existsSync(manifestPath)).toBe(true)

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
      name: string
      short_name: string
      start_url: string
      display: string
      icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>
    }

    expect(manifest.name).toBeTruthy()
    expect(manifest.short_name).toBeTruthy()
    expect(manifest.start_url).toBe('/')
    expect(manifest.display).toBe('standalone')
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3)

    const purposes = new Set(manifest.icons.map((icon) => icon.purpose ?? 'any'))
    expect(purposes.has('any')).toBe(true)
    expect(purposes.has('maskable')).toBe(true)

    for (const icon of manifest.icons) {
      expect(icon.src.startsWith('/')).toBe(true)
      expect(icon.type).toBe('image/png')
      const iconPath = path.join(PUBLIC_DIR, icon.src.slice(1))
      expect(existsSync(iconPath), `Missing manifest icon: ${icon.src}`).toBe(true)
      const [w, h] = icon.sizes.split('x').map(Number)
      expect(readPngSize(iconPath)).toEqual({ width: w, height: h })
    }
  })

  it('links manifest and apple-touch-icon in index.html', () => {
    const html = readFileSync(path.join(CLIENT_ROOT, 'index.html'), 'utf-8')
    expect(html).toContain('rel="manifest"')
    expect(html).toContain('href="/manifest.webmanifest"')
    expect(html).toContain('rel="apple-touch-icon"')
    expect(html).toContain('href="/apple-touch-icon.png"')
    expect(html).toContain('name="apple-mobile-web-app-capable"')
    expect(html).toContain('name="theme-color"')

    const appleIconPath = path.join(PUBLIC_DIR, 'apple-touch-icon.png')
    expect(existsSync(appleIconPath)).toBe(true)
    expect(readPngSize(appleIconPath)).toEqual({ width: 180, height: 180 })
  })
})
