import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { projectRoot } from './patch-path'
import { electronNodeExecutable } from '../src/main/runtime/electron-node-executable'
import {
  choosePipelinePort,
  compareVersions,
  effectivePipelinePort,
  isPortFree,
  isRemoteUpToDate,
  normalizePort,
  parseProcessesFile,
  resolveDdrEnv
} from '../src/main/backend-service-helpers'

describe('douyin-pipeline self-contained backend and plugin integration', () => {
  it('bundles douyin-pipeline-backend and dsh-douyin-pipeline inside packages/ for standalone builds', async () => {
    expect(existsSync(join(projectRoot, 'packages', 'douyin-pipeline-backend', 'src', 'main.mjs'))).toBe(true)
    expect(existsSync(join(projectRoot, 'packages', 'douyin-pipeline-backend', 'package-lock.json'))).toBe(true)
    expect(existsSync(join(projectRoot, 'packages', 'dsh-douyin-pipeline', 'lib', 'index.js'))).toBe(true)
    expect(existsSync(join(projectRoot, 'packages', 'dsh-douyin-pipeline', 'skills', 'hook-lab', 'SKILL.md'))).toBe(true)

    const pluginPkg = JSON.parse(
      await readFile(join(projectRoot, 'packages', 'dsh-douyin-pipeline', 'package.json'), 'utf8')
    ) as { devDependencies?: unknown; version: string }
    expect(pluginPkg.devDependencies).toBeUndefined()
    const hostLock = JSON.parse(await readFile(join(projectRoot, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string }>
    }
    expect(pluginPkg.version).toMatch(/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u)
    expect(pluginPkg.version).toBe(hostLock.packages['packages/dsh-douyin-pipeline']?.version)
  })

  it('resolves macOS Electron Helper executable for node-mode child processes', () => {
    const macMain = '/Applications/3COOL.app/Contents/MacOS/3COOL'
    expect(electronNodeExecutable(macMain, 'darwin')).toBe(
      '/Applications/3COOL.app/Contents/Frameworks/3COOL Helper.app/Contents/MacOS/3COOL Helper'
    )
    const winMain = 'C:\\Program Files\\3COOL\\3COOL.exe'
    expect(electronNodeExecutable(winMain, 'win32')).toBe(winMain)
  })
})

describe('backend-service DDR env resolution', () => {
  it('passes an empty env when DDR is not configured (pipeline auto-locates it)', () => {
    const result = resolveDdrEnv({ command: '', cwd: '', home: '' })
    expect(result.env).toEqual({})
    expect(result.error).toBeUndefined()
  })

  it('maps command/cwd/home to PIPELINE_DDR_* env vars for the pipeline', () => {
    const result = resolveDdrEnv({
      command: '/usr/local/bin/node',
      cwd: '/Users/me/Downloads/DouyinDataReview',
      home: '/Users/me/Downloads/douyin-data-review-research/DouyinDataReview'
    })
    expect(result.env).toEqual({
      PIPELINE_DDR_COMMAND: '/usr/local/bin/node',
      PIPELINE_DDR_CWD: '/Users/me/Downloads/DouyinDataReview',
      PIPELINE_DDR_HOME: '/Users/me/Downloads/douyin-data-review-research/DouyinDataReview'
    })
    expect(result.error).toBeUndefined()
  })

  it('rejects legacy shell commands with whitespace or metacharacters without executing them', () => {
    for (const command of ['node server.mjs --port 4765', 'bash -c "x"', 'npm start && rm -rf /', 'a|b', 'a;b', '$(id)']) {
      const result = resolveDdrEnv({ command, cwd: '', home: '' })
      expect(result.error).toBeTruthy()
      expect(result.env.PIPELINE_DDR_COMMAND).toBeUndefined()
    }
  })

  it('rejects relative cwd/home values', () => {
    expect(resolveDdrEnv({ command: '', cwd: 'relative/path', home: '' }).error).toBeTruthy()
    expect(resolveDdrEnv({ command: '', cwd: '', home: 'ddr' }).error).toBeTruthy()
    // Windows 盘符路径视为绝对路径
    expect(resolveDdrEnv({ command: '', cwd: 'C:\\ddr', home: '' }).error).toBeUndefined()
  })
})

describe('backend-service processes.json parsing', () => {
  it('accepts a well-formed record', () => {
    const record = parseProcessesFile({ pipeline: { pid: 1234, entry: '/app/backend/pipeline/src/main.mjs', startedAt: '2026-12-04T00:00:00.000Z' } })
    expect(record?.pipeline).toEqual({ pid: 1234, entry: '/app/backend/pipeline/src/main.mjs', startedAt: '2026-12-04T00:00:00.000Z' })
  })

  it('keeps a valid recorded port and drops a malformed one', () => {
    expect(parseProcessesFile({ pipeline: { pid: 1234, entry: '/x', port: 4773 } })?.pipeline?.port).toBe(4773)
    expect(parseProcessesFile({ pipeline: { pid: 1234, entry: '/x', port: '4773' } })?.pipeline?.port).toBeUndefined()
    expect(parseProcessesFile({ pipeline: { pid: 1234, entry: '/x', port: 0 } })?.pipeline?.port).toBeUndefined()
  })

  it('treats malformed records as absent so a stale file never blocks a fresh spawn', () => {
    expect(parseProcessesFile(undefined)).toBeUndefined()
    expect(parseProcessesFile('junk')).toBeUndefined()
    expect(parseProcessesFile({ pipeline: { pid: '12', entry: '/x' } })).toBeUndefined()
    expect(parseProcessesFile({ pipeline: { pid: 0, entry: '/x' } })).toBeUndefined()
    expect(parseProcessesFile({ pipeline: { pid: -5, entry: '/x' } })).toBeUndefined()
    expect(parseProcessesFile({ pipeline: { pid: 12 } })).toBeUndefined()
  })
})

describe('backend-service pipeline version handshake', () => {
  it('compares numeric segments', () => {
    expect(compareVersions('0.5.1', '0.5.0')).toBeGreaterThan(0)
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('1.0', '1.0.0')).toBe(0)
    expect(compareVersions('0.5.0', '0.5.0')).toBe(0)
  })

  it('flags an older healthy pipeline and an apiVersion below 2', () => {
    expect(isRemoteUpToDate({ ok: true, version: '0.4.9', apiVersion: 2 }, '0.5.0')).toEqual({ upToDate: false, reason: 'version' })
    expect(isRemoteUpToDate({ ok: true, version: '0.5.0', apiVersion: 1 }, '0.5.0')).toEqual({ upToDate: false, reason: 'api_version' })
  })

  it('accepts an equal-or-newer pipeline and tolerates a missing version when apiVersion qualifies', () => {
    expect(isRemoteUpToDate({ ok: true, version: '0.5.0', apiVersion: 2 }, '0.5.0').upToDate).toBe(true)
    expect(isRemoteUpToDate({ ok: true, version: '0.6.0', apiVersion: 3 }, '0.5.0').upToDate).toBe(true)
    expect(isRemoteUpToDate({ ok: true, apiVersion: 2 }, '0.5.0').upToDate).toBe(true)
    expect(isRemoteUpToDate({ ok: false }, '0.5.0')).toEqual({ upToDate: false, reason: 'unreachable' })
  })
})

