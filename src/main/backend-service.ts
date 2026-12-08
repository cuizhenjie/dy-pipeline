import { app, ipcMain } from 'electron'
import { type ChildProcess } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  backendNodeExecutable,
  choosePipelinePort,
  effectivePipelinePort,
  isRemoteUpToDate,
  normalizePort,
  parseProcessesFile,
  pipelineCommandMatchesEntry,
  pipelinePidAlive,
  PIPELINE_PORT_FALLBACK_SPAN,
  resolveDdrEnv,
  spawnPipelineProcess,
  terminatePipelineProcess,
  type ProcessesFile,
  type RemoteVersionProbe
} from './backend-service-helpers'

export interface BackendStatus {
  enabled: boolean
  pipeline: { managed: boolean; healthy: boolean; version?: string; upToDate: boolean; port: number }
  collector: { configured: boolean; healthy: boolean; url: string; managedBy: 'pipeline' }
  redfoxConfigured: boolean
  lastError?: string
}

interface BackendSettings {
  enabled: boolean
  pipelinePort: number
  // 上一/当前会话实际监听的端口（端口回退时与 pipelinePort 不同），仅作记录与诊断。
  chosenPort?: number
  collectorUrl: string
  dataDir: string
  redfoxApiKey: string
  ddr: { command: string; cwd: string; home?: string }
}

const DEFAULTS: BackendSettings = {
  enabled: true,
  pipelinePort: 4770,
  collectorUrl: 'http://127.0.0.1:4765',
  dataDir: '',
  redfoxApiKey: '',
  ddr: { command: '', cwd: '', home: '' }
}

// 管道拉起失败后的重启退避：最小 5 秒，翻倍至 60 秒上限。
const RESTART_MIN_GAP_MS = 5_000
const RESTART_MAX_GAP_MS = 60_000

function readJson(file: string): Record<string, any> | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

class BackendService {
  private settings: BackendSettings = DEFAULTS
  private pipelineChild?: ChildProcess
  private adoptedPid?: number
  // 本次会话实际生效的端口（接管或回退选定）；未解析时回落 settings.pipelinePort。
  private activePort?: number
  // 端口决定（本次拉起实际使用的端口）：start() 建、选定时结算；resolvePort 等它，
  // 避免与并行拉起各自探测选出不同端口（build 8 实测宿主 4772 / 管道 4771 分叉）。
  private portDecision?: Promise<number | undefined>
  private resolvePortDecision?: (port: number | undefined) => void
  private timer?: NodeJS.Timeout
  private ipcInstalled = false
  private lastError?: string
  private lastSpawnAttemptAt = 0
  private restartBackoffMs = RESTART_MIN_GAP_MS
  private bundledVersionCache?: string

  private get resourcesRoot(): string {
    return app.isPackaged
      ? join(process.resourcesPath, 'backend')
      : join(app.getAppPath(), 'build', 'backend')
  }

  private get runtimeRoot(): string {
    return join(app.getPath('userData'), 'backend')
  }

  private get runtimePipeline(): string {
    return join(this.runtimeRoot, 'pipeline')
  }

  private get configPath(): string {
    return join(this.runtimeRoot, 'config.json')
  }

  private get processesPath(): string {
    return join(this.runtimeRoot, 'processes.json')
  }

  private get dataDir(): string {
    return this.settings.dataDir ? this.settings.dataDir : join(this.runtimeRoot, 'data')
  }

  private get settingsPath(): string {
    return join(this.runtimeRoot, 'backend.json')
  }

  // 实际生效端口：接管/回退选定后可能不同于首选端口；健康检查、config.json 与 status 都用它。
  private get pipelinePort(): number {
    return effectivePipelinePort(this.settings.pipelinePort, this.activePort)
  }

  // 内置管道版本（版本握手的基准）；读不到按 0.0.0，比较时放行远端。
  private get bundledVersion(): string {
    if (this.bundledVersionCache) return this.bundledVersionCache
    const manifest = readJson(join(this.resourcesRoot, 'pipeline', 'package.json'))
    const version = typeof manifest?.version === 'string' ? manifest.version : '0.0.0'
    this.bundledVersionCache = version
    return version
  }

  installIpc(): void {
    if (this.ipcInstalled) return
    this.ipcInstalled = true
    ipcMain.handle('backend:status', () => this.status())
    ipcMain.handle('backend:start', () => this.setEnabled(true))
    ipcMain.handle('backend:stop', () => this.setEnabled(false))
    ipcMain.handle('backend:set-enabled', (_event, enabled: unknown) => this.setEnabled(enabled === true))
    ipcMain.handle('backend:configure', (_event, patch: unknown) => this.configure(patch))
  }

