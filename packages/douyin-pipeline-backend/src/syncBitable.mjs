import { BitableClient, WORKS_FIELDS, KEYWORDS_FIELDS, JOBS_FIELDS } from "./bitable.mjs";

// 双向同步：DB 是主库（source of truth），多维表格是运营层。
// 方向一（推）：works 脏行 → 多维表格「抖音作品」；job 完成态 → 「采集任务」
// 方向二（拉）：多维表格「采集关键词」→ DB keywords（运营在表格里增删改，管道定时读为采集配置）
export class BitableSync {
  constructor(config, db, log = console) {
    this.cfg = config.bitable;
    this.db = db;
    this.log = log;
    this.client = this.cfg.enabled ? new BitableClient(this.cfg) : null;
    this.tables = null; // { works, keywords, jobs }
  }

  enabled() { return this.cfg.enabled && this.client != null; }

  async init() {
    if (!this.enabled()) return false;
    try {
      const names = this.cfg.tableNames;
      const resolve = (key, fields) => this.cfg.tableIds[key] || (this.cfg.createTables ? this.client.ensureTable(names[key], fields) : null);
      this.tables = {
        works: await resolve("works", WORKS_FIELDS),
        keywords: await resolve("keywords", KEYWORDS_FIELDS),
        jobs: await resolve("jobs", JOBS_FIELDS),
      };
      const missing = Object.entries(this.tables).filter(([, id]) => !id).map(([key]) => key);
      if (missing.length) {
        this.log.warn(`[bitable] 以下表未配置且未开启自动建表，对应同步跳过：${missing.join(", ")}`);
      }
      this.log.log(`[bitable] 就绪 tables=${JSON.stringify(this.tables)}`);
      return true;
    } catch (error) {
      this.log.warn(`[bitable] 初始化失败（同步暂停，不影响采集入库）：${error.message}`);
      return false;
    }
  }

  /** 拉取关键词：多维表格为权威。enabled 列勾选=启用。 */
  async pullKeywords() {
    if (!this.enabled() || !this.tables?.keywords) return 0;
    const records = await this.client.listAllRecords(this.tables.keywords, ["keyword", "enabled"]);
    let count = 0;
    for (const record of records) {
      const word = record.fields?.keyword;
      const value = Array.isArray(word) ? word[0]?.text : word;
      if (typeof value !== "string" || !value.trim()) continue;
      this.db.insertKeyword(value.trim(), { enabled: record.fields?.enabled === true ? 1 : 0, origin: "bitable", bitableRecordId: record.record_id });
      count += 1;
    }
    return count;
  }

  /** 推送脏作品（bitable_dirty=1）。创建后回写 record_id。 */
  async pushWorks() {
    if (!this.enabled() || !this.tables?.works) return 0;
    let pushed = 0;
    for (;;) {
      const rows = this.db.dirtyWorks(this.cfg.pushBatchSize);
      if (!rows.length) break;
      const toFields = (row) => ({
        aweme_id: row.aweme_id,
        "作品链接": row.url ? { link: row.url, text: row.url } : undefined,
        "文案": row.caption ?? "",
        "抖音号": row.douyin_id ?? "",
        "昵称": row.author_nickname ?? "",
        "发布时间": row.published_at ?? "",
        点赞: row.digg_count ?? null, "评论数": row.comment_count ?? null, "收藏数": row.collect_count ?? null,
        "分享数": row.share_count ?? null, "播放数": row.play_count ?? null,
        "来源": (row.sources ?? [row.source]).map(source => source === "internal" ? "内部矩阵" : "外部").join(" / "),
        "命中关键词": (row.keywords ?? [row.keyword]).filter(Boolean).join(" / "),
        "首次采集": row.first_collected_at ?? "", "最近更新": row.last_collected_at ?? "",
      });
      const found = await this.client.findRecordIds(this.tables.works, "aweme_id", rows.map((r) => r.aweme_id));
      const creates = [], updates = [];
      for (const row of rows) {
        if (row.bitable_record_id) {
          updates.push({ record_id: row.bitable_record_id, fields: toFields(row) });
        } else if (found.has(row.aweme_id)) {
          updates.push({ record_id: found.get(row.aweme_id), fields: toFields(row) });
        } else {
          creates.push({ fields: toFields(row) });
        }
      }
      if (creates.length) {
        const data = await this.client.batchCreate(this.tables.works, creates);
        const records = data?.records ?? [];
        const createdById = new Map(records.map(record => {
          const value = record.fields?.aweme_id;
          return [Array.isArray(value) ? value.map(part => part.text ?? '').join('') : value, record.record_id];
        }));
        if (records.length !== creates.length || createdById.size !== creates.length || creates.some(r => !createdById.get(r.fields.aweme_id))) {
          throw new Error("飞书创建记录响应无法按作品 ID 核对；保留脏记录供重试");
        }
        for (const record of creates) this.db.markWorkSynced(record.fields.aweme_id, createdById.get(record.fields.aweme_id));
      }
      if (updates.length) {
        await this.client.batchUpdate(this.tables.works, updates);
        for (const record of updates) {
          this.db.markWorkSynced(record.fields.aweme_id, record.record_id);
        }
      }
      pushed += creates.length + updates.length;
      if (rows.length < this.cfg.pushBatchSize) break;
    }
    return pushed;
  }

  /** 任务完成态 → 「采集任务」表（单条 upsert）。 */
  async pushJob(jobId) {
    if (!this.enabled() || !this.tables?.jobs) return;
    const job = this.db.db.prepare("SELECT * FROM collect_jobs WHERE job_id = ?").get(jobId);
    if (!job) return;
    const fields = {
      job_id: job.job_id, "类型": job.type, "目标": job.target ?? "", "状态": job.status,
      "错误码": job.error_code ?? "", "不完整标记": job.incomplete_flags ?? "",
      "开始": job.started_at ?? "", "结束": job.finished_at ?? "",
      "发现作品": job.works_found ?? 0, "入库作品": job.works_kept ?? 0, "新评论": job.comments_collected ?? 0,
      "备注": job.notes ?? "",
    };
    try {
      if (job.bitable_record_id) {
        await this.client.batchUpdate(this.tables.jobs, [{ record_id: job.bitable_record_id, fields }]);
        return;
      }
      const found = await this.client.findRecordIds(this.tables.jobs, "job_id", [job.job_id]);
      const recordId = found.get(job.job_id);
      if (recordId) {
        await this.client.batchUpdate(this.tables.jobs, [{ record_id: recordId, fields }]);
        this.db.setJobBitable(job.job_id, recordId);
      } else {
        const data = await this.client.api(`/bitable/v1/apps/${this.client.cfg.appToken}/tables/${this.tables.jobs}/records`, { body: { fields } });
        if (data?.record?.record_id) this.db.setJobBitable(job.job_id, data.record.record_id);
      }
    } catch (error) {
      this.log.warn(`[bitable] 推送任务 ${jobId} 失败：${error.message}`);
    }
  }

  /** 任务收尾钩子：推任务态 + 推脏作品。任何失败都不阻断采集流程。 */
  async afterJob(jobId) {
    if (!this.enabled() || this.cfg.autoPush !== true) return;
    try { await this.pushJob(jobId); } catch (error) { this.log.warn(`[bitable] pushJob: ${error.message}`); }
    try { await this.pushWorks(); } catch (error) { this.log.warn(`[bitable] pushWorks: ${error.message}`); }
  }
}
