// 采集器托管：管道进程是 DDR 采集器的唯一生命周期宿主。
// 桌面端/launchd 只管理管道本身，不再直接拉起或杀掉 DDR。
//
// 三种来源（按优先级）：
//   a. config.collector.launch = { command, args?, cwd? }
//   b. 环境变量 PIPELINE_DDR_COMMAND（+ 可选 PIPELINE_DDR_ARGS / PIPELINE_DDR_CWD）
//   c. DDR 源码目录探测（config.collector.ddrHome > PIPELINE_DDR_HOME > DDR_HOME
//      > projectRoot 兄弟目录 ../douyin-data-review-research/DouyinDataReview、../DouyinDataReview）
// 全程 argv 数组，不经 shell。
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { isDdrHealth } from "./collector.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DEFAULTS = {
  monitorIntervalMs: 5000,   // 托管/外部模式探活周期
  probeTimeoutMs: 1500,      // 单次 /v1/health 探活超时
  failThreshold: 3,          // 连续失败多少次才重启（托管）；外部模式同样阈值后降级为托管
  backoffBaseMs: 2000,       // 重启退避起点
  backoffMaxMs: 60000,       // 重启退避上限
  healthyResetMs: 60000,     // 持续健康 60 秒后重置退避
  stopGraceMs: 6000,         // stop() SIGTERM 等待上限
  failWindowMs: 60000,       // “60 秒内”失败窗口
  maxRestartsInWindow: 5,    // 窗口内重启次数上限，超过进入 failed
  killGraceMs: 3000,         // 重启前 SIGTERM 后升级 SIGKILL 的等待
};

export function isCollectorAutoStartEnabled(config, env = process.env) {
  if (env.PIPELINE_COLLECTOR_AUTOSTART === "0") return false;
  return config?.collector?.autoStart !== false;
}

function validateCwd(cwd, label) {
  if (cwd == null || cwd === "") return undefined;
  if (typeof cwd !== "string") throw new Error(`${label} 必须是字符串`);
  const resolved = path.resolve(cwd);
  if (!path.isAbsolute(cwd)) throw new Error(`${label} 必须是绝对路径：${cwd}`);
  let stat;
  try { stat = statSync(resolved); } catch { throw new Error(`${label} 目录不存在：${resolved}`); }
  if (!stat.isDirectory()) throw new Error(`${label} 不是目录：${resolved}`);
  return resolved;
}

function collectorPort(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return url.port || (url.protocol === "https:" ? "443" : "80");
  } catch { return "4765"; }
}

export function resolveDdrLaunch({ config, env = process.env, projectRoot }) {
  const collector = config?.collector ?? {};
  // a. 配置文件显式 launch
  if (collector.launch != null) {
    const launch = collector.launch;
    if (typeof launch !== "object" || Array.isArray(launch)) throw new Error("collector.launch 需要是 { command, args?, cwd? } 对象");
    if (typeof launch.command !== "string" || !launch.command.trim()) throw new Error("collector.launch.command 必须是非空字符串");
    const args = launch.args ?? [];
    if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) throw new Error("collector.launch.args 需要字符串数组");
    return { command: launch.command.trim(), args, cwd: validateCwd(launch.cwd, "collector.launch.cwd"), reason: "config" };
  }
  // b. 环境变量
  const envCommand = (env.PIPELINE_DDR_COMMAND ?? "").trim();
  if (envCommand) {
    let args = [];
    if (env.PIPELINE_DDR_ARGS) {
      let parsed;
      try { parsed = JSON.parse(env.PIPELINE_DDR_ARGS); } catch { throw new Error("PIPELINE_DDR_ARGS 必须是 JSON 字符串数组，例如 [\"--port\",\"4765\"]"); }
      if (!Array.isArray(parsed) || parsed.some((a) => typeof a !== "string")) throw new Error("PIPELINE_DDR_ARGS 需要字符串数组，例如 [\"--port\",\"4765\"]");
      args = parsed;
    }
    return { command: envCommand, args, cwd: validateCwd(env.PIPELINE_DDR_CWD, "PIPELINE_DDR_CWD"), reason: "env" };
  }
  // c. DDR 源码目录探测（含 collector/server.mjs 才认）
  const homes = [];
  if (collector.ddrHome) homes.push(collector.ddrHome);
  if (env.PIPELINE_DDR_HOME) homes.push(env.PIPELINE_DDR_HOME);
  if (env.DDR_HOME) homes.push(env.DDR_HOME);
  if (projectRoot) {
    homes.push(path.resolve(projectRoot, "..", "ddr"));
    homes.push(path.resolve(projectRoot, "..", "douyin-data-review-research", "DouyinDataReview"));
    homes.push(path.resolve(projectRoot, "..", "DouyinDataReview"));
  }
  for (const home of homes) {
    if (!home || typeof home !== "string") continue;
    const resolved = path.resolve(home);
    if (!existsSync(path.join(resolved, "collector", "server.mjs"))) continue;
    return {
      command: process.execPath,
      args: ["collector/server.mjs", "--port", String(collectorPort(collector.baseUrl))],
      cwd: resolved,
      reason: "auto",
    };
  }
  return null;
}

