import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import ts from 'typescript'
import { EVENTS } from '@music-together/shared'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../../..')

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

describe('Architecture & music-source invariants', () => {
  it('enforces ESM ("type": "module") and TypeScript strict mode across all workspace packages', () => {
    for (const pkg of ['client', 'server', 'shared']) {
      const pkgJson = JSON.parse(readFileSync(join(repoRoot, 'packages', pkg, 'package.json'), 'utf-8'))
      expect(pkgJson.type, `${pkg}/package.json type`).toBe('module')
    }

    const tsconfigs = [
      'packages/client/tsconfig.app.json',
      'packages/server/tsconfig.json',
      'packages/shared/tsconfig.json',
    ]
    for (const rel of tsconfigs) {
      const raw = readFileSync(join(repoRoot, rel), 'utf-8')
      const { config, error } = ts.parseConfigFileTextToJson(rel, raw)
      expect(error, `${rel} parse error`).toBeUndefined()
      expect(config?.compilerOptions?.strict, `${rel} strict`).toBe(true)
    }
  })

  it('enforces layering boundaries: repositories do not import services/controllers and shared does not import client/server', () => {
    const repoDir = join(repoRoot, 'packages/server/src/repositories')
    const repoFiles = readdirSync(repoDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    const repoViolations = repoFiles.filter((f) =>
      /from\s+['"][^'"]*(?:controllers|services)\//.test(readFileSync(join(repoDir, f), 'utf-8')),
    )
    expect(repoViolations).toEqual([])

    const sharedFiles = walkFiles(join(repoRoot, 'packages/shared/src'), (p) => p.endsWith('.ts'))
    const sharedViolations = sharedFiles
      .filter((f) =>
        /from\s+['"][^'"]*(?:@music-together\/(?:client|server)|packages\/(?:client|server))/.test(
          readFileSync(f, 'utf-8'),
        ),
      )
      .map((f) => relative(repoRoot, f).replace(/\\/g, '/'))
    expect(sharedViolations).toEqual([])
  })

  it('enforces namespace:action format for all Socket EVENTS constants', () => {
    for (const [key, value] of Object.entries(EVENTS)) {
      expect(value, `EVENTS.${key}`).toMatch(/^[a-z_]+:[a-z_]+$/)
    }
  })

  it('retains required multi-stage fallback channels in MusicProvider (do not strip fallback chains)', () => {
    const providerSrc = readFileSync(join(repoRoot, 'packages/server/src/services/musicProvider.ts'), 'utf-8')
    // Netease: song_url_v1 + realIP + song_url_match unblock fallback
    expect(providerSrc).toContain('song_url_v1')
    expect(providerSrc).toContain('realIP')
    expect(providerSrc).toContain('song_url_match')
    // Tencent: desktop/signed/legacy search & vkey + browser relay
    expect(providerSrc).toContain('DoSearchForQQMusicDesktop')
    expect(providerSrc).toContain('musics.fcg')
    expect(providerSrc).toContain('client_search_cp')
    expect(providerSrc).toContain('vkey.GetVkeyServer')
    expect(providerSrc).toContain('qqRelayRequester')
    // Kugou: delegates play URL to kugouAuthService
    expect(providerSrc).toContain('kugouAuthService')
  })

  it('retains empirical music-source domain invariants (QQ VIP mask, QQ liveness probe, YouTube Range, Netease image/jpg)', () => {
    const providerSrc = readFileSync(join(repoRoot, 'packages/server/src/services/musicProvider.ts'), 'utf-8')
    expect(providerSrc).toContain('TENCENT_VIP_ICON_BIT = 1 << 1')
    expect(providerSrc).not.toMatch(/tencentSongNeedsVip[\s\S]{0,400}(?:pay_month|pay_down|price_track|0x1000000)/)

    const tencentAuthSrc = readFileSync(join(repoRoot, 'packages/server/src/services/tencentAuthService.ts'), 'utf-8')
    expect(tencentAuthSrc).toContain('GetLoginUserInfo')
    expect(tencentAuthSrc).toContain('vip_login_base')

    const authCtrlSrc = readFileSync(join(repoRoot, 'packages/server/src/controllers/authController.ts'), 'utf-8')
    expect(authCtrlSrc).toMatch(/EXPIRY_IS_DEFINITIVE\s*=\s*new Set<MusicSource>\(\['netease',\s*'tencent'\]\)/)

    const musicRouteSrc = readFileSync(join(repoRoot, 'packages/server/src/routes/music.ts'), 'utf-8')
    expect(musicRouteSrc).toContain("'bytes=0-'")

    const coverRespSrc = readFileSync(join(repoRoot, 'packages/server/src/utils/coverResponse.ts'), 'utf-8')
    expect(coverRespSrc).toContain("'image/jpg'")
  })
})
