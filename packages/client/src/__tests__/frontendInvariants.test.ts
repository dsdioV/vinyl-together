import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = dirname(fileURLToPath(import.meta.url))
const clientSrcDir = resolve(__dirname, '..')

function walkFiles(dir: string, filter: (fullPath: string) => boolean): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry)
    const stat = statSync(fullPath)
    if (stat.isDirectory()) {
      results.push(...walkFiles(fullPath, filter))
    } else if (filter(fullPath)) {
      results.push(fullPath)
    }
  }
  return results
}

function relPath(fullPath: string): string {
  return relative(clientSrcDir, fullPath).replace(/\\/g, '/')
}

describe('Frontend design & naming invariants', () => {
  const tsFiles = walkFiles(clientSrcDir, (p) => /\.(ts|tsx)$/.test(p) && !/\.test\.(ts|tsx)$/.test(p))

  it('bans external UI component libraries in favor of shadcn/ui', () => {
    const forbiddenImport = /from\s+['"](@mui\/|antd(?:\/|$)|@chakra-ui\/|@mantine\/|element-plus(?:\/|$))/
    const violations = tsFiles
      .filter((file) => forbiddenImport.test(readFileSync(file, 'utf-8')))
      .map(relPath)

    expect(violations).toEqual([])
  })

  it('enforces Mobile-First Tailwind breakpoints (bans Desktop-First max-*: prefixes)', () => {
    const desktopFirst = /\bmax-(?:sm|md|lg|xl|2xl):/
    const violations = tsFiles
      .filter((file) => desktopFirst.test(readFileSync(file, 'utf-8')))
      .map(relPath)

    expect(violations).toEqual([])
  })

  it('bans emoji characters in UI component files (use lucide-react icons)', () => {
    const emojiPattern = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u
    const componentFiles = walkFiles(
      join(clientSrcDir, 'components'),
      (p) => p.endsWith('.tsx') && !p.endsWith('.test.tsx'),
    )
    const violations = componentFiles
      .filter((file) => emojiPattern.test(readFileSync(file, 'utf-8')))
      .map(relPath)

    expect(violations).toEqual([])
  })

  it('enforces hook, store, and component file naming conventions', () => {
    const hooksDir = join(clientSrcDir, 'hooks')
    const hookFiles = walkFiles(hooksDir, (p) => /\.(ts|tsx)$/.test(p) && !/\.test\.(ts|tsx)$/.test(p))
    const badHooks = hookFiles
      .map((f) => f.split(/[/\\]/).pop()!)
      .filter((name) => name !== 'index.ts' && !name.startsWith('use'))
    expect(badHooks).toEqual([])

    const storesDir = join(clientSrcDir, 'stores')
    const storeFiles = readdirSync(storesDir).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'index.ts',
    )
    const badStores = storeFiles.filter((name) => !name.endsWith('Store.ts'))
    expect(badStores).toEqual([])

    const componentFiles = walkFiles(join(clientSrcDir, 'components'), (p) => {
      const rel = relPath(p)
      return p.endsWith('.tsx') && !p.endsWith('.test.tsx') && !rel.startsWith('components/ui/')
    })
    const badComponents = componentFiles
      .map((f) => ({ rel: relPath(f), base: f.split(/[/\\]/).pop()! }))
      .filter(({ base }) => !/^[A-Z][A-Za-z0-9]*\.tsx$/.test(base))
      .map(({ rel }) => rel)
    expect(badComponents).toEqual([])
  })

  it('requires pointer-events-none on absolute-positioned Search icons inside inputs', () => {
    const componentFiles = walkFiles(
      join(clientSrcDir, 'components'),
      (p) => p.endsWith('.tsx') && !p.endsWith('.test.tsx'),
    )
    const violations: string[] = []
    for (const file of componentFiles) {
      const src = readFileSync(file, 'utf-8')
      const matches = src.match(/<Search\b[^>]*>/g) ?? []
      for (const tag of matches) {
        if (/\babsolute\b/.test(tag) && !/\bpointer-events-none\b/.test(tag)) {
          violations.push(`${relPath(file)}: ${tag}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('requires timer cleanup (clearTimeout/clearInterval) whenever hooks or overlays schedule timers', () => {
    const dirs = [join(clientSrcDir, 'hooks'), join(clientSrcDir, 'components/Overlays')]
    const files = dirs.flatMap((d) => walkFiles(d, (p) => /\.(ts|tsx)$/.test(p) && !/\.test\.(ts|tsx)$/.test(p)))
    const violations: string[] = []
    for (const file of files) {
      const src = readFileSync(file, 'utf-8')
      if (/\bsetTimeout\s*\(/.test(src) && !/\bclearTimeout\s*\(/.test(src)) {
        violations.push(`${relPath(file)}: setTimeout without clearTimeout`)
      }
      if (/\bsetInterval\s*\(/.test(src) && !/\bclearInterval\s*\(/.test(src)) {
        violations.push(`${relPath(file)}: setInterval without clearInterval`)
      }
    }
    expect(violations).toEqual([])
  })
})