  // 供宿主在构建插件环境（PIPELINE_BASE_URL）前解析端口：只探测，不拉起、不终止任何进程。
  // 已有实际端口（接管/已拉起）时直接返回它；后端停用时返回 undefined（插件回落默认端口）。
  async resolvePort(): Promise<number | undefined> {
    this.settings = this.loadSettings()
    if (!this.settings.enabled) return undefined
    if (this.activePort !== undefined) return this.activePort
    // start() 正在并行拉起：等它选定端口，而不是自己再做一次时点探测——两次并发探测
    // 可能选出不同端口，宿主就会指向一个永远不会有管道的端口（build 8 实测宿主 4772 /
    // 管道 4771 分叉，页面所有请求 502）。
    if (this.portDecision) return this.portDecision
    return choosePipelinePort(this.settings.pipelinePort)
  }

  // 本次会话实际生效的端口（接管/回退选定后可能不同于配置端口）；尚未解析时为 undefined。
  activePipelinePort(): number | undefined {
    return this.activePort
  }

  async start(): Promise<BackendStatus> {
    this.installIpc()
    this.settings = this.loadSettings()
    if (!this.settings.enabled) return this.status()

    // 端口决定的「唯一权威」：prepare/adopt/spawn 任一出口都结算；resolvePort 等它，
    // 避免与并行拉起各自探测选出不同端口（build 8 实测宿主 4772 / 管道 4771 分叉）。
    // prepare 之前就建好：prepare 失败也要结算（评审 J3）。
    this.portDecision = new Promise<number | undefined>((resolve) => { this.resolvePortDecision = resolve })
    try {
      this.prepare()
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      console.warn('[backend]', this.lastError)
      // prepare 失败时不会有任何管道，结算为 undefined 让 resolvePort 不注入死端口。
      this.settlePortDecision(undefined)
      return this.status()
    }

    await this.adoptOrSpawn()
    this.beginPolling()
    return this.status()
  }

