// backend-service 的纯函数助手：无 Electron 依赖，方便 vitest 直接测试。
// 桌面端不再直接 spawn DDR——只把配置经环境变量传给管道，由管道托管采集器。
// 子进程的启动/终止也集中在本模块：argv 数组、不经过 shell，是桌面端
// 唯一执行管道子进程的地方，便于审计。

import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { electronNodeExecutable } from './runtime/electron-node-executable'

export interface DdrSettings {
  command: string
  cwd: string
  home?: string
}

export interface DdrEnvResult {
  env: Record<string, string>
  error?: string
}

// shell 元字符 + 空白：现在只接受可执行文件路径，杜绝 CWE-78/88。
const SHELL_META = /[\s`$&|;<>()'"]/

export function resolveDdrEnv(ddr: DdrSettings): DdrEnvResult {
  const command = (ddr.command ?? '').trim()
  const result: DdrEnvResult = { env: {} }
  if (command) {
    if (SHELL_META.test(command)) {
      result.error = 'ddr.command 现在只接受可执行文件路径（不允许空格或 shell 元字符）；如需带参数请改用 ddr.home 指向含 collector/server.mjs 的采集助手源码目录'
      return result
    }
    result.env.PIPELINE_DDR_COMMAND = command
  }
  const cwd = (ddr.cwd ?? '').trim()
  if (cwd) {
    if (!isAbsolutePath(cwd)) {
      result.error = result.error ?? 'ddr.cwd 必须是绝对路径'
    } else {
      result.env.PIPELINE_DDR_CWD = cwd
    }
  }
  const home = (ddr.home ?? '').trim()
  if (home) {
    if (!isAbsolutePath(home)) {
      result.error = result.error ?? 'ddr.home 必须是绝对路径'
    } else {
      result.env.PIPELINE_DDR_HOME = home
    }
  }
  return result
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
}

export interface ProcessesFile {
  pipeline?: { pid: number; entry: string; startedAt?: string; port?: number }
}

// 解析 userData/backend/processes.json，字段非法时整体按不存在处理。
// port 是上一实例实际监听的端口（端口回退时与首选端口不同），非法值按缺失处理。
export function parseProcessesFile(raw: unknown): ProcessesFile | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const pipeline = (raw as Record<string, unknown>).pipeline
  if (!pipeline || typeof pipeline !== 'object' || Array.isArray(pipeline)) return undefined
  const { pid, entry, startedAt, port } = pipeline as Record<string, unknown>
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
  if (typeof entry !== 'string' || !entry.trim()) return undefined
  const recordedPort = normalizePort(port)
  return {
    pipeline: {
      pid,
      entry,
      ...(typeof startedAt === 'string' && startedAt ? { startedAt } : {}),
      ...(recordedPort !== undefined ? { port: recordedPort } : {})
    }
  }
}

// 数字段比较版本号（1.2.10 > 1.2.9）；无法解析的段按字符串比较。
export function compareVersions(a: string, b: string): number {
  const left = String(a ?? '').split('.')
  const right = String(b ?? '').split('.')
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    // 缺省的末尾段按 0 处理：1.0 与 1.0.0 相等
    const aPart = left[index] ?? '0'
    const bPart = right[index] ?? '0'
    const aNum = /^\d+$/.test(aPart) ? Number(aPart) : undefined
    const bNum = /^\d+$/.test(bPart) ? Number(bPart) : undefined
    if (aNum !== undefined && bNum !== undefined) {
      if (aNum !== bNum) return aNum < bNum ? -1 : 1
    } else if (aPart !== bPart) {
      return aPart < bPart ? -1 : 1
    }
  }
  return 0
}

export interface RemoteVersionProbe {
  ok: boolean
  version?: string
  apiVersion?: number
}

// 远端管道版本握手：apiVersion >= 2 且版本不低于内置版本才算最新。
export function isRemoteUpToDate(remote: RemoteVersionProbe, bundledVersion: string): { upToDate: boolean; reason?: string } {
  if (!remote.ok) return { upToDate: false, reason: 'unreachable' }
  if (typeof remote.apiVersion === 'number' && remote.apiVersion < 2) {
    return { upToDate: false, reason: 'api_version' }
  }
  if (typeof remote.version !== 'string' || !remote.version) {
    // 无法比较版本时按最新处理（apiVersion 已达标）
    return { upToDate: true }
  }
  if (!bundledVersion) return { upToDate: true }
  return compareVersions(remote.version, bundledVersion) >= 0
    ? { upToDate: true }
    : { upToDate: false, reason: 'version' }
}

// 探测本机端口当前是否可以绑定（与管道 server.listen('127.0.0.1') 的绑定形态一致）。
// 端口被占用（EADDRINUSE 等）或探测出错都视为不可用。
export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    const finish = (free: boolean) => {
      try {
        server.close(() => resolve(free))
      } catch {
        resolve(free)
      }
    }
    server.once('error', () => finish(false))
    server.listen(port, host, () => finish(true))
  })
}

// 插件未拿到 PIPELINE_BASE_URL 时使用的端口，必须和 packages/dsh-douyin-pipeline/lib/pipeline.js 的默认值一致。
export const PIPELINE_DEFAULT_PORT = 4770

// 首选端口被外部占用（如本机 launchd 服务）时的回退跨度：依次探测首选+1..+19。
export const PIPELINE_PORT_FALLBACK_SPAN = 19

// 健康探测与终止的时间预算。Harness 等待端口决定的时间必须盖住探测，
// 但不能按终止宽限来等：端口在 SIGTERM 之前就公布。
export const PIPELINE_HEALTH_PROBE_TIMEOUT_MS = 1_500
export const PIPELINE_TERMINATE_GRACE_MS = 8_000
export const PIPELINE_TERMINATE_KILL_WAIT_MS = 2_000
// 两次失败探测 + 余量。终止宽限不计入：见 planPipeline。
export const PIPELINE_PORT_DECISION_BUDGET_MS = PIPELINE_HEALTH_PROBE_TIMEOUT_MS * 2 + 5_000

export function isSelectablePipelinePort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

// 端口选择：首选端口被占时依次探测首选+1..+span，返回第一个空闲端口；都不可用返回 undefined。
// isFree 可注入便于单测；生产路径用 isPortFree 真实探测。每次选择都从首选端口重新开始，
// 因此首选端口重新空闲时自然回落到它（端口漂移不粘滞）。超过 65535 的偏移不再探测。
export async function choosePipelinePort(
  preferred: number,
  isFree: (port: number) => Promise<boolean> = isPortFree,
  span = PIPELINE_PORT_FALLBACK_SPAN
): Promise<number | undefined> {
  if (!isSelectablePipelinePort(preferred)) return undefined
  if (await isFree(preferred)) return preferred
  for (let offset = 1; offset <= span; offset += 1) {
    const port = preferred + offset
    if (!isSelectablePipelinePort(port)) break
    if (await isFree(port)) return port
  }
  return undefined
}

// 已经告诉 Harness 的端口必须沿用。首选端口后来空出来也不能改口，
// 否则 PIPELINE_BASE_URL 会指向一个没有管道的端口。
export async function nextPipelinePort(
  published: number | undefined,
  preferred: number,
  isFree: (port: number) => Promise<boolean> = isPortFree
): Promise<number | undefined> {
  if (published !== undefined) {
    if (!isSelectablePipelinePort(published)) return undefined
    return (await isFree(published)) ? published : undefined
  }
  return choosePipelinePort(preferred, isFree)
}

// 管道子进程会连外网、跑采集器。父进程的写令牌和模型密钥不能跟过去。
export const PIPELINE_CHILD_ENV_DENY = ['WORKBENCH_WRITE_TOKEN', 'MINIMAX_CN_API_KEY'] as const

export function pipelineChildEnvironment(
  parent: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parent }
  for (const key of PIPELINE_CHILD_ENV_DENY) delete env[key]
  return { ...env, ...overrides }
}

// status 暴露的端口：本次会话实际端口（接管/回退选定）优先，未解析时回落配置端口。
export function effectivePipelinePort(preferred: number, activePort?: number): number {
  return activePort ?? preferred
}

// 端口号归一化：1..65535 的整数原样返回，其余（手改的脏数据、字符串等）返回 undefined。
export function normalizePort(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined
}

// 以 node 模式运行管道子进程的可执行文件：打包态（macOS）用 Electron Helper，
// 其余情况用传入的主可执行文件。helper 不存在时回退主可执行文件。
export function backendNodeExecutable(execPath: string, useHelper: boolean, platform: NodeJS.Platform = process.platform): string {
  if (!useHelper || platform !== 'darwin') return execPath
  const helper = electronNodeExecutable(execPath, platform)
  return existsSync(helper) ? helper : execPath
}

export interface PipelineSpawnRequest {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void
}

// 校验并返回可执行文件路径：不存在直接抛错（对齐 pinggy-tunnel 的守护形态）。
function resolvePipelineCommand(command: string): string {
  if (!existsSync(command)) throw new Error(`pipeline 可执行文件不存在：${command}`)
  return command
}

// 启动管道子进程：command 必须是已存在的可执行文件路径，args 为 argv 数组，
// stdin 是打开的管道（父进程以 EOF 感知死亡），POSIX 下进入独立进程组。
export function spawnPipelineProcess(request: PipelineSpawnRequest): ChildProcess {
  const command: string = request.command
  const args: string[] = request.args
  const { cwd, env } = request
  if (typeof command !== 'string' || command.length === 0) throw new Error('pipeline 启动参数无效：command 必须是非空路径')
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('pipeline 启动参数无效：args 必须是字符串数组')
  const child = spawn(resolvePipelineCommand(command), args, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  if (request.onStdout) child.stdout?.on('data', (chunk) => request.onStdout?.(String(chunk)))
  if (request.onStderr) child.stderr?.on('data', (chunk) => request.onStderr?.(String(chunk)))
  if (request.onExit) child.on('exit', (code, signal) => request.onExit?.(code, signal))
  return child
}

// darwin/linux 用 ps 核对命令行里确有我们记录的入口路径；win32 跳过该核对。
export function pipelineCommandMatchesEntry(pid: number, entry: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === 'win32') return true
  try {
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    return command.includes(entry)
  } catch {
    return false
  }
}

export function pipelinePidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// 终止管道进程组并等待退出（宽限后 SIGKILL）。pid 必须先通过正整数校验。
export async function terminatePipelineProcess(pid: number, graceMs = PIPELINE_TERMINATE_GRACE_MS): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return
  // 用布尔量而不是直接比较 platform：避免 TS 对字面量联合类型过度收窄。
  const isWindows = process.platform === 'win32'
  try {
    if (isWindows) {
      // pid 已通过整数校验再拼入参数。taskkill 返回不代表目标已退出，
      // 必须轮询等待，否则更新/退出时子进程仍可能锁住安装目录。
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' })
      const deadline = Date.now() + graceMs
      while (Date.now() < deadline) {
        if (!pipelinePidAlive(pid)) return
        await sleep(200)
      }
      return
    }
    process.kill(-pid, 'SIGTERM')
  } catch {
    return
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!pipelinePidAlive(pid)) return
    await sleep(200)
  }
  try {
    if (!isWindows) process.kill(-pid, 'SIGKILL')
  } catch { /* 进程组已退出 */ }
  const killDeadline = Date.now() + PIPELINE_TERMINATE_KILL_WAIT_MS
  while (Date.now() < killDeadline) {
    if (!pipelinePidAlive(pid)) return
    await sleep(200)
  }
}
