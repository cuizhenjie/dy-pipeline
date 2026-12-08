import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeBuildId } from '../src/buildInfo.mjs';
import { CollectorSupervisor, collectorHint, isCollectorAutoStartEnabled, resolveDdrLaunch } from '../src/collectorSupervisor.mjs';

const projectRoot = resolve(fileURLToPath(import.meta.url), '..', '..');

// 端口从 4810 起单调递增探测空闲端口（避开 4799——另一会话在用）。
let portCursor = 4810;
async function freePort() {
  for (;;) {
    const port = portCursor;
    portCursor += 1;
    if (port === 4799) continue;
    const ok = await new Promise((resolvePort) => {
      const server = net.createServer();
      server.once('error', () => resolvePort(false));
      server.once('listening', () => server.close(() => resolvePort(true)));
      server.listen(port, '127.0.0.1');
    });
    if (ok) return port;
  }
}

async function healthy(port, timeoutMs = 500) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return body?.ok === true;
  } catch { return false; }
}

async function waitFor(fn, timeoutMs = 8000, stepMs = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

// 假采集器：/v1/health 返回 ok，/v1/kill 让进程退出（模拟采集器崩溃）。
function writeFakeCollector(dir) {
  const script = join(dir, 'fake-ddr.mjs');
  writeFileSync(script, `
import http from 'node:http';
const port = Number(process.argv[2]);
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url.startsWith('/v1/kill')) { res.end('{"ok":true}'); setTimeout(() => process.exit(1), 30); return; }
  res.end('{"ok":true,"version":1}');
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
`);
  return script;
}

// 快速参数：缩短监视/退避周期，测试不必等真实 5 秒。
const fastOptions = {
  monitorIntervalMs: 150,
  probeTimeoutMs: 400,
  failThreshold: 2,
  backoffBaseMs: 200,
  backoffMaxMs: 2000,
  healthyResetMs: 5000,
  stopGraceMs: 2000,
  killGraceMs: 300,
  failWindowMs: 60_000,
};

function tempRoot(name) {
  return mkdtempSync(join(tmpdir(), `collector-supervisor-${name}-`));
}

test('resolveDdrLaunch：config.launch 优先于环境变量与目录探测', () => {
  const dir = tempRoot('precedence');
  try {
    const launch = resolveDdrLaunch({
      config: { collector: { baseUrl: 'http://127.0.0.1:4821', launch: { command: '/bin/echo', args: ['x'], cwd: dir } } },
      env: { PIPELINE_DDR_COMMAND: '/bin/false' },
      projectRoot: dir,
    });
    assert.deepEqual({ command: launch.command, args: launch.args, cwd: launch.cwd, reason: launch.reason },
      { command: '/bin/echo', args: ['x'], cwd: dir, reason: 'config' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('resolveDdrLaunch：PIPELINE_DDR_COMMAND + ARGS/CWD 次于配置', () => {
  const dir = tempRoot('env');
  const cwd = tempRoot('env-cwd');
  try {
    const launch = resolveDdrLaunch({
      config: { collector: { baseUrl: 'http://127.0.0.1:4822' } },
      env: { PIPELINE_DDR_COMMAND: ' /bin/dd ', PIPELINE_DDR_ARGS: '["--port","4822"]', PIPELINE_DDR_CWD: cwd },
      projectRoot: dir,
    });
    assert.deepEqual({ command: launch.command, args: launch.args, cwd: launch.cwd, reason: launch.reason },
      { command: '/bin/dd', args: ['--port', '4822'], cwd: cwd, reason: 'env' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('resolveDdrLaunch：DDR 目录探测按 ddrHome > PIPELINE_DDR_HOME > DDR_HOME > 兄弟目录', () => {
  const homeConfig = tempRoot('home-config');
  const homeEnv = tempRoot('home-env');
  const homeEnv2 = tempRoot('home-env2');
  try {
    mkdirSync(join(homeConfig, 'collector'), { recursive: true });
    writeFileSync(join(homeConfig, 'collector', 'server.mjs'), '');
    mkdirSync(join(homeEnv, 'collector'), { recursive: true });
    writeFileSync(join(homeEnv, 'collector', 'server.mjs'), '');
    mkdirSync(join(homeEnv2, 'collector'), { recursive: true });
    writeFileSync(join(homeEnv2, 'collector', 'server.mjs'), '');

    const base = { config: { collector: { baseUrl: 'http://127.0.0.1:4823' } }, projectRoot: homeEnv2 };
    const byConfig = resolveDdrLaunch({ env: { PIPELINE_DDR_HOME: homeEnv, DDR_HOME: homeEnv2 }, config: { collector: { baseUrl: 'http://127.0.0.1:4823', ddrHome: homeConfig } }, projectRoot: homeEnv2 });
    assert.equal(byConfig.cwd, homeConfig);
    assert.deepEqual(byConfig.args, ['collector/server.mjs', '--port', '4823']);
    assert.equal(byConfig.reason, 'auto');

    const byEnv = resolveDdrLaunch({ ...base, env: { PIPELINE_DDR_HOME: homeEnv, DDR_HOME: homeEnv2 } });
    assert.equal(byEnv.cwd, homeEnv);

    const byEnvFallback = resolveDdrLaunch({ ...base, env: { DDR_HOME: homeEnv2 } });
    assert.equal(byEnvFallback.cwd, homeEnv2);
  } finally {
    for (const dir of [homeConfig, homeEnv, homeEnv2]) rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveDdrLaunch：非法参数给出明确错误，找不到时返回 null', () => {
  assert.throws(() => resolveDdrLaunch({ config: { collector: { launch: { command: 'x', args: ['--a', 1] } } }, env: {}, projectRoot: '.' }),
    /collector\.launch\.args/);
  assert.throws(() => resolveDdrLaunch({ config: { collector: { launch: { command: 'x', cwd: 'relative/path' } } }, env: {}, projectRoot: '.' }),
    /collector\.launch\.cwd 必须是绝对路径/);
  assert.throws(() => resolveDdrLaunch({ config: { collector: {} }, env: { PIPELINE_DDR_COMMAND: 'x', PIPELINE_DDR_ARGS: 'not-json' }, projectRoot: '.' }),
    /PIPELINE_DDR_ARGS/);
  assert.equal(resolveDdrLaunch({ config: { collector: { baseUrl: 'http://127.0.0.1:4824' } }, env: {}, projectRoot: tempRoot('none') }), null);
});

test('computeBuildId：稳定；文件内容或时间戳变化后不同', () => {
  const dir = tempRoot('buildid');
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.mjs'), 'export const a = 1;\n');
    mkdirSync(join(dir, 'src', 'sub'), { recursive: true });
    writeFileSync(join(dir, 'src', 'sub', 'b.mjs'), 'export const b = 2;\n');
    const first = computeBuildId(dir);
    const second = computeBuildId(dir);
    assert.equal(first, second);
    writeFileSync(join(dir, 'src', 'a.mjs'), 'export const a = 2;\n');
    assert.notEqual(computeBuildId(dir), first);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('isCollectorAutoStartEnabled：默认开启，autoStart=false 或 PIPELINE_COLLECTOR_AUTOSTART=0 关闭', () => {
  assert.equal(isCollectorAutoStartEnabled({ collector: {} }, {}), true);
  assert.equal(isCollectorAutoStartEnabled({ collector: { autoStart: false } }, {}), false);
  assert.equal(isCollectorAutoStartEnabled({ collector: { autoStart: true } }, { PIPELINE_COLLECTOR_AUTOSTART: '0' }), false);
});

test('collectorHint：未配置时给出中文指引', () => {
  assert.match(collectorHint(null), /PIPELINE_DDR_COMMAND/);
  assert.equal(collectorHint({ command: 'x' }), null);
});

test('托管模式：启动后健康，杀掉采集器会自动重启', async () => {
  const dir = tempRoot('managed');
  const script = writeFakeCollector(dir);
  const port = await freePort();
  const supervisor = new CollectorSupervisor({
    launch: { command: process.execPath, args: [script, String(port)], cwd: dir },
    baseUrl: `http://127.0.0.1:${port}`,
    projectRoot,
    options: fastOptions,
  });
  try {
    const started = await supervisor.start();
    assert.equal(started.mode, 'managed');
    assert.ok(await waitFor(() => supervisor.status().healthy), '托管采集器应在短时间内变为健康');
    assert.equal(supervisor.status().restarts, 0);

    // 模拟采集器崩溃：通过 /v1/kill 让假采集器退出。
    await fetch(`http://127.0.0.1:${port}/v1/kill`).catch(() => {});
    assert.ok(await waitFor(() => supervisor.status().restarts >= 1 && supervisor.status().healthy),
      '采集器被杀后应自动重启并恢复健康');
  } finally {
    await supervisor.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop()：结束托管子进程；外部模式的采集器不受影响', async () => {
  const dir = tempRoot('stop');
  const script = writeFakeCollector(dir);
  const managedPort = await freePort();
  const externalPort = await freePort();
  const managed = new CollectorSupervisor({
    launch: { command: process.execPath, args: [script, String(managedPort)], cwd: dir },
    baseUrl: `http://127.0.0.1:${managedPort}`,
    projectRoot,
    options: fastOptions,
  });
  // 外部采集器：测试自己直接拉起，supervisor 只探测不托管。
  const external = spawn(process.execPath, [script, String(externalPort)], { stdio: 'ignore' });
  const externalExit = new Promise((r) => external.once('exit', r));
  try {
    assert.ok(await waitFor(() => healthy(externalPort)), '外部采集器应已就绪');
    const extSupervisor = new CollectorSupervisor({
      launch: { command: process.execPath, args: [script, String(externalPort)], cwd: dir },
      baseUrl: `http://127.0.0.1:${externalPort}`,
      projectRoot,
      options: fastOptions,
    });
    const status = await extSupervisor.start();
    assert.equal(status.mode, 'external');
    assert.equal(status.healthy, true);

    const managedStatus = await managed.start();
    assert.equal(managedStatus.mode, 'managed');
    assert.ok(await waitFor(() => managed.status().healthy));

    await extSupervisor.stop();
    await managed.stop();
    assert.equal(managed.status().healthy, false);
    assert.ok(await waitFor(async () => !(await healthy(managedPort)), 4000), '托管采集器应在 stop 后不可达');
    // 外部模式的采集器不受 stop() 影响，仍健康。
    assert.equal(await healthy(externalPort), true, '外部采集器不应被 stop() 停止');
  } finally {
    await managed.stop();
    await fetch(`http://127.0.0.1:${externalPort}/v1/kill`).catch(() => {});
    await Promise.race([externalExit, waitFor(() => external.exitCode !== null, 3000, 50)]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('父进程死亡：包装进程 stdin 关闭后采集器随之退出', async () => {
  const dir = tempRoot('parent-death');
  const script = writeFakeCollector(dir);
  const port = await freePort();
  const wrapperPath = join(projectRoot, 'src', 'collectorChild.mjs');
  const wrapper = spawn(process.execPath, [wrapperPath, JSON.stringify({ command: process.execPath, args: [script, String(port)], cwd: dir })],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  let wrapperOutput = '';
  wrapper.stderr.on('data', (c) => { wrapperOutput += String(c); });
  const wrapperExit = new Promise((r) => wrapper.once('exit', (code, signal) => r({ code, signal })));
  try {
    assert.ok(await waitFor(() => healthy(port)), '采集器应在包装进程下就绪');
    // 模拟管道父进程死亡（含 SIGKILL）：销毁 stdin 管道。
    wrapper.stdin.destroy();
    const exit = await Promise.race([wrapperExit, waitFor(() => false, 6000, 200).then(() => null)]);
    assert.ok(exit, '包装进程应在 stdin 关闭后退出');
    assert.ok(await waitFor(async () => !(await healthy(port)), 4000), '采集器应随父进程一起退出');
  } catch (error) {
    if (wrapperOutput) console.error(wrapperOutput);
    throw error;
  } finally {
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
    await wrapperExit;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('父进程死亡：stdout 管道先断开（EPIPE）时采集器也随之退出', async () => {
  const dir = tempRoot('parent-epipe');
  const script = join(dir, 'chatty-ddr.mjs');
  writeFileSync(script, `
import http from 'node:http';
const port = Number(process.argv[2]);
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url.startsWith('/v1/kill')) { res.end('{"ok":true}'); setTimeout(() => process.exit(1), 30); return; }
  res.end('{"ok":true}');
});
server.listen(port, '127.0.0.1');
// 持续写日志：父进程读端关闭后写操作触发 EPIPE。
setInterval(() => process.stdout.write('tick\\n'), 50);
process.on('SIGTERM', () => process.exit(0));
`);
  const port = await freePort();
  const wrapperPath = join(projectRoot, 'src', 'collectorChild.mjs');
  const wrapper = spawn(process.execPath, [wrapperPath, JSON.stringify({ command: process.execPath, args: [script, String(port)], cwd: dir })],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  // 读端持续消费，避免管道缓冲区写满。
  wrapper.stdout.resume();
  wrapper.stderr.resume();
  const wrapperExit = new Promise((r) => wrapper.once('exit', (code, signal) => r({ code, signal })));
  try {
    assert.ok(await waitFor(() => healthy(port)), '采集器应在包装进程下就绪');
    // 只断开 stdout/stderr 读端（stdin 仍打开）：模拟父进程死亡时管道先于 stdin EOF 报错。
    wrapper.stdout.destroy();
    wrapper.stderr.destroy();
    assert.ok(await waitFor(async () => !(await healthy(port)), 6000), 'stdout 管道断开后采集器应退出');
    const exit = await Promise.race([wrapperExit, waitFor(() => false, 4000, 100).then(() => null)]);
    assert.ok(exit, '包装进程应随之退出');
  } finally {
    // 兜底清理：经 stdin EOF 触发正常退出路径。
    wrapper.stdin.destroy();
    await Promise.race([wrapperExit, waitFor(() => false, 5000, 100)]);
    if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGKILL');
    await fetch(`http://127.0.0.1:${port}/v1/kill`).catch(() => {});
    await wrapperExit;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('托管模式：包装进程被 SIGKILL 后清理孤儿采集器并自动重启', async () => {
  const dir = tempRoot('orphan');
  const script = writeFakeCollector(dir);
  const port = await freePort();
  const supervisor = new CollectorSupervisor({
    launch: { command: process.execPath, args: [script, String(port)], cwd: dir },
    baseUrl: `http://127.0.0.1:${port}`,
    projectRoot,
    options: fastOptions,
  });
  const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  try {
    assert.equal((await supervisor.start()).mode, 'managed');
    assert.ok(await waitFor(() => supervisor.status().healthy && Number.isInteger(supervisor.collectorPid)), '应报告采集器 pid');
    const orphanPid = supervisor.collectorPid;
    // 只杀包装进程：采集器此刻成为孤儿（仍在监听），应由管道清理后再重启。
    process.kill(supervisor.child.pid, 'SIGKILL');
    assert.ok(await waitFor(() => gone(orphanPid), 6000), '孤儿采集器应被清理');
    assert.ok(await waitFor(() => supervisor.status().restarts >= 1 && supervisor.status().healthy), '清理后应自动重启并恢复健康');
  } finally {
    await supervisor.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