  async stop(): Promise<BackendStatus> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    const pid = this.livePipelinePid()
    this.pipelineChild = undefined
    this.adoptedPid = undefined
    this.activePort = undefined
    this.settlePortDecision(undefined)
    if (pid !== undefined) await terminatePipelineProcess(pid)
    this.removeProcessesFile()
    return this.status()
  }

  async status(): Promise<BackendStatus> {
    const probe = await this.probePipeline()
    this.applyProbe(probe)
    const collectorHealthy = await this.collectorHealthy()
    return {
      enabled: this.settings.enabled,
      pipeline: {
        managed: this.livePipelinePid() !== undefined,
        healthy: probe.ok,
        version: probe.version,
        upToDate: isRemoteUpToDate(probe, this.bundledVersion).upToDate,
        port: this.pipelinePort
      },
      collector: {
        configured: this.settings.ddr.command.trim().length > 0 || Boolean(this.settings.ddr.home?.trim()),
        healthy: collectorHealthy,
        url: this.settings.collectorUrl,
        managedBy: 'pipeline'
      },
      redfoxConfigured: Boolean((process.env.REDFOX_API_KEY || this.settings.redfoxApiKey || '').trim()),
      lastError: this.lastError
    }
  }

  private async configure(rawPatch: unknown): Promise<BackendStatus> {
    if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) {
      throw new Error('Invalid backend configuration patch')
    }
    const patch = rawPatch as Record<string, unknown>
    const current = this.loadSettings()
    const next: BackendSettings = {
      ...current,
      ddr: { ...current.ddr }
    }
    if (typeof patch.collectorUrl === 'string' && patch.collectorUrl.trim()) {
      const parsed = new URL(patch.collectorUrl.trim())
      if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
        throw new Error('collectorUrl must be a local HTTP origin')
      }
      next.collectorUrl = parsed.origin
    }
    if (typeof patch.pipelinePort === 'number' && Number.isInteger(patch.pipelinePort) && patch.pipelinePort > 0 && patch.pipelinePort <= 65535) {
      next.pipelinePort = patch.pipelinePort
    }
    if (typeof patch.redfoxApiKey === 'string') {
      next.redfoxApiKey = patch.redfoxApiKey.trim()
    }
    if (patch.ddr && typeof patch.ddr === 'object' && !Array.isArray(patch.ddr)) {
      const ddrPatch = patch.ddr as Record<string, unknown>
      if (typeof ddrPatch.command === 'string') next.ddr.command = ddrPatch.command
      if (typeof ddrPatch.cwd === 'string') next.ddr.cwd = ddrPatch.cwd
      if (typeof ddrPatch.home === 'string') next.ddr.home = ddrPatch.home
    }
    this.settings = next
    this.saveSettings()
    if (this.settings.enabled) {
      await this.stop()
      return this.start()
    }
    return this.status()
  }

  private async setEnabled(enabled: boolean): Promise<BackendStatus> {
    this.settings = { ...this.loadSettings(), enabled }
    this.saveSettings()
    return enabled ? this.start() : this.stop()
  }

  private loadSettings(): BackendSettings {
    const raw = readJson(this.settingsPath) ?? {}
    const { pipelinePort, chosenPort, ...rest } = raw
    const settings: BackendSettings = {
      ...DEFAULTS,
      ...rest,
      pipelinePort: normalizePort(pipelinePort) ?? DEFAULTS.pipelinePort,
      ddr: { ...DEFAULTS.ddr, ...(rest.ddr ?? {}) }
    }
    const recorded = normalizePort(chosenPort)
    if (recorded !== undefined) settings.chosenPort = recorded
    return settings
  }

  private saveSettings(): void {
    mkdirSync(this.runtimeRoot, { recursive: true })
    writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2))
  }

  private prepare(): void {
    const sourcePipeline = join(this.resourcesRoot, 'pipeline')
    if (!existsSync(join(sourcePipeline, 'src', 'main.mjs'))) {
      throw new Error(`未找到内置的 pipeline（${sourcePipeline}）。请先执行 npm run backend:prepare 再打包。`)
    }

    const sourceManifest = readJson(join(this.resourcesRoot, 'manifest.json'))
    const runtimeManifest = readJson(join(this.runtimeRoot, 'manifest.json'))
    const stale = !runtimeManifest || runtimeManifest.builtAt !== sourceManifest?.builtAt

    mkdirSync(this.runtimeRoot, { recursive: true })
    if (stale) {
      rmSync(this.runtimePipeline, { recursive: true, force: true })
      cpSync(sourcePipeline, this.runtimePipeline, { recursive: true })

      // Windows 的独立 node.exe 与 pipeline 一起同步；升级后旧运行时不再复用。
      const sourceRuntime = join(this.resourcesRoot, 'runtime')
      const targetRuntime = join(this.runtimeRoot, 'runtime')
      rmSync(targetRuntime, { recursive: true, force: true })
      if (existsSync(sourceRuntime)) cpSync(sourceRuntime, targetRuntime, { recursive: true })

      writeFileSync(join(this.runtimeRoot, 'manifest.json'), JSON.stringify(sourceManifest ?? {}, null, 2))
    }

    if (process.platform === 'win32' && !existsSync(join(this.runtimeRoot, 'runtime', 'node.exe'))) {
      throw new Error('未找到 Windows 独立 node.exe：请使用 Node >= 24 执行 npm run backend:prepare 后重新打包')
    }

    mkdirSync(this.dataDir, { recursive: true })
    this.ensureConfig(this.settings.pipelinePort)
  }

  private ensureConfig(port: number): void {
    if (!existsSync(this.configPath)) {
      const example = join(this.runtimePipeline, 'config.example.json')
      if (existsSync(example)) cpSync(example, this.configPath)
      else writeFileSync(this.configPath, JSON.stringify({}, null, 2))
    }
    const raw = readJson(this.configPath) ?? {}
    raw.server = { ...(raw.server ?? {}), port }
    raw.collector = { ...(raw.collector ?? {}), baseUrl: this.settings.collectorUrl }
    writeFileSync(this.configPath, JSON.stringify(raw, null, 2))
  }

  // /health 握手：ok 需要 body.ok === true；版本与 apiVersion 用于旧版提示。
  // 默认探测实际生效端口；接管时按候选端口显式传入。
  private async probePipeline(port: number = this.pipelinePort): Promise<RemoteVersionProbe> {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) })
      if (!response.ok) return { ok: false }
      const body = (await response.json().catch(() => undefined)) as
        { ok?: unknown; pipelineVersion?: unknown; apiVersion?: unknown } | undefined
      return {
        ok: body?.ok === true,
        version: typeof body?.pipelineVersion === 'string' ? body.pipelineVersion : undefined,
        apiVersion: typeof body?.apiVersion === 'number' ? body.apiVersion : undefined
      }
    } catch {
      return { ok: false }
    }
  }

  private async collectorHealthy(): Promise<boolean> {
    try {
      const response = await fetch(`${this.settings.collectorUrl}/v1/health`, { signal: AbortSignal.timeout(1500) })
      if (!response.ok) return false
      const body = (await response.json().catch(() => undefined)) as { ok?: unknown } | undefined
      return body?.ok === true
    } catch {
      return false
    }
  }

  // 旧版提示（只报告，不动外部进程）。健康且最新时清除 lastError。
  private applyProbe(probe: RemoteVersionProbe): void {
    const verdict = isRemoteUpToDate(probe, this.bundledVersion)
    if (probe.ok && verdict.upToDate) {
      this.lastError = undefined
      return
    }
    if (probe.ok && verdict.reason) {
      this.lastError = `端口 ${this.pipelinePort} 上运行的是旧版管道 v${probe.version ?? '未知'}（内置 v${this.bundledVersion}），部分面板功能不可用，请重启该管道服务`
    }
  }

  // 孤儿接管：processes.json 里记录的 pid 仍存活且命令行确为我们拉起的入口时，
  // 健康且版本兼容则收养（退出时由 stop() 终止），否则终止后重新拉起。
  // 记录过端口的上一实例优先按该端口握手（端口回退后它不在首选端口上）；
  // 首选端口被自家上一实例占用且健康时沿用，不重复拉起。
  private async adoptOrSpawn(): Promise<void> {
    const record = parseProcessesFile(this.readProcessesFile())
    const entry = record?.pipeline?.entry
    const pid = record?.pipeline?.pid
    const recordedPort = record?.pipeline?.port
    if (pid !== undefined && entry && pipelinePidAlive(pid) && pipelineCommandMatchesEntry(pid, entry)) {
      const ports = recordedPort !== undefined && recordedPort !== this.settings.pipelinePort
        ? [recordedPort, this.settings.pipelinePort]
        : [this.settings.pipelinePort]
      for (const port of ports) {
        const probe = await this.probePipeline(port)
        const verdict = isRemoteUpToDate(probe, this.bundledVersion)
        if (probe.ok && verdict.upToDate) {
          this.adoptedPid = pid
          this.activePort = port
          if (this.settings.chosenPort !== port) {
            this.settings.chosenPort = port
            this.saveSettings()
          }
          // 保持 config.json 与接管实例的实际端口一致（prepare 阶段写入的是首选端口）。
          this.ensureConfig(port)
          this.applyProbe(probe)
          this.settlePortDecision(port)
          console.log('[backend] 已接管既有管道进程 pid', pid, '端口', port)
          return
        }
      }
      console.warn('[backend] 既有管道进程 pid', pid, '版本过旧或不健康，终止后重新拉起')
      await terminatePipelineProcess(pid)
    }
    this.removeProcessesFile()
    await this.spawnPipeline()
  }

  private readProcessesFile(): unknown {
    return readJson(this.processesPath)
  }

  private removeProcessesFile(): void {
    try {
      rmSync(this.processesPath, { force: true })
    } catch { /* 忽略：文件不存在或不可删 */ }
  }

  private writeProcessesFile(pid: number, entry: string, port: number): void {
    try {
      const record: ProcessesFile = { pipeline: { pid, entry, startedAt: new Date().toISOString(), port } }
      writeFileSync(this.processesPath, JSON.stringify(record, null, 2))
    } catch { /* 记录失败不影响运行 */ }
  }

  private livePipelinePid(): number | undefined {
    if (this.pipelineChild && this.pipelineChild.exitCode === null && this.pipelineChild.pid) return this.pipelineChild.pid
    if (this.adoptedPid !== undefined && pipelinePidAlive(this.adoptedPid)) return this.adoptedPid
    return undefined
  }

  // 结算端口决定；重复调用/无等待方都是安全空操作。
  private settlePortDecision(port: number | undefined): void {
    this.resolvePortDecision?.(port)
    this.resolvePortDecision = undefined
  }

  // Windows 必须用随包分发的独立 node.exe：复用 3COOL.exe 会锁住安装目录，
  // 导致覆盖安装/自动更新报 Windows 错误码 80。macOS 仍用 Electron Helper。
  private pipelineNodeExecutable(): string {
    if (process.platform === 'win32') {
      const runtime = join(this.runtimeRoot, 'runtime', 'node.exe')
      if (existsSync(runtime)) return runtime
      throw new Error(`未找到 Windows 独立 node.exe：${runtime}`)
    }
    return backendNodeExecutable(process.execPath, app.isPackaged)
  }

  private async spawnPipeline(): Promise<void> {
    if (this.livePipelinePid() !== undefined) return
    const entry = join(this.runtimePipeline, 'src', 'main.mjs')
    if (!existsSync(entry)) {
      this.lastError = `pipeline 入口不存在：${entry}`
      this.settlePortDecision(undefined)
      return
    }
    // 端口选择：首选端口空闲则直接用（上次回退后首选端口恢复空闲时即回到首选）；
    // 被外部占用（如本机 launchd 服务）则依次探测 +1..+19 取第一个空闲端口。
    const chosen = await choosePipelinePort(this.settings.pipelinePort)
    if (chosen === undefined) {
      this.lastError = `端口 ${this.settings.pipelinePort}-${this.settings.pipelinePort + PIPELINE_PORT_FALLBACK_SPAN} 均被占用，无法启动管道`
      console.warn('[backend]', this.lastError)
      this.settlePortDecision(undefined)
      return
    }
    this.activePort = chosen
    this.settlePortDecision(chosen)
    this.settings.chosenPort = chosen
    this.saveSettings()
    // 管道进程启动时读取 config.server.port；回退端口必须先落盘再拉起。
    this.ensureConfig(chosen)
    // DDR 由管道托管：只经环境变量传配置，桌面端绝不直接 spawn 采集器。
    const ddrEnv = resolveDdrEnv(this.settings.ddr)
    if (ddrEnv.error) {
      this.lastError = ddrEnv.error
      console.warn('[backend] 采集助手配置被拒绝：', ddrEnv.error)
    }
    const redfoxKey = (process.env.REDFOX_API_KEY || this.settings.redfoxApiKey || '').trim()
    // 子进程的实际启动/终止集中在 backend-service-helpers（argv 数组，不经过 shell）。
    let child: ChildProcess
    try {
      child = spawnPipelineProcess({
        command: this.pipelineNodeExecutable(),
        args: [entry],
        cwd: this.runtimePipeline,
        env: {
          ...process.env,
          ...(process.platform === 'win32' ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
          PIPELINE_CONFIG: this.configPath,
          PIPELINE_DATA_DIR: this.dataDir,
          PIPELINE_COLLECTOR_URL: this.settings.collectorUrl,
          // 由管道托管 DDR 并在代码更新且空闲时自动重启加载新代码
          PIPELINE_SUPERVISED: '1',
          PIPELINE_EXIT_ON_STDIN_EOF: '1',
          ...ddrEnv.env,
          ...(redfoxKey ? { REDFOX_API_KEY: redfoxKey } : {})
        },
        onStdout: (chunk) => console.log('[backend:pipeline]', chunk.trimEnd()),
        onStderr: (chunk) => console.warn('[backend:pipeline]', chunk.trimEnd()),
        onExit: (code, signal) => {
          if (this.pipelineChild === child) this.pipelineChild = undefined
          console.log(`[backend:pipeline] 退出 code=${code} signal=${signal}`)
        }
      })
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      console.warn('[backend:pipeline]', this.lastError)
      // 选定的端口尚未真正监听：不能留给 status/resolvePort 指向死端口（评审 J2）。
      this.activePort = undefined
      this.settlePortDecision(undefined)
      return
    }
    this.pipelineChild = child
    this.lastSpawnAttemptAt = Date.now()
    if (child.pid) this.writeProcessesFile(child.pid, entry, chosen)
    this.lastError = undefined
    console.log('[backend] 已启动 pipeline', entry)
  }

  private beginPolling(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.pollTick().catch(() => undefined)
    }, 10_000)
    this.timer.unref()
  }

  // 10 秒轮询：健康探针 + 版本握手；不健康且没有存活子进程时按退避重启管道。
  private async pollTick(): Promise<void> {
    if (!this.settings.enabled) return
    const probe = await this.probePipeline()
    this.applyProbe(probe)
    if (probe.ok || this.livePipelinePid() !== undefined) {
      this.restartBackoffMs = RESTART_MIN_GAP_MS
      return
    }
    // 端口无健康响应且无存活子进程：按退避重新拉起（5s → 10s → … → 60s）。
    const earliest = this.lastSpawnAttemptAt + this.restartBackoffMs
    if (Date.now() < earliest) return
    this.lastSpawnAttemptAt = Date.now()
    console.warn('[backend] 管道不可达，按退避重新拉起（本次间隔', Math.round(this.restartBackoffMs / 1000), '秒）')
    this.restartBackoffMs = Math.min(this.restartBackoffMs * 2, RESTART_MAX_GAP_MS)
    await this.spawnPipeline()
  }
}

export const backendService = new BackendService()
