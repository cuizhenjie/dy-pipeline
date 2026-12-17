import { describe, expect, it } from 'vitest'
import { BackendSupervisor } from '../src/main/backend-supervisor'

function setup(options: { threshold?: number; maxRestarts?: number; windowMs?: number } = {}) {
  let now = 1_000_000
  const calls: number[] = []
  const supervisor = new BackendSupervisor({
    missThreshold: options.threshold ?? 3,
    maxRestartsPerWindow: options.maxRestarts ?? 5,
    windowMs: options.windowMs ?? 60_000,
    backoffMinMs: 5_000,
    backoffMaxMs: 60_000,
    now: () => now
  })
  const tick = (healthy: boolean, missThreshold?: number) => supervisor.tick({
    probe: async () => healthy,
    restart: async () => { calls.push(now) },
    ...(missThreshold === undefined ? {} : { missThreshold })
  })
  return {
    supervisor,
    calls,
    tick,
    advance: (ms: number) => { now += ms },
    setNow: (value: number) => { now = value }
  }
}

describe('BackendSupervisor', () => {
  it('needs consecutive misses before restarting a hung child', async () => {
    const { supervisor, tick, calls } = setup()
    expect(await tick(false)).toBe('waiting')
    expect(await tick(false)).toBe('waiting')
    expect(supervisor.snapshot()).toMatchObject({ state: 'degraded', consecutiveMisses: 2, restartsInWindow: 0 })
    expect(calls).toHaveLength(0)
    expect(await tick(false)).toBe('restart')
    expect(calls).toHaveLength(1)
    expect(supervisor.snapshot()).toMatchObject({ state: 'starting', consecutiveMisses: 0, restartsInWindow: 1 })
  })

  it('restarts a missing child on the first miss when threshold override is 1', async () => {
    const { tick, calls } = setup()
    expect(await tick(false, 1)).toBe('restart')
    expect(calls).toHaveLength(1)
  })

  it('resets misses and backoff after a healthy probe', async () => {
    const { supervisor, tick, advance } = setup()
    await tick(false)
    await tick(false)
    expect(await tick(true)).toBe('healthy')
    expect(supervisor.snapshot()).toMatchObject({ state: 'healthy', consecutiveMisses: 0, restartsInWindow: 0 })
    advance(30_000)
    expect(await tick(false)).toBe('waiting')
  })

  it('applies exponential backoff between restarts', async () => {
    const { tick, calls, advance } = setup({ threshold: 1 })
    expect(await tick(false)).toBe('restart')
    advance(4_000)
    expect(await tick(false)).toBe('waiting')
    advance(1_000)
    expect(await tick(false)).toBe('restart')
    advance(9_000)
    expect(await tick(false)).toBe('waiting')
    advance(1_000)
    expect(await tick(false)).toBe('restart')
    expect(calls).toEqual([1_000_000, 1_005_000, 1_015_000])
  })

  it('enters exhausted after too many restarts inside the window and recovers on reset', async () => {
    const { supervisor, tick, calls, advance } = setup({ threshold: 1, maxRestarts: 2, windowMs: 60_000 })
    expect(await tick(false)).toBe('restart')
    advance(10_000)
    expect(await tick(false)).toBe('restart')
    advance(10_000)
    expect(await tick(false)).toBe('exhausted')
    expect(calls).toHaveLength(2)
    expect(supervisor.snapshot().state).toBe('exhausted')
    expect(supervisor.snapshot().lastError).toContain('暂停自动重启')
    supervisor.reset()
    expect(supervisor.snapshot()).toMatchObject({ state: 'stopped', restartsInWindow: 0 })
    expect(await tick(false)).toBe('restart')
    expect(calls).toHaveLength(3)
  })

  it('forgets restarts that fell out of the window', async () => {
    const { tick, advance } = setup({ threshold: 1, maxRestarts: 2, windowMs: 60_000 })
    expect(await tick(false)).toBe('restart')
    advance(70_000)
    expect(await tick(false)).toBe('restart')
    advance(15_000)
    expect(await tick(false)).toBe('restart')
  })

  it('exposes nextRetryAt while waiting on backoff', async () => {
    const { supervisor, tick, advance } = setup({ threshold: 1 })
    await tick(false)
    advance(2_000)
    await tick(false)
    const snapshot = supervisor.snapshot()
    expect(snapshot.state).toBe('degraded')
    expect(snapshot.nextRetryAt).toBeGreaterThan(1_000_000)
  })
})
