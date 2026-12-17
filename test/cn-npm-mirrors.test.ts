import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const projectRoot = path.resolve(import.meta.dirname, '..')
const mirrorScript = path.join(projectRoot, 'scripts', 'use-cn-npm-mirrors.mjs')

const registry = 'https://registry.npmmirror.com'
const electronMirror = 'https://npmmirror.com/mirrors/electron/'
const builderMirror = 'https://npmmirror.com/mirrors/electron-builder-binaries/'

function runMirrorScript(args: string[]) {
  return spawnSync(process.execPath, [mirrorScript, ...args], {
    cwd: projectRoot,
    encoding: 'utf8'
  })
}

describe('China npm mirrors for 3COOL Windows packaging', () => {
  it('keeps the repository npmrc free of a registry and records the China config separately', async () => {
    expect(await readFile(path.join(projectRoot, '.npmrc'), 'utf8')).toBe('legacy-peer-deps=true\n')
    const china = await readFile(path.join(projectRoot, '.npmrc.cn'), 'utf8')
    expect(china).toContain('legacy-peer-deps=true')
    expect(china).toContain(`registry=${registry}`)
    expect(china).toContain(`electron_mirror=${electronMirror}`)
    expect(china).toContain(`electron_builder_binaries_mirror=${builderMirror}`)
  })

  it('injects Aliyun mirrors into the child process only', () => {
    const before = process.env.ELECTRON_MIRROR
    const child = runMirrorScript([
      '--',
      process.execPath,
      '-e',
      'process.stdout.write(JSON.stringify({' +
        'registry:process.env.npm_config_registry,' +
        'electron:process.env.ELECTRON_MIRROR,' +
        'npmElectron:process.env.npm_config_electron_mirror,' +
        'builder:process.env.ELECTRON_BUILDER_BINARIES_MIRROR,' +
        'npmBuilder:process.env.npm_config_electron_builder_binaries_mirror' +
      '}))'
    ])

    expect(child.status, child.stderr).toBe(0)
    expect(JSON.parse(child.stdout)).toEqual({
      registry,
      electron: electronMirror,
      npmElectron: electronMirror,
      builder: builderMirror,
      npmBuilder: builderMirror
    })
    expect(process.env.ELECTRON_MIRROR).toBe(before)
  })

  it('prints GitHub Actions env assignments and rejects a bare invocation', () => {
    const printed = runMirrorScript(['--github-env'])
    expect(printed.status, printed.stderr).toBe(0)
    expect(printed.stdout).toBe(
      `npm_config_registry=${registry}\n` +
      `npm_config_electron_mirror=${electronMirror}\n` +
      `ELECTRON_MIRROR=${electronMirror}\n` +
      `npm_config_electron_builder_binaries_mirror=${builderMirror}\n` +
      `ELECTRON_BUILDER_BINARIES_MIRROR=${builderMirror}\n`
    )

    const missing = runMirrorScript([])
    expect(missing.status).toBe(2)
    expect(missing.stderr).toContain('npm ci --userconfig .npmrc.cn')
  })

  it('exposes a China pack script without changing the default 3COOL command', async () => {
    const packageJson = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>
    }
    expect(packageJson.scripts['package:win:3cool']).not.toContain('use-cn-npm-mirrors')
    expect(packageJson.scripts['package:win:3cool']).toContain('npm run build')
    expect(packageJson.scripts['package:win:3cool']).toContain('electron-builder.3cool.cjs')
    expect(packageJson.scripts['package:win:3cool:cn']).toBe(
      'node scripts/use-cn-npm-mirrors.mjs -- npm run package:win:3cool'
    )
  })

  it('enables the mirror for manual 3COOL Windows builds by default', async () => {
    const workflow = await readFile(
      path.join(projectRoot, '.github', 'workflows', 'package-3cool-windows.yml'),
      'utf8'
    )
    const mirrorAt = workflow.indexOf('node scripts/use-cn-npm-mirrors.mjs --github-env >> "$GITHUB_ENV"')
    const installAt = workflow.indexOf('npm ci --prefer-offline --no-audit --no-fund')
    const packageAt = workflow.indexOf('npm run package:win:3cool')

    expect(workflow).toContain('use_cn_mirror:')
    expect(workflow).toContain('default: true')
    // Auto-pushing this workflow overwrote release installers, so it is manual-only.
    expect(workflow).not.toMatch(/^\s{2}push:/m)
    expect(workflow).toContain('USE_CN_MIRROR: ${{ inputs.use_cn_mirror }}')
    expect(workflow).toContain('windows-2022 is outside mainland China')
    expect(mirrorAt).toBeGreaterThan(-1)
    expect(installAt).toBeGreaterThan(mirrorAt)
    expect(packageAt).toBeGreaterThan(installAt)
    expect(workflow).toContain('run: npm run package:win:3cool')
    expect(workflow).not.toContain('package:win:3cool:cn')
    expect(workflow).toContain('dist-3cool/3cool-win-*.zip')
  })

  it('leaves the tag release workflow and platform deploy on the default registry', async () => {
    const release = await readFile(path.join(projectRoot, '.github', 'workflows', 'release.yml'), 'utf8')
    const deploy = await readFile(path.join(projectRoot, 'scripts', 'deploy', 'build.sh'), 'utf8')
    expect(release).not.toContain('npmmirror')
    expect(release).not.toContain('use-cn-npm-mirrors')
    expect(deploy).toContain('npm ci --no-audit --no-fund')
    expect(deploy).not.toContain('npmmirror')
    expect(deploy).not.toContain('.npmrc.cn')
  })
})