describe('backend-service pipeline port normalization', () => {
  it('keeps valid ports and drops junk so hand-edited settings cannot break probing', () => {
    expect(normalizePort(4770)).toBe(4770)
    expect(normalizePort(1)).toBe(1)
    expect(normalizePort(65535)).toBe(65535)
    expect(normalizePort('4770')).toBeUndefined()
    expect(normalizePort(0)).toBeUndefined()
    expect(normalizePort(-1)).toBeUndefined()
    expect(normalizePort(70000)).toBeUndefined()
    expect(normalizePort(4770.5)).toBeUndefined()
    expect(normalizePort(undefined)).toBeUndefined()
  })

  it('exposes the active port when resolved and falls back to the configured port', () => {
    expect(effectivePipelinePort(4770)).toBe(4770)
    expect(effectivePipelinePort(4770, undefined)).toBe(4770)
    expect(effectivePipelinePort(4770, 4773)).toBe(4773)
  })
})

describe('backend-service pipeline port fallback', () => {
  function listenOn(port: number): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer()
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => resolve(server))
    })
  }

  function closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()))
  }

  async function holdEphemeral(): Promise<{ port: number; release: () => Promise<void> }> {
    const server = await listenOn(0)
    const port = (server.address() as AddressInfo).port
    return { port, release: () => closeServer(server) }
  }

  // 用 net.createServer 真实占住目标端口；端口已被 launchd 等外部服务占用时视为前提已满足。
  async function holdIfFree(port: number): Promise<() => Promise<void>> {
    if (!(await isPortFree(port))) return async () => undefined
    const server = await listenOn(port)
    return () => closeServer(server)
  }

  it('reports an occupied port as unavailable and a released one as free', async () => {
    const { port, release } = await holdEphemeral()
    expect(await isPortFree(port)).toBe(false)
    await release()
    expect(await isPortFree(port)).toBe(true)
  })

  it('falls back past 4770 when it is genuinely occupied', async () => {
    const release = await holdIfFree(4770)
    const port4771Free = await isPortFree(4771)
    try {
      const chosen = await choosePipelinePort(4770)
      expect(chosen).toBeGreaterThanOrEqual(4771)
      expect(chosen).toBeLessThanOrEqual(4789)
      // 依次探测取第一个空闲端口：4771 空闲时必须正好落在 4771
      if (port4771Free) expect(chosen).toBe(4771)
    } finally {
      await release()
    }
  })

  it('returns to the preferred port once it becomes free again (no sticky drift)', async () => {
    const { port, release } = await holdEphemeral()
    const plusOneFree = await isPortFree(port + 1)
    try {
      const chosen = await choosePipelinePort(port)
      if (plusOneFree) expect(chosen).toBe(port + 1)
      else expect(chosen).toBeGreaterThan(port)
    } finally {
      await release()
    }
    expect(await choosePipelinePort(port)).toBe(port)
  })

  it('scans preferred+1..preferred+span in order and gives up when all are busy', async () => {
    // 首选空闲直接用它
    expect(await choosePipelinePort(4770, async () => true)).toBe(4770)
    // 全部 20 个端口（含首选）被占时返回 undefined
    const busy = new Set(Array.from({ length: 20 }, (_, offset) => 4770 + offset))
    const isFree = async (port: number) => !busy.has(port)
    expect(await choosePipelinePort(4770, isFree)).toBeUndefined()
    // 依次取第一个空闲：4789 释放后正好选中它
    busy.delete(4789)
    expect(await choosePipelinePort(4770, isFree)).toBe(4789)
    busy.add(4789)
    // 回退跨度外的端口不参与选择
    expect(await choosePipelinePort(4770, async (port) => port === 4790)).toBeUndefined()
  })
})