export function collectorHint(launch, { autoStartDisabled = false } = {}) {
  if (autoStartDisabled) return "采集器自动托管已关闭（collector.autoStart=false 或 PIPELINE_COLLECTOR_AUTOSTART=0），管道不会拉起采集器。";
  if (launch) return null;
  return "未配置采集器启动方式：可在 config.json 设置 collector.launch（{command,args?,cwd?}）或 collector.ddrHome，或用环境变量 PIPELINE_DDR_COMMAND / PIPELINE_DDR_HOME 指定。";
}

export class CollectorSupervisor {
  constructor({ launch, baseUrl, projectRoot, log = console, options = {} }) {
    this.launch = launch ?? null;
    this.baseUrl = baseUrl;
    this.projectRoot = projectRoot;
    this.log = log;
    this.opts = { ...DEFAULTS, ...options };
    this.mode = "not_configured";
    this.healthy = false;
    this.restarts = 0;
    this.lastError = null;
    this.hint = collectorHint(this.launch);
    this.child = null;
    this.stopped = false;
    this.busy = false;
    this.spawnCount = 0;
    this.failures = 0;
    this.backoffMs = this.opts.backoffBaseMs;
    this.healthySince = null;
    this.restartTimes = [];
    this.monitorTimer = null;
    this.respawnTimer = null;
    this.stopWaiters = [];
    this.collectorPid = null;   // 包装进程经 stderr 报告的采集器 pid，仅用于清理孤儿
    this.pidReport = "";
    this.wrapperPath = projectRoot ? path.join(projectRoot, "src", "collectorChild.mjs") : null;
  }

  status() {
    return {
      mode: this.mode,
      healthy: this.healthy,
      restarts: this.restarts,
      lastError: this.lastError,
      hint: this.mode === "not_configured" ? (this.hint ?? collectorHint(this.launch)) : this.hint,
    };
  }

