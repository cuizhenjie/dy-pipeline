import { readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";

// 代码指纹：相对路径、大小、mtime，再加上文件内容。
// 只看大小和 mtime 时，同长度改写如果落在同一个时间戳上不会变（部分文件系统
// 对连续写入不推进 mtime），PIPELINE_SUPERVISED 就不会重启去加载新代码。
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
    const full = path.join(srcDir, rel);
    let size = 0; let mtimeMs = 0; let bytes = Buffer.alloc(0);
    try {
      const st = statSync(full);
      size = st.size;
      mtimeMs = st.mtimeMs;
      bytes = readFileSync(full);
    } catch { /* 文件被并发删除时按空文件计 */ }
    hash.update(`${rel}:${size}:${mtimeMs}\n`);
    hash.update(bytes);
    hash.update("\n");
  }
  return hash.digest("hex");
}
