import { rm } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from "./config.mjs";
import { openDb } from "./db.mjs";
import { CollectorClient } from "./collector.mjs";
import { preferAvailableCollector } from "./douyinSession.mjs";
import { Runner } from "./runner.mjs";
import { BitableSync } from "./syncBitable.mjs";
import { createPay } from "./pay/aichashou.mjs";
import { startServer } from "./server.mjs";
import { startScheduler } from "./scheduler.mjs";
import { acquireWorkerLock } from "./workerLock.mjs";
import { SoyoungService } from "./soyoungService.mjs";
import { DownloadService } from "./downloadService.mjs";
import { createWorkbenchSettings } from "./workbenchSettings.mjs";
import { computeBuildId } from "./buildInfo.mjs";
import { CollectorSupervisor, isCollectorAutoStartEnabled, resolveDdrLaunch } from "./collectorSupervisor.mjs";

// 入口：
//   node src/main.mjs                 → 启动 API + 调度器（常驻）
//   node src/main.mjs --once keyword-search [--keyword 面部提升]  → 跑一轮就退出
//   node src/main.mjs --once link-import --links "链接1,链接2"
//   node src/main.mjs --once refresh
const args = process.argv.slice(2);
const onceMode = args[0] === "--once" ? args[1] : null;
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : null;
};

const { config, projectRoot } = loadConfig();
const log = { log: console.log, warn: console.warn };
const startedAt = new Date().toISOString();
const buildId = computeBuildId(projectRoot);

const releaseLock = acquireWorkerLock(config.dataDir);
process.once("exit", releaseLock);
const settings = createWorkbenchSettings(config);
const db = openDb(config.dataDir);
const interrupted = db.recoverInterruptedJobs();
// Reports are published only after all their evidence files have been generated.
// Interrupted jobs retain their history, but their unfinished evidence is not used by any report.
const abandoned = db.db.prepare("SELECT id FROM video_breakdowns WHERE status='failed' AND report IS NULL AND error='拆解因服务重启而中断，请重新提交。'").all();
for (const { id } of abandoned) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) continue;
  await rm(path.join(config.dataDir, 'breakdowns', id), { recursive: true, force: true })
    .catch(err => log.warn('[breakdowns] 无法清理中断任务目录', id, err.code));
}
if (interrupted) log.warn(`[pipeline] 已标记 ${interrupted} 个遗留任务为中断，请检查后手动重试。`);
const collector = new CollectorClient(config.collector);
const selectedCollector = await preferAvailableCollector(config.collector.baseUrl);
collector.selectEndpoint(selectedCollector);
const bitableSync = new BitableSync(config, db, log);
await bitableSync.init();
const runner = new Runner({ db, collector, config, bitableSync, pay: createPay(config, log) });
const soyoungService = new SoyoungService({ db, runner, bitableSync });
soyoungService.seedDefaults();
const downloadService = new DownloadService({ db, config, collector });

if (onceMode) {
  if (!["keyword-search", "link-import", "refresh"].includes(onceMode)) {
    console.error("未知任务类型，可选：keyword-search | link-import | refresh");
    process.exit(1);
  }
  let result;
  if (onceMode === "keyword-search") result = await runner.runKeywordSearch(flag("keyword"));
  else if (onceMode === "link-import") result = await runner.runLinkImport((flag("links") ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  else result = await runner.runRefresh({ scope: flag("scope") ?? "internal" });
  console.log(JSON.stringify(result, null, 2));
  db.close();
  releaseLock();
} else {
  let supervisor = null;
  const server = startServer({ config, db, runner, bitableSync, soyoungService, downloadService, settings, pay: createPay(config, log), log, buildId, startedAt, getSupervisor: () => supervisor });
  const scheduler = config.schedule.enabled ? startScheduler({ config, runner, bitableSync, log }) : null;
  if (config.schedule.enabled) log.log("[schedule] 已启用定时采集。");
  else log.log("[schedule] 未启用（config.schedule.enabled = true 开启每日自动采集）");

  // 采集器托管：管道是 DDR 的唯一生命周期宿主（launchd/桌面端只管管道）。
  if (isCollectorAutoStartEnabled(config, process.env)) {
    try {
      const launch = selectedCollector === config.collector.baseUrl ? resolveDdrLaunch({ config, env: process.env, projectRoot }) : null;
      supervisor = new CollectorSupervisor({ launch, baseUrl: selectedCollector, projectRoot, log });
      await supervisor.start();
    } catch (error) {
      log.warn(`[collector] 采集器托管未启用：${error?.message ?? error}`);
      supervisor = null;
    }
  } else {
    log.log("[collector] 采集器自动托管已关闭（collector.autoStart=false 或 PIPELINE_COLLECTOR_AUTOSTART=0）");
  }

  // PIPELINE_SUPERVISED=1（launchd KeepAlive 或桌面端）：周期比对代码指纹，
  // 空闲时自动退出以加载新代码（由外层宿主负责再拉起）。没有该开关完全不重启。
  if (process.env.PIPELINE_SUPERVISED === "1") {
    const baseline = buildId;
    const hasActiveJobs = () => {
      try {
        const row = db.db.prepare("SELECT (SELECT count(*) FROM collect_jobs WHERE status IN ('queued','running','pausing','terminating')) + (SELECT count(*) FROM video_breakdowns WHERE status IN ('queued','downloading','analyzing')) + (SELECT count(*) FROM media_downloads WHERE status IN ('queued','running')) AS n").get();
        return (row?.n ?? 0) > 0;
      } catch { return true; } // 查询失败按有任务处理，宁可不重启
    };
    const restartTimer = setInterval(() => {
      let current;
      try { current = computeBuildId(projectRoot); } catch { return; }
      if (current === baseline) return;
      if (server.hasActiveTransfers() || hasActiveJobs()) return; // 任务进行中：下个周期再查
      log.log("[pipeline] 检测到代码更新，且无进行中的任务，自动重启以加载新代码");
      clearInterval(restartTimer);
      void shutdown();
    }, 60_000);
    restartTimer.unref();
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    scheduler?.stop();
    const creativeIdle = server.stopCreativeWork();
    const transfersFinished = new Promise(resolve => server.close(resolve));
    // No new queued work is sent during shutdown. The active operation can persist
    // its result; interrupted rows are recovered explicitly on the next start.
    runner.pause("shutdown");
    const deadline = setTimeout(() => process.exit(0), 30_000);
    deadline.unref();
    await Promise.all([runner.idle(), downloadService.idle(), creativeIdle, transfersFinished]);
    // 管道退出前带走自己托管的采集器（最长等 8 秒，30 秒总期限不变）。
    await Promise.race([
      supervisor?.stop() ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 8_000)),
    ]);
    db.db.close();
    releaseLock();
    clearTimeout(deadline);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // PIPELINE_EXIT_ON_STDIN_EOF=1：仅由提供 stdin 管道的父进程（桌面端）设置。
  // 父进程死亡（含 SIGKILL）时 stdin 关闭，触发同样的关闭流程。
  if (process.env.PIPELINE_EXIT_ON_STDIN_EOF === "1") {
    process.stdin.resume();
    process.stdin.on("end", () => {
      log.log("[pipeline] 父进程已退出（stdin 关闭），执行关闭流程");
      void shutdown();
    });
  }
}
console.log(`[pipeline] 项目根目录 ${projectRoot}`);
