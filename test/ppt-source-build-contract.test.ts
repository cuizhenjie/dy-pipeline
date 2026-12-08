import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectRoot } from './patch-path'

const generatedPatterns = [
  'packages/ppt-bundles',
  'packages/ppt-runtime/templates',
  'packages/ppt-runtime/artifacts.json'
]

function packageCommandPreparesRuntime(
  scripts: Record<string, string>,
  name: string,
  seen = new Set<string>()
): boolean {
  if (seen.has(name)) return false
  seen.add(name)
  const command = scripts[name]
  if (command === undefined) return false
  if (command.includes('npm run build')) return true
  return [...command.matchAll(/npm run (package:[\w:-]+)/g)].some(match => {
    const target = match[1]
    return target !== undefined && packageCommandPreparesRuntime(scripts, target, seen)
  })
}

describe('PPT source build contract', () => {
  it('does not track self-built packages, templates, previews, or hash manifests', () => {
    const tracked = execFileSync('git', ['ls-files', ...generatedPatterns], {
      cwd: projectRoot,
      encoding: 'utf8'
    }).trim()
    expect(tracked).toBe('')
  })

  it('bootstraps from local source packages without generated tgz dependencies', async () => {
    const manifest = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'))
    const lock = await readFile(path.join(projectRoot, 'package-lock.json'), 'utf8')
    expect(manifest.dependencies['dsh-ppt']).toBe('file:packages/ppt-runtime/core')
    expect(manifest.dependencies['dsh-ppt-composer']).toBe('file:packages/ppt-runtime/adapter')
    expect(lock).not.toContain('ppt-bundles')
  })

  it('runs one preparation pipeline before dev, build, test, and package consumers', async () => {
    const manifest = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'))
    expect(manifest.scripts['ppt:build']).toBe('node scripts/prepare-ppt-runtime.mjs')
    for (const name of ['dev', 'build', 'pretest', 'pretest:watch']) {
      const steps = manifest.scripts[name].split(' && ')
      expect(steps).toContain('npm run ppt:build')
      if (name === 'dev' || name === 'build') {
        expect(steps.indexOf('npm run ppt:build')).toBeLessThan(steps.length - 1)
      }
    }
    // Each package script must run `npm run build` itself, or delegate to another
    // package:* script that does. `package:win:3cool:cn` only injects the Aliyun
    // mirror environment and then runs `package:win:3cool`, which still prepares PPT.
    // A wrapper that skips that delegation fails here.
    for (const name of Object.keys(manifest.scripts).filter(name => name.startsWith('package:'))) {
      expect(packageCommandPreparesRuntime(manifest.scripts, name), name).toBe(true)
    }
  })

  it('packages the current staged directories instead of node_modules links', async () => {
    const manifest = JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'))
    const files = manifest.build.files
    expect(manifest.build.afterPack).toBe('scripts/after-pack.cjs')
    expect(files).toContain('!node_modules/dsh-ppt{,/**}')
    expect(files).toContain('!node_modules/dsh-ppt-composer{,/**}')
    expect(files).toContainEqual(expect.objectContaining({
      from: '.build/ppt-runtime/packages/dsh-ppt',
      to: 'node_modules/dsh-ppt'
    }))
    expect(files).toContainEqual(expect.objectContaining({
      from: '.build/ppt-runtime/packages/dsh-ppt-composer',
      to: 'node_modules/dsh-ppt-composer'
    }))
  })
})
