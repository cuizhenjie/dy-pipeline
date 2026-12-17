// 采集器包装进程（无依赖）：
//   node src/collectorChild.mjs '{"command":"...","args":[...],"cwd":"..."}'
// 职责：
//   1. 以 argv 数组方式启动真正的采集器（全程不走 shell）；
//   2. stdin 关闭即父进程（管道）已退出——包括被 SIGKILL——同步终止采集器；
//   3. 转发 SIGTERM/SIGINT/SIGHUP 给采集器（SIGTERM 后 3 秒升级 SIGKILL）。
// 管道进程用 stdio:['pipe','pipe','pipe'] 启动本进程并保持 stdin 打开，
// 因此父进程死亡必然表现为 stdin EOF。
import { spawn } from "node:child_process";

let launch;
try { launch = JSON.parse(process.argv[2] ?? ""); } catch { launch = null; }
if (!launch || typeof launch.command !== "string" || !launch.command.trim()
  || !Array.isArray(launch.args) || launch.args.some((a) => typeof a !== "string")) {
  console.error("[ddr-child] 启动参数无效：需要 {command, args[]} JSON");
  process.exit(1);
}

const child = spawn(launch.command, launch.args, {
  cwd: launch.cwd || undefined,
  windowsHide: true,
  stdio: ["inherit", "pipe", "pipe"],
});
// 把采集器 pid 报告给管道：包装进程自身被 SIGKILL 时，管道据此清理孤儿采集器。
if (child.pid) process.stderr.write(`[ddr-child] pid=${child.pid}\n`);
child.stdout.on("data", (chunk) => process.stdout.write(chunk));
child.stderr.on("data", (chunk) => process.stderr.write(chunk));
child.on("error", (error) => {
  console.error(`[ddr-child] 启动采集器失败：${error?.message ?? error}`);
  process.exit(1);
});

const alive = () => child.pid && child.exitCode === null && child.signalCode === null;
let killing = false;
function terminate(signal = "SIGTERM") {
  if (!alive() || killing) return;
  killing = true;
  try { child.kill(signal); } catch { /* 进程已退出 */ }
  const escalate = setTimeout(() => { try { if (alive()) child.kill("SIGKILL"); } catch { /* 已退出 */ } }, 3000);
  escalate.unref?.();
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => terminate(signal));
}

// stdin 关闭 = 管道父进程退出（含 SIGKILL），随父进程一起退出。
process.stdin.resume();
process.stdin.on("end", () => terminate("SIGTERM"));
process.stdin.on("error", () => terminate("SIGTERM"));
// 父进程退出时 stdout/stderr 管道会先于 stdin EOF 报 EPIPE：同样视为父进程已退出，
// 避免包装进程因未处理的写错误先退出、把采集器留成孤儿。
process.stdout.on("error", () => terminate("SIGTERM"));
process.stderr.on("error", () => terminate("SIGTERM"));

child.on("exit", (code, signal) => {
  // 采集器退出后包装进程以其退出码退出，供父进程监视。
  process.exit(code === null ? (signal ? 1 : 0) : code);
});

// 兜底：包装进程因任何原因（未捕获异常等）退出时，不留下孤儿采集器。
process.on("exit", () => {
  if (!alive()) return;
  try { child.kill("SIGKILL"); } catch { /* 进程已退出 */ }
});
