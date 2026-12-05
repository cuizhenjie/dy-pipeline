import { readFileSync, existsSync, mkdirSync, copyFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULTS = {
  collector: {
    baseUrl: "http://127.0.0.1:4765",
    requestDelayMs: 800,
    searchMaxPages: 3,
    commentsMaxPages: 25,
    repliesMaxPagesPerComment: 2,
    maxCommentsWithReplies: 50,
    maxWorksPerKeyword: 30,
  },
  filters: { publishedWithinDays: 15, minDiggCount: 50 },
  bitable: {
    enabled: false, manualEnabled: false, autoPush: false, appId: "", appSecret: "", appToken: "", createTables: true,
    tableNames: { works: "抖音作品", keywords: "采集关键词", jobs: "采集任务" },
    tableIds: { works: "", keywords: "", jobs: "" },
    pushBatchSize: 100, pullKeywordsMinutes: 5,
  },
  schedule: { enabled: false, keywordSearchAt: ["09:30"], refreshEveryHours: 4, timeZone: "Asia/Shanghai" },
  redfox: { enabled: false, apiKey: "", baseUrl: "https://redfox.hk", fallbackOnCollectorOffline: false },
  server: { port: 4770 },
  dataDir: path.join(projectRoot, "data"),
};

export function loadConfig() {
  const configPath = process.env.PIPELINE_CONFIG || path.join(projectRoot, "config.json");
  if (!existsSync(configPath)) {
    copyFileSync(path.join(projectRoot, "config.example.json"), configPath);
    console.log(`[config] 未找到 config.json，已从 config.example.json 生成：${configPath}（按需修改）`);
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8"));
  const merge = (base, over) => {
    const out = { ...base };
    for (const [key, value] of Object.entries(over ?? {})) {
      out[key] = value && typeof value === "object" && !Array.isArray(value) && base[key] && typeof base[key] === "object"
        ? merge(base[key], value) : value;
    }
    return out;
  };
  const config = merge(DEFAULTS, raw);
  config.dataDir = path.resolve(path.dirname(configPath), process.env.PIPELINE_DATA_DIR || raw.dataDir || config.dataDir);
  if (process.env.PIPELINE_COLLECTOR_URL) config.collector.baseUrl = process.env.PIPELINE_COLLECTOR_URL;
  const collectorUrl = new URL(config.collector.baseUrl);
  if (collectorUrl.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(collectorUrl.hostname)
    || collectorUrl.username || collectorUrl.password || collectorUrl.pathname !== "/" || collectorUrl.search || collectorUrl.hash) {
    throw new Error("collector.baseUrl 必须是本机HTTP采集器根地址");
  }
  for (const key of ["searchMaxPages", "commentsMaxPages", "repliesMaxPagesPerComment", "maxCommentsWithReplies", "maxWorksPerKeyword"]) {
    if (!Number.isInteger(config.collector[key]) || config.collector[key] < 1 || config.collector[key] > 10000) throw new Error(`collector.${key} 需要1–10000的整数`);
  }
  if (!Number.isFinite(config.collector.requestDelayMs) || config.collector.requestDelayMs < 0) throw new Error("requestDelayMs 无效");
  // 采集器托管（collectorSupervisor）相关可选项的类型校验（null 表示未设置）
  if (config.collector.autoStart != null && typeof config.collector.autoStart !== "boolean") {
    throw new Error("collector.autoStart 需要布尔值（默认 true，false 关闭管道托管采集器）");
  }
  if (config.collector.ddrHome != null && (typeof config.collector.ddrHome !== "string" || !config.collector.ddrHome.trim())) {
    throw new Error("collector.ddrHome 需要非空字符串（DDR 源码目录，需包含 collector/server.mjs）");
  }
  if (config.collector.launch != null) {
    const launch = config.collector.launch;
    if (typeof launch !== "object" || Array.isArray(launch)) throw new Error("collector.launch 需要是 { command, args?, cwd? } 对象");
    if (typeof launch.command !== "string" || !launch.command.trim()) throw new Error("collector.launch.command 必须是非空字符串");
    if (launch.args !== undefined && (!Array.isArray(launch.args) || launch.args.some((a) => typeof a !== "string"))) {
      throw new Error("collector.launch.args 需要字符串数组");
    }
    if (launch.cwd !== undefined && launch.cwd !== null && (typeof launch.cwd !== "string" || !launch.cwd.trim())) {
      throw new Error("collector.launch.cwd 需要非空字符串（绝对路径目录）");
    }
  }
  if (!Number.isInteger(config.server.port) || config.server.port < 1 || config.server.port > 65535) throw new Error("server.port 无效");
  if (!Number.isFinite(config.filters.publishedWithinDays) || config.filters.publishedWithinDays <= 0
    || !Number.isFinite(config.filters.minDiggCount) || config.filters.minDiggCount < 0) throw new Error("筛选阈值无效");
  new Intl.DateTimeFormat("en", { timeZone: config.schedule.timeZone }).format();
  if (config.redfox?.baseUrl) {
    const redfoxUrl = new URL(config.redfox.baseUrl);
    if (!["https:", "http:"].includes(redfoxUrl.protocol) || redfoxUrl.username || redfoxUrl.password) {
      throw new Error("redfox.baseUrl 无效");
    }
    config.redfox.baseUrl = redfoxUrl.origin;
  }
  mkdirSync(config.dataDir, { recursive: true });
  mkdirSync(path.join(config.dataDir, "raw"), { recursive: true });
  return { config, configPath, projectRoot };
}
