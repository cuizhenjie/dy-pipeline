// 管道监督状态机：把「探测 → 连续失败 → 退避重启 → 熔断」收敛为可单测的纯逻辑。
// 不依赖 Electron、不直接操作进程，由 BackendService 在轮询里驱动（类似 OpenTV 的 sidecarSupervisor）。
export type SupervisorState = 'stopped' | 'starting' | 'healthy' | 'degraded' | 'exhausted'

export interface SupervisorSnapshot {
  state: SupervisorState
  consecutiveMisses: number
  restartsInWindow: number
  lastError?: string
  nextRetryAt?: number
}

export interface SupervisorOptions {
  missThreshold?: number
  windowMs?: number
  maxRestartsPerWindow?: number
  backoffMinMs?: number
  backoffMaxMs?: number
  now?: () => number
}

export interface SupervisorTickInput {
  probe: () => Promise<boolean>
  restart: () => Promise<void>
  // 没有存活子进程时，单次探测失败即可按退避拉起，不必等满连续失败阈值。
  missThreshold?: number
}

export type SupervisorAction = 'healthy' | 'waiting' | 'restart' | 'exhausted'

const DEFAULTS = {
  missThreshold: 3,
  windowMs: 60_000,
  maxRestartsPerWindow: 5,
  backoffMinMs: 5_000,
  backoffMaxMs: 60_000
}

export class BackendSupervisor {
  private state: SupervisorState = 'stopped'
  private misses = 0
  private restarts: number[] = []
  private lastRestartAt = 0
  private waitMs: number
  private backoffMs: number
  private lastError?: string
  private readonly options: Required<Omit<SupervisorOptions, 'now'>> & { now: () => number }

  constructor(options: SupervisorOptions = {}) {
    this.options = { ...DEFAULTS, ...options, now: options.now ?? (() => Date.now()) }
    this.waitMs = this.options.backoffMinMs
    this.backoffMs = this.options.backoffMinMs
  }

  reset(): void {
    this.state = 'stopped'
    this.misses = 0
    this.restarts = []
    this.lastRestartAt = 0
    this.waitMs = this.options.backoffMinMs
    this.backoffMs = this.options.backoffMinMs
    this.lastError = undefined
  }

  // 启动/接管/拉起新进程后调用：让状态进入 starting，直到下一次探测确认健康。
  noteStarted(): void {
    this.state = 'starting'
    this.lastError = undefined
  }

  snapshot(): SupervisorSnapshot {
    const now = this.options.now()
    this.prune(now)
    const snapshot: SupervisorSnapshot = {
      state: this.state,
      consecutiveMisses: this.misses,
      restartsInWindow: this.restarts.length
    }
    if (this.lastError) snapshot.lastError = this.lastError
    if (this.state === 'degraded' && this.lastRestartAt > 0) {
      const next = this.lastRestartAt + this.waitMs
      if (next > now) snapshot.nextRetryAt = next
    }
    return snapshot
  }

  async tick(input: SupervisorTickInput): Promise<SupervisorAction> {
    const now = this.options.now()
    const healthy = await input.probe()
    if (healthy) {
      this.misses = 0
      this.state = 'healthy'
      this.lastError = undefined
      this.waitMs = this.options.backoffMinMs
      this.backoffMs = this.options.backoffMinMs
      return 'healthy'
    }
    this.misses += 1
    const threshold = Math.max(1, input.missThreshold ?? this.options.missThreshold)
    if (this.misses < threshold) {
      this.state = 'degraded'
      this.lastError = '管道暂不可达，继续观察。'
      return 'waiting'
    }
    this.prune(now)
    if (this.restarts.length >= this.options.maxRestartsPerWindow) {
      this.state = 'exhausted'
      this.lastError = '管道在近期连续重启仍不可用，已暂停自动重启。请运行后端诊断或手动重启。'
      return 'exhausted'
    }
    const earliest = this.lastRestartAt + this.waitMs
    if (this.lastRestartAt > 0 && now < earliest) {
      this.state = 'degraded'
      this.lastError = '管道不可达，等待下次自动重启。'
      return 'waiting'
    }
    this.restarts.push(now)
    this.lastRestartAt = now
    this.waitMs = this.backoffMs
    this.backoffMs = Math.min(this.backoffMs * 2, this.options.backoffMaxMs)
    this.misses = 0
    this.state = 'starting'
    this.lastError = undefined
    await input.restart()
    return 'restart'
  }

  private prune(now: number): void {
    this.restarts = this.restarts.filter(at => now - at < this.options.windowMs)
  }
}
