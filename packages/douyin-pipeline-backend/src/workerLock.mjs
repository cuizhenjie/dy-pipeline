import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; if (error.code === "EPERM") return true; throw error; }
}
function readOwner(file) {
  const owner = JSON.parse(readFileSync(file, "utf8"));
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.token !== "string" || !owner.token) {
    throw new Error("锁文件格式异常，不能自动接管");
  }
  return owner;
}
function writeExclusive(file, owner) {
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(owner)); }
  finally { closeSync(fd); }
}
function removeOwned(file, owner) {
  try {
    const current = readOwner(file);
    if (current.token === owner.token && current.pid === owner.pid) unlinkSync(file);
  } catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Serialize acquisition/recovery so two new processes cannot both remove a stale
// lock. A crashed acquisition guard fails closed for explicit operator inspection.
export function acquireWorkerLock(dataDir, { pid = process.pid, isProcessAlive = alive } = {}) {
  const lock = path.join(dataDir, ".pipeline-worker.lock");
  const guard = path.join(dataDir, ".pipeline-worker.guard");
  const owner = { pid, token: randomUUID() };
  try { writeExclusive(guard, owner); }
  catch (error) {
    if (error.code === "EEXIST") throw Object.assign(new Error("采集进程正在获取锁，或上次启动在获取锁时中断；请检查 .pipeline-worker.guard 后重试。"), { code: "worker_lock_guarded" });
    throw error;
  }
  try {
    try {
      const prior = readOwner(lock);
      if (isProcessAlive(prior.pid)) throw Object.assign(new Error(`同一数据目录已有采集进程（PID ${prior.pid}）。请使用管道 API，不要同时运行 --once。`), { code: "worker_already_running" });
      // The guard excludes competing acquisitions; only proven-dead owners are removed.
      unlinkSync(lock);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    writeExclusive(lock, owner);
  } finally { removeOwned(guard, owner); }
  let released = false;
  return () => {
    if (released) return;
    removeOwned(lock, owner);
    released = true;
  };
}
