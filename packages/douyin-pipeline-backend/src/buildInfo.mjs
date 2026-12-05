import { readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

// 纯函数：对 src/**/*.mjs 计算“相对路径:大小:mtimeMs”清单的 sha256，
// 作为进程的代码指纹。PIPELINE_SUPERVISED=1 时周期性比对以触发自动重启。
export function computeBuildId(projectRoot) {
  const srcDir = path.join(projectRoot, "src");
  const files = [];
  const walk = (dir, prefix) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile() && entry.name.endsWith(".mjs")) files.push(rel);
    }
  };
  walk(srcDir, "");
  files.sort();
  const hash = createHash("sha256");
  for (const rel of files) {
    let size = 0; let mtimeMs = 0;
    try { const st = statSync(path.join(srcDir, rel)); size = st.size; mtimeMs = st.mtimeMs; } catch { /* 文件被并发删除时按空文件计 */ }
    hash.update(`${rel}:${size}:${mtimeMs}\n`);
  }
  return hash.digest("hex");
}