// BackendService 单例依赖 electron 的 app/ipcMain；仅 mock 这两个面，
// 走公开入口（status / installIpc 注册的 set-enabled 处理器）验证 chosenPort 持久化与端口暴露。
const electronMock = vi.hoisted(() => ({
  userDataDir: '',
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>()
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => projectRoot,
    getPath: () => electronMock.userDataDir
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      electronMock.ipcHandlers.set(channel, handler)
    }
  }
}))

describe('backend-service chosenPort persistence and status port', () => {
  let setEnabled: ((event: unknown, enabled: unknown) => Promise<unknown>) | undefined
  let settingsFile: string

  beforeAll(async () => {
    electronMock.userDataDir = await mkdtemp(join(tmpdir(), 'dsh-backend-service-'))
    settingsFile = join(electronMock.userDataDir, 'backend', 'backend.json')
    const { backendService } = await import('../src/main/backend-service')
    backendService.installIpc()
    const handler = electronMock.ipcHandlers.get('backend:set-enabled')
    expect(typeof handler).toBe('function')
    setEnabled = handler as typeof setEnabled
  })

  afterAll(async () => {
    await rm(electronMock.userDataDir, { recursive: true, force: true })
  })

  it('status exposes the configured port before any resolution', async () => {
    const { backendService } = await import('../src/main/backend-service')
    const status = await backendService.status()
    expect(status.pipeline.port).toBe(4770)
  })

  it('persists a recorded chosenPort across settings saves', async () => {
    await mkdir(dirname(settingsFile), { recursive: true })
    await writeFile(settingsFile, JSON.stringify({ enabled: true, pipelinePort: 4770, chosenPort: 4773 }))
    await setEnabled?.(null, false)
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(saved.enabled).toBe(false)
    expect(saved.chosenPort).toBe(4773)
  })

  it('drops a malformed chosenPort (and pipelinePort) when loading settings', async () => {
    await writeFile(settingsFile, JSON.stringify({ enabled: true, pipelinePort: 'junk', chosenPort: 'junk' }))
    await setEnabled?.(null, false)
    const saved = JSON.parse(await readFile(settingsFile, 'utf8'))
    expect(saved.enabled).toBe(false)
    expect(saved.pipelinePort).toBe(4770)
    expect('chosenPort' in saved).toBe(false)
  })
})