  async #probe() {
    this.portConflict = false;
    try {
      const response = await fetch(new URL("/v1/health", this.baseUrl), { redirect: "manual", signal: AbortSignal.timeout(this.opts.probeTimeoutMs) });
      const body = await response.json().catch(() => null);
      this.portConflict = !response.ok || !isDdrHealth(body);
      return !this.portConflict;
    } catch { return false; }
  }

  async start() {
    if (this.stopped || this.mode === "managed" || this.mode === "external" || this.mode === "starting") return this.status();
    this.mode = "starting";
    const external = await this.#probe();
    if (external) {
      this.mode = "external";
      this.healthy = true;
      this.log.log(`[collector] 检测到已有采集器在 ${this.baseUrl} 运行，管道不重复拉起（外部模式）`);
    } else if (this.portConflict) {
      this.mode = "failed";
      this.lastError = "配置的端口已由其他服务占用，未返回采集助手健康状态。";
      this.hint = "请检查桌面后端的采集器地址后重启。";
      return this.status();
    } else if (!this.launch) {
      this.mode = "not_configured";
      this.lastError = "未找到可启动的采集器";
      return this.status();
    } else {
      this.log.log(`[collector] ${this.baseUrl} 无采集器，托管启动：${this.launch.command} ${this.launch.args.join(" ")}（cwd=${this.launch.cwd ?? process.cwd()}）`);
      await this.#spawnChild();
    }
    this.monitorTimer = setInterval(() => void this.#tick(), this.opts.monitorIntervalMs);
    this.monitorTimer.unref?.();
    return this.status();
  }

  async #spawnChild() {
    if (this.stopped || !this.launch || !this.wrapperPath) return;
    if (this.spawnCount > 0) this.restarts += 1; // 首次启动不计入重启次数
    this.spawnCount += 1;
    this.collectorPid = null;
    this.pidReport = "";
    const child = spawn(process.execPath, [this.wrapperPath, JSON.stringify(this.launch)], {
      cwd: this.projectRoot,
      windowsHide: true,
      // 不 detached：与管道同进程组，管道退出时 stdin EOF 会让包装进程带走采集器。
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    const prefix = (chunk) => String(chunk).split("\n").filter(Boolean).forEach((line) => this.log.log(`[ddr] ${line}`));
    const notePid = (chunk) => {
      this.pidReport = (this.pidReport + String(chunk)).slice(-512);
      const match = this.pidReport.match(/\[ddr-child\] pid=(\d+)/);
      if (match) this.collectorPid = Number(match[1]);
    };
    child.stdout.on("data", prefix);
    child.stderr.on("data", (chunk) => { notePid(chunk); prefix(chunk); });
    child.on("exit", (code, signal) => {
      const wasCurrent = this.child === child;
      if (wasCurrent) this.child = null;
      this.healthy = false;
      this.healthySince = null;
      this.log.log(`[collector] 托管采集器退出 code=${code ?? "-"} signal=${signal ?? "-"}`);
      // 包装进程先于采集器意外退出（例如被 SIGKILL）：清理可能残留的孤儿采集器。
      if (wasCurrent && !this.stopped) void this.#reapOrphan();
      this.#flushStopWaiters();
    });
    this.child = child;
    this.mode = "managed";
    this.failures = 0;
  }

  // 采集器 pid 是否仍对应本管道启动的那个进程（防 pid 复用误杀）。
  #collectorAlive(pid) {
    try { process.kill(pid, 0); } catch { return false; }
    if (process.platform === "win32") return true;
    try {
      const commandLine = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 });
      const expected = this.launch.args.length ? this.launch.args.join(" ") : path.basename(this.launch.command);
      return commandLine.includes(expected);
    } catch { return false; }
  }

  async #reapOrphan() {
    const pid = this.collectorPid;
    if (!Number.isInteger(pid) || pid <= 0) return;
    // 正常情况下采集器先于包装进程退出：先给仍在退出中的进程一点时间。
    for (let i = 0; i < 10 && this.#collectorAlive(pid); i += 1) await sleep(100);
    if (!this.#collectorAlive(pid)) return;
    this.log.warn(`[collector] 包装进程已退出但采集器（pid ${pid}）仍在运行，清理孤儿采集器`);
    try { process.kill(pid, "SIGTERM"); } catch { return; }
    for (let i = 0; i < 30 && this.#collectorAlive(pid); i += 1) await sleep(100);
    if (this.#collectorAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* 已退出 */ } }
  }

  async #terminateChild() {
    const child = this.child;
    if (!child) return;
    this.child = null;
    try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); child.removeListener("exit", done); resolve(); };
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } done(); }, this.opts.killGraceMs);
      timer.unref?.();
      child.once("exit", done);
      if (child.exitCode !== null || child.signalCode !== null) done();
    });
    // 包装进程被 SIGKILL 升级终止时，采集器可能没来得及收到 SIGTERM。
    await this.#reapOrphan();
  }

  #scheduleRespawn() {
    if (this.stopped || this.respawnTimer) return;
    const now = Date.now();
    this.restartTimes.push(now);
    this.restartTimes = this.restartTimes.filter((t) => now - t <= this.opts.failWindowMs);
    if (this.restartTimes.length >= this.opts.maxRestartsInWindow) {
      this.mode = "failed";
      this.lastError = `采集器在 ${this.opts.failWindowMs / 1000} 秒内连续失败 ${this.restartTimes.length} 次，已停止自动重启`;
      this.log.warn(`[collector] ${this.lastError}，请检查采集器日志后手动处理`);
      return;
    }
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.opts.backoffMaxMs);
    this.log.log(`[collector] ${Math.round(delay / 1000)} 秒后重启采集器（第 ${this.restarts + 1} 次重启）`);
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      if (!this.stopped) void this.#spawnChild();
    }, delay);
    this.respawnTimer.unref?.();
  }

  async #tick() {
    if (this.stopped || this.busy || this.mode === "failed" || this.mode === "not_configured") return;
    this.busy = true;
    try {
      const ok = await this.#probe();
      if (ok) {
        this.healthy = true;
        this.failures = 0;
        this.lastError = null;
        this.healthySince ??= Date.now();
        if (this.mode === "managed" && Date.now() - this.healthySince >= this.opts.healthyResetMs) {
          this.backoffMs = this.opts.backoffBaseMs;
        }
        return;
      }
      this.healthy = false;
      this.healthySince = null;
      this.failures += 1;
      this.lastError = `采集器 /v1/health 连续 ${this.failures} 次探活失败`;
      if (this.mode === "external" && !this.launch) return;
      if (this.mode === "external") {
        if (this.failures >= this.opts.failThreshold) {
          this.log.warn(`[collector] 外部采集器连续 ${this.failures} 次探活失败，切换为管道托管模式`);
          this.restarts = 0;
          await this.#spawnChild();
        }
        return;
      }
      // managed 模式
      const childAlive = this.child && this.child.exitCode === null && this.child.signalCode === null;
      if (childAlive && this.failures < this.opts.failThreshold) return;
      if (childAlive) {
        this.log.warn(`[collector] 采集器进程存活但连续 ${this.failures} 次探活失败，准备重启`);
        await this.#terminateChild();
      }
      this.#scheduleRespawn();
    } finally {
      this.busy = false;
    }
  }

  #flushStopWaiters() {
    for (const resolve of this.stopWaiters.splice(0)) resolve();
  }

  #waitForExit(child, ms) {
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      child.once("exit", done);
      if (child.exitCode !== null || child.signalCode !== null) done();
    });
  }

  async stop() {
    this.stopped = true;
    if (this.monitorTimer) { clearInterval(this.monitorTimer); this.monitorTimer = null; }
    if (this.respawnTimer) { clearTimeout(this.respawnTimer); this.respawnTimer = null; }
    const child = this.child;
    if (child) {
      try { child.kill("SIGTERM"); } catch { /* 已退出 */ }
      await this.#waitForExit(child, this.opts.stopGraceMs);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
        await this.#waitForExit(child, 2000);
      }
    }
    this.child = null;
    this.healthy = false;
    this.#flushStopWaiters();
    return this.status();
  }
}
