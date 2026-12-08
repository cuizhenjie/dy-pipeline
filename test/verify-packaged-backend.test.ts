import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar') as {
  createPackageWithOptions(src: string, dest: string, options: {}): Promise<void>
}
const { asarStatPath, verifyPackagedBackendLayout, verifyNoRuntimeSecrets } = require('../scripts/verify-packaged-backend.cjs') as {
  asarStatPath(relative: string, separator?: string): string
  verifyPackagedBackendLayout(resourcesDir: string, pluginSource: string): void
  verifyNoRuntimeSecrets(appRoot: string, keyName?: string): void
}

const PLUGIN = 'dsh-douyin-pipeline'
// One file per tree the verifier walks, plus the root entries it requires.
const PLUGIN_FILES = [
  'package.json',
  'cordis.patch.yml',
  'LICENSE',
  'lib/index.js',
  'lib/client.js',
  'dashboard/index.html',
  'dashboard/app.js',
  'dashboard/fonts/dm-sans-latin.woff2',
  'skills/douyin-collect/SKILL.md',
  'skills/med-clone-studio/SKILL.md',
  'licenses/DM-SANS-OFL.txt'
]

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function write(file: string, content = 'module.exports = 1\n'): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}

/**
 * A packaging output next to a build checkout that holds the complete plugin.
 * `shipped` is what reached app.asar; `beforePacking` can alter the staged plugin first.
 */
async function packagedOutput(
  shipped: string[],
  beforePacking?: (pluginRoot: string, source: string) => Promise<void>
): Promise<{ resources: string; source: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-packaged-backend-'))
  roots.push(root)
  const source = join(root, 'checkout', 'packages', PLUGIN)
  for (const relative of PLUGIN_FILES) await write(join(source, relative))

  const app = join(root, 'app')
  const pluginRoot = join(app, 'node_modules', PLUGIN)
  for (const relative of shipped) await write(join(pluginRoot, relative))
  await beforePacking?.(pluginRoot, source)
  const resources = join(root, 'Resources')
  await mkdir(resources)
  await write(join(resources, 'backend', 'pipeline', 'src', 'main.mjs'))
  await write(join(resources, 'backend', 'pipeline', 'node_modules', 'exceljs', 'package.json'), '{"name":"exceljs"}\n')
  await asar.createPackageWithOptions(app, join(resources, 'app.asar'), {})
  return { resources, source, root }
}

describe('verifyPackagedBackend', () => {
  it('looks up archive entries with the platform separator', () => {
    const relative = 'node_modules/dsh-douyin-pipeline/package.json'
    expect(asarStatPath(relative, '/')).toBe(relative)
    expect(asarStatPath(relative, '\\')).toBe('node_modules\\dsh-douyin-pipeline\\package.json')
  })

  it('accepts a backend and a plugin that ship whole', async () => {
    const { resources, source } = await packagedOutput(PLUGIN_FILES)
    expect(() => verifyPackagedBackendLayout(resources, source)).not.toThrow()
  })

  it('rejects a plugin that only exists in the checkout beside the archive', async () => {
    const { resources, source, root } = await packagedOutput([])
    // Plain-Node resolution from app.asar/package.json used to climb up to a
    // node_modules like this one and pass the check without reading the package.
    for (const relative of PLUGIN_FILES) await write(join(root, 'node_modules', PLUGIN, relative))
    // Every file is reported, starting with the manifest Harness needs to load the plugin.
    expect(() => verifyPackagedBackendLayout(resources, source))
      .toThrow(/not packaged, or packaged as a link\):\n\s+package\.json\n/u)
  })

  it('names exactly the files the package dropped', async () => {
    const dropped = ['dashboard/app.js', 'skills/med-clone-studio/SKILL.md']
    const { resources, source } = await packagedOutput(PLUGIN_FILES.filter(file => !dropped.includes(file)))
    const missing = dropped.map(file => `\\n\\s+${file.replace(/[./]/gu, '\\$&')}`).join('')
    expect(() => verifyPackagedBackendLayout(resources, source))
      .toThrow(new RegExp(`not packaged, or packaged as a link\\):${missing}$`, 'u'))
  })

  it('rejects a file that was packaged as a checkout link instead of its contents', async () => {
    const { resources, source } = await packagedOutput(
      PLUGIN_FILES.filter(file => file !== 'dashboard/app.js'),
      async (pluginRoot, pluginSource) => {
        await symlink(join(pluginSource, 'dashboard', 'app.js'), join(pluginRoot, 'dashboard', 'app.js'))
      }
    )
    expect(() => verifyPackagedBackendLayout(resources, source))
      .toThrow(/packaged as a link\):\n\s+dashboard\/app\.js$/u)
  })

  it('rejects a backend without its exceljs dependency', async () => {
    const { resources, source, root } = await packagedOutput(PLUGIN_FILES)
    await rm(join(root, 'Resources', 'backend', 'pipeline', 'node_modules', 'exceljs', 'package.json'))
    expect(() => verifyPackagedBackendLayout(resources, source)).toThrow(/exceljs/u)
  })
})

describe('verifyNoRuntimeSecrets', () => {
  it('accepts a clean tree, including bare key names inside bundled code', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-secrets-clean-'))
    roots.push(root)
    // Bundled code legitimately references the key name for env-var lookups;
    // only the assignment shape marks a shipped secret.
    await write(join(root, '3COOL.app', 'Contents', 'Resources', 'app.asar'), 'env: ["MINIMAX_CN_API_KEY"]\n')
    await write(join(root, '3COOL.app', 'Contents', 'Resources', 'backend', 'src', 'main.mjs'))
    expect(() => verifyNoRuntimeSecrets(root)).not.toThrow()
  })

  it('rejects the runtime seed env file wherever it lands in the tree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-secrets-env-'))
    roots.push(root)
    await write(join(root, '3COOL.app', 'Contents', 'Resources', '3cool-runtime.env'), 'MINIMAX_CN_API_KEY=sk-test\n')
    expect(() => verifyNoRuntimeSecrets(root)).toThrow(/3cool-runtime\.env/u)
  })

  it('rejects any file that carries a key assignment', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-secrets-assign-'))
    roots.push(root)
    await write(join(root, 'resources', 'notes.txt'), 'export MINIMAX_CN_API_KEY="sk-real"\n')
    expect(() => verifyNoRuntimeSecrets(root)).toThrow(/MINIMAX_CN_API_KEY=/u)
  })

  it('finds assignments split across chunk boundaries in large archives', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-secrets-chunk-'))
    roots.push(root)
    // The scan reads 4 MiB at a time; the marker starts 5 bytes before the
    // first chunk boundary so only the overlap logic can catch it.
    const before = Buffer.alloc(4 * 1024 * 1024 - 5, 0x61)
    const marker = Buffer.from('MINIMAX_CN_API_KEY=x\n', 'utf8')
    await writeFile(join(root, 'app.asar'), Buffer.concat([before, marker]))
    expect(() => verifyNoRuntimeSecrets(root)).toThrow(/MINIMAX_CN_API_KEY=/u)
  })
})
