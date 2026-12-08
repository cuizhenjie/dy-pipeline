// 飞书多维表格（Bitable）客户端。约束（官方文档）：
// - batch_create/batch_update 单次 ≤1000 条；频控 10 QPS；429/code 99991400 → 指数退避
// - records/search 单页 ≤500 条；单条件 "is" 支持多值
// 字段类型：1=Text 2=Number 3=SingleSelect 7=Checkbox 15=Url
export class BitableError extends Error {
  constructor(code, message, status = 502) { super(message); this.code = code; this.status = status; }
}

const BASE = "https://open.feishu.cn/open-apis";
const FIELD_TYPES = { text: 1, number: 2, singleSelect: 3, checkbox: 7, url: 15 };

export class BitableClient {
  constructor(cfg, { fetchImpl = fetch } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.token = null;
    this.tokenExpireAt = 0;
    this.callTimes = [];
    this.throttleTail = Promise.resolve();
  }

  async #getToken() {
    if (this.token && Date.now() < this.tokenExpireAt) return this.token;
    const response = await this.fetch(`${BASE}/auth/v3/tenant_access_token/internal`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: this.cfg.appId, app_secret: this.cfg.appSecret }),
      signal: AbortSignal.timeout(15_000),
    });
    const payload = await response.json();
    if (!response.ok || payload.code !== 0 || !payload.tenant_access_token) throw new BitableError("feishu_token", "获取 tenant_access_token 失败");
    this.token = payload.tenant_access_token;
    this.tokenExpireAt = Date.now() + (payload.expire - 300) * 1000;
    return this.token;
  }

  // 10 QPS 令牌桶（按时间戳窗口）
  async #throttle() {
    const previous = this.throttleTail;
    let release;
    this.throttleTail = new Promise(resolve => { release = resolve; });
    await previous;
    try {
    const now = Date.now();
    this.callTimes = this.callTimes.filter((t) => now - t < 1000);
    if (this.callTimes.length >= 10) {
      await new Promise((r) => setTimeout(r, 1000 - (now - this.callTimes[0]) + 10));
    }
    this.callTimes.push(Date.now());
    } finally { release(); }
  }

  async api(path, { method = "POST", body, retrySafe = method === "GET" || path.includes("/records/search") } = {}, retry = 0) {
    const token = await this.#getToken();
    await this.#throttle();
    const response = await this.fetch(`${BASE}${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const payload = await response.json().catch(() => ({ code: -1, msg: `HTTP ${response.status}` }));
    if (payload.code === 99991400 || response.status === 429) { // 频控：指数退避
      if (retrySafe && retry < 5) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** retry));
        return this.api(path, { method, body, retrySafe }, retry + 1);
      }
    }
    if (payload.code === 99991663 || payload.code === 99991661) { // token 失效：刷新重试一次
      if (retrySafe && retry < 2) { this.token = null; return this.api(path, { method, body, retrySafe }, retry + 1); }
    }
    if (!response.ok || payload.code !== 0) throw new BitableError(`feishu_${payload.code ?? response.status}`, `飞书 API 请求失败 (code ${payload.code ?? response.status})`);
    return payload.data;
  }

  async listTables() {
    const tables = [];
    let pageToken; const seen = new Set();
    do {
      const data = await this.api(`/bitable/v1/apps/${encodeURIComponent(this.cfg.appToken)}/tables?page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`, { method: "GET" });
      tables.push(...(data.items ?? []));
      pageToken = data.page_token && data.has_more ? data.page_token : null;
      if (data.has_more && (!pageToken || seen.has(pageToken))) throw new BitableError("incomplete_pagination", "表分页响应不完整");
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
    return tables;
  }

  async resolveWiki(token) {
    const data = await this.api(`/wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`, { method: "GET" });
    if (data?.node?.obj_type !== "bitable" || !data.node.obj_token) throw new BitableError("not_bitable", "知识库链接不是多维表格", 400);
    return data.node.obj_token;
  }

  async listFields(tableId) {
    const fields = []; let pageToken; const seen = new Set();
    do {
      const data = await this.api(`/bitable/v1/apps/${encodeURIComponent(this.cfg.appToken)}/tables/${encodeURIComponent(tableId)}/fields?page_size=100${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`, { method: "GET" });
      if (!Array.isArray(data?.items)) throw new BitableError("invalid_schema", "字段响应结构异常");
      fields.push(...data.items);
      pageToken = data.has_more ? data.page_token : null;
      if (data.has_more && (!pageToken || seen.has(pageToken))) throw new BitableError("incomplete_pagination", "字段分页响应不完整");
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
    return fields;
  }

  async ensureTable(name, fields) {
    const tables = await this.listTables();
    const existing = tables.find((t) => t.name === name);
    if (existing) return existing.table_id;
    const data = await this.api(`/bitable/v1/apps/${this.cfg.appToken}/tables`, {
      body: { table: { name, default_view_name: "表格", fields: fields.map((f) => ({ field_name: f.name, type: FIELD_TYPES[f.type] ?? 1 })) } },
    });
    return data.table_id;
  }

  /** 按"唯一键字段 is [ids]"批量查询已有记录，返回 Map<keyValue, record_id>。ids 分片（每片 20）以避免过滤条件过大。 */
  async findRecordIds(tableId, keyField, ids) {
    const found = new Map();
    const list = [...ids];
    for (let index = 0; index < list.length; index += 20) {
      const chunk = list.slice(index, index + 20);
      let pageToken; const seen = new Set();
      do {
        const data = await this.api(`/bitable/v1/apps/${this.cfg.appToken}/tables/${tableId}/records/search?page_size=500${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`, {
          body: { field_names: [keyField], filter: { conjunction: "and", conditions: [{ field_name: keyField, operator: "is", value: chunk }] } },
        });
        for (const record of data.items ?? []) {
          const value = record.fields?.[keyField];
          const key = Array.isArray(value) ? value.map(part => part.text ?? '').join('') : value;
          if (key != null) {
            if (found.has(String(key)) && found.get(String(key)) !== record.record_id) throw new BitableError("duplicate_remote_key", "远端唯一键存在重复，请通过明确预览更新所有匹配行");
            found.set(String(key), record.record_id);
          }
        }
        pageToken = data.page_token && data.has_more ? data.page_token : null;
        if (data.has_more && (!pageToken || seen.has(pageToken))) throw new BitableError("incomplete_pagination", "匹配查询分页不完整");
        if (pageToken) seen.add(pageToken);
      } while (pageToken);
    }
    return found;
  }

  async batchCreate(tableId, records) { // records: [{record_id? 无, fields}]
    const created = [];
    for (let index = 0; index < records.length; index += 1000) {
      const data = await this.api(`/bitable/v1/apps/${this.cfg.appToken}/tables/${tableId}/records/batch_create`,
        { body: { records: records.slice(index, index + 1000) } });
      if (!Array.isArray(data?.records) || data.records.length !== Math.min(1000, records.length - index) || data.records.some(r => !r.record_id)) throw new BitableError("incomplete_create_response", "创建记录响应不完整，需重新核对远端后再操作");
      created.push(...data.records);
    }
    return { records: created };
  }

  async batchUpdate(tableId, records) { // records: [{record_id, fields}]
    for (let index = 0; index < records.length; index += 500) {
      await this.api(`/bitable/v1/apps/${this.cfg.appToken}/tables/${tableId}/records/batch_update`,
        { body: { records: records.slice(index, index + 500) } });
    }
  }

  /** 拉全表记录（用于关键词反向同步），返回 [{record_id, fields}] */
  async listAllRecords(tableId, fieldNames, { viewId, maxRecords = 10000 } = {}) {
    const out = [];
    let pageToken; const seen = new Set(); const recordIds = new Set();
    do {
      const data = await this.api(`/bitable/v1/apps/${encodeURIComponent(this.cfg.appToken)}/tables/${encodeURIComponent(tableId)}/records/search?page_size=500${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`, {
        body: { ...(fieldNames ? { field_names: fieldNames } : {}), ...(viewId ? { view_id: viewId } : {}) },
      });
      if (!Array.isArray(data?.items)) throw new BitableError("invalid_records", "记录响应结构异常");
      for (const row of data.items) {
        if (!row.record_id || recordIds.has(row.record_id)) throw new BitableError("unstable_pagination", "记录分页存在重复或缺失标识，请重新预览");
        recordIds.add(row.record_id); out.push(row);
      }
      if (out.length > maxRecords) throw new BitableError("too_many_rows", `记录超过 ${maxRecords} 行，请缩小视图范围`, 400);
      pageToken = data.page_token && data.has_more ? data.page_token : null;
      if (data.has_more && (!pageToken || seen.has(pageToken))) throw new BitableError("incomplete_pagination", "记录分页响应不完整");
      if (pageToken) seen.add(pageToken);
    } while (pageToken);
    return out;
  }
}

export const WORKS_FIELDS = [
  { name: "aweme_id", type: "text" },
  { name: "作品链接", type: "url" },
  { name: "文案", type: "text" },
  { name: "抖音号", type: "text" },
  { name: "昵称", type: "text" },
  { name: "发布时间", type: "text" },
  { name: "点赞", type: "number" }, { name: "评论数", type: "number" }, { name: "收藏数", type: "number" },
  { name: "分享数", type: "number" }, { name: "播放数", type: "number" },
  { name: "来源", type: "singleSelect" },
  { name: "命中关键词", type: "text" },
  { name: "首次采集", type: "text" }, { name: "最近更新", type: "text" },
];
export const KEYWORDS_FIELDS = [
  { name: "keyword", type: "text" },
  { name: "enabled", type: "checkbox" },
  { name: "备注", type: "text" },
];
export const JOBS_FIELDS = [
  { name: "job_id", type: "text" },
  { name: "类型", type: "text" },
  { name: "目标", type: "text" },
  { name: "状态", type: "singleSelect" },
  { name: "错误码", type: "text" },
  { name: "不完整标记", type: "text" },
  { name: "开始", type: "text" }, { name: "结束", type: "text" },
  { name: "发现作品", type: "number" }, { name: "入库作品", type: "number" }, { name: "新评论", type: "number" },
  { name: "备注", type: "text" },
];
