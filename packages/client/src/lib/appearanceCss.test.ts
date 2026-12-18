import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../index.css', import.meta.url)), 'utf-8')
const buttonSource = readFileSync(fileURLToPath(new URL('../components/ui/button.tsx', import.meta.url)), 'utf-8')
const badgeSource = readFileSync(fileURLToPath(new URL('../components/ui/badge.tsx', import.meta.url)), 'utf-8')

describe('appearance contrast regressions', () => {
  it('feeds the stage foreground to AMLL lyrics instead of its hardcoded white', () => {
    const containerRule = /\.amll-container\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(containerRule).toContain('--amll-lp-color: var(--stage-foreground, var(--foreground))')
    expect(containerRule).toContain('--amll-lp-hover-bg-color:')
  })

  it('disables the additive plus-lighter blend for dark lyric text on light stages', () => {
    expect(css).toMatch(
      /\.stage-surface\[data-stage-tone='dark'\]\s+\.amll-lyric-player\s*\{[^}]*mix-blend-mode:\s*normal/,
    )
  })

  it('uses an opaque accessible red token for filled destructive controls', () => {
    expect(css).toContain('--color-destructive-solid: var(--destructive-solid)')
    expect(css).toContain('--destructive-solid: oklch(0.52 0.19 25)')

    expect(buttonSource).toContain('bg-destructive-solid text-white')
    expect(buttonSource).toContain('hover:bg-destructive-solid/90')
    expect(buttonSource).not.toContain('bg-destructive/60 text-white')
    expect(badgeSource).toContain('bg-destructive-solid text-white')
    expect(badgeSource).toContain('hover:bg-destructive-solid/90')
    expect(badgeSource).not.toContain('bg-destructive/60 text-white')
  })
})
