import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspectBackendEnvironment, type BinaryChecker } from '../src/main/backend-diagnostics'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-doctor-'))
  const resourcesRoot = join(root, 'resources')
  const runtimeRoot = join(root, 'runtime')
  const runtimePipeline = join(runtimeRoot, 'pipeline')
  const dataDir = join(runtimeRoot, 'data')
  for (const dir of [join(resourcesRoot, 'pipeline', 'src'), join(runtimePipeline, 'src'), runtimeRoot]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(resourcesRoot, 'pipeline', 'src', 'main.mjs'), '')
  writeFileSync(join(runtimePipeline, 'src', 'main.mjs'), '')
  const configPath = join(runtimeRoot, 'config.json')
  writeFileSync(configPath, JSON.stringify({ server: { port: 4770 } }))
  return { root, resourcesRoot, runtimeRoot, runtimePipeline, configPath, dataDir }
}

const okBinary: BinaryChecker = (_binary, _args) => ({ ok: true, detail: 'ok 1.0' })

describe('inspectBackendEnvironment', () => {
  it('passes when bundled resources, runtime copy, config and binaries are present', () => {
    const files = fixture()
    try {
      const report = inspectBackendEnvironment({
        ...files,
        port: 4770,
        pipelineNode: process.execPath,
        binaryCheck: okBinary
      })
      expect(report.ok).toBe(true)
      expect(report.checks.map(check => check.id)).toEqual([
        'bundle', 'runtime-pipeline', 'runtime-node', 'config', 'data-dir', 'ffmpeg', 'ffprobe', 'port'
      ])
      expect(report.checks.find(check => check.id === 'port')?.detail).toContain('4770')
    } finally {
      rmSync(files.root, { recursive: true, force: true })
    }
  })

  it('reports missing pieces with actionable hints', () => {
    const files = fixture()
    try {
      writeFileSync(files.configPath, 'not-json')
      rmSync(join(files.runtimePipeline, 'src', 'main.mjs'))
      const report = inspectBackendEnvironment({
        ...files,
        port: 4770,
        pipelineNode: join(files.root, 'missing-node'),
        binaryCheck: (binary) => binary === 'ffprobe' ? { ok: false, detail: '未找到' } : { ok: true, detail: 'ok' }
      })
      expect(report.ok).toBe(false)
      const failed = report.checks.filter(check => !check.ok).map(check => check.id)
      expect(failed).toEqual(expect.arrayContaining(['runtime-pipeline', 'runtime-node', 'config', 'ffprobe']))
      const config = report.checks.find(check => check.id === 'config')
      expect(config?.detail).toContain('JSON')
      expect(config?.hint).toBeTruthy()
      const ffprobe = report.checks.find(check => check.id === 'ffprobe')
      expect(ffprobe?.hint).toContain('FFmpeg')
    } finally {
      rmSync(files.root, { recursive: true, force: true })
    }
  })

  it('defaults binary checking to the platform executable and fails cleanly for missing tools', () => {
    const files = fixture()
    try {
      const report = inspectBackendEnvironment({
        ...files,
        port: 4770,
        pipelineNode: process.execPath,
        binaryCheck: (binary, _args, platform) => {
          expect(platform).toBe(process.platform)
          return { ok: false, detail: `missing ${binary}` }
        }
      })
      expect(report.checks.find(check => check.id === 'ffmpeg')?.ok).toBe(false)
    } finally {
      rmSync(files.root, { recursive: true, force: true })
    }
  })
})
