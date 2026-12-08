import { randomUUID } from 'node:crypto';
import { BitableClient } from './bitable.mjs';

const TTL = 15 * 60_000;
const METRICS = new Set(['digg_count', 'comment_count', 'share_count', 'collect_count']);
const OUTPUTS = new Set([...METRICS, 'last_collected_at', 'collection_status', 'incomplete_flags', 'aweme_id', 'url']);
const error = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const text = value => typeof value === 'string' ? value : Array.isArray(value) && value.every(v => typeof v?.text === 'string')
  ? value.map(v => v.text).join('') : null;
const readonly = field => Boolean(field.is_read_only || field.read_only || field.readonly || field.property?.is_read_only);
const ownerAlive = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (cause) { return cause.code !== 'ESRCH'; } // Permission errors do not prove that an owner is dead.
};
const workId = value => {
  if (typeof value !== 'string' || !/^\d{5,30}$/.test(value.trim())) throw error('invalid_work_id', '作品 ID 必须为 5–30 位数字文本');
  return value.trim();
};

function parseTarget(input) {
  let url;
  try { url = new URL(input.url); } catch { throw error('invalid_bitable_url', '请提供飞书多维表格或知识库链接'); }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.feishu.cn') || url.port || url.username || url.password) {
    throw error('invalid_bitable_url', '仅支持 https://*.feishu.cn 下的多维表格链接');
  }
  const match = url.pathname.match(/^\/(base|wiki)\/([A-Za-z0-9_-]{5,200})\/?$/);
  if (!match) throw error('invalid_bitable_url', '链接须指向 base 或 wiki 页面');
  const table = url.searchParams.get('table');
  if (input.tableId && table && input.tableId !== table) throw error('table_conflict', '所选表与链接中的表不一致');
  const tableId = input.tableId ?? table, viewId = url.searchParams.get('view');
  for (const [key, value] of [['tableId', tableId], ['viewId', viewId]]) {
    if (value != null && (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value))) throw error('invalid_target', `${key} 无效`);
  }
  const clean = new URL(`${url.origin}/${match[1]}/${match[2]}`);
  if (tableId) clean.searchParams.set('table', tableId);
  if (viewId) clean.searchParams.set('view', viewId);
  return { kind: match[1], token: match[2], url: clean.href, tableId, viewId };
}

function cell(value, field) {
  if (value == null || value === '') return { kind: 'empty', value: null };
  if ([19, 20].includes(field.type)) return { kind: 'formula', value: null };
  if (typeof value === 'number') return { kind: 'number', value };
  if (field.type === 15 && value && typeof value.link === 'string') return { kind: 'link', value: value.text ?? value.link, hyperlink: value.link };
  const content = text(value);
  if (content !== null) return { kind: 'text', value: content };
  return { kind: 'formula', value: null };
}

function normalized(value, field) {
  if (value == null || value === '') return null;
  if (field.type === 1) return text(value) ?? value;
  if (field.type === 15) return typeof value?.link === 'string' ? { link: value.link, text: value.text ?? value.link } : value;
  return value;
}

/** Explicit, persisted read/preview/write exchange. Never owns collection or retries writes. */
export class BitableExchange {
  constructor({ config, db, clientFactory = cfg => new BitableClient(cfg) }) {
    this.cfg = config.bitable ?? {};
    this.db = db;
    this.clientFactory = clientFactory;
    this.clients = new Map();
    this.locks = new Map();
    this.ownerToken = randomUUID();
    db.db.exec(`CREATE TABLE IF NOT EXISTS bitable_writebacks (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS bitable_writeback_targets (
      target TEXT PRIMARY KEY, plan_id TEXT NOT NULL UNIQUE, owner_pid INTEGER NOT NULL, owner_token TEXT NOT NULL
    )`);
    db.transaction(() => {
      for (const lock of db.db.prepare('SELECT * FROM bitable_writeback_targets').all()) {
        if (!ownerAlive(lock.owner_pid)) db.db.prepare('DELETE FROM bitable_writeback_targets WHERE target=? AND owner_token=?').run(lock.target, lock.owner_token);
      }
      // Another instance may be constructed while this process is executing a
      // plan. A live persisted owner is not an interrupted request.
      for (const row of db.db.prepare(`SELECT w.payload FROM bitable_writebacks w
        WHERE w.status='executing' AND NOT EXISTS(SELECT 1 FROM bitable_writeback_targets t WHERE t.plan_id=w.id)`).all()) {
        const plan = JSON.parse(row.payload);
        plan.status = 'uncertain';
        for (const item of plan.rows) if (['ready', 'uncertain'].includes(item.status)) {
          item.status = 'uncertain'; item.reason = '进程中断，结果须人工核对并重新预览';
        }
        this.#save(plan);
      }
    });
  }

  status() {
    const configured = [this.cfg.appId, this.cfg.appSecret].every(v => typeof v === 'string' && Boolean(v.trim()));
    const enabled = (this.cfg.manualEnabled === true || this.cfg.enabled === true) && configured;
    return { enabled, configured, autoPush: this.cfg.autoPush === true,
      ...(!enabled ? { reason: configured ? '未开启手动飞书集成' : '未配置飞书应用凭据' } : {}) };
  }

  #assertEnabled() { if (!this.status().enabled) throw error('bitable_unavailable', this.status().reason, 409); }
  #client(appToken) {
    if (!this.clients.has(appToken)) this.clients.set(appToken, this.clientFactory({ ...this.cfg, appToken }));
    return this.clients.get(appToken);
  }

  async #schema(input) {
    this.#assertEnabled();
    const parsed = parseTarget(input);
    const appToken = parsed.kind === 'wiki' ? await this.#client().resolveWiki(parsed.token) : parsed.token;
    const client = this.#client(appToken);
    const tables = (await client.listTables()).map(t => ({ id: t.table_id, name: t.name }));
    const tableId = parsed.tableId ?? (tables.length === 1 ? tables[0].id : null);
    if (!tableId) return { target: null, tables, fields: [], needsTable: true };
    if (!tables.some(t => t.id === tableId)) throw error('table_not_found', '链接中的数据表不存在或当前应用无权访问', 404);
    const fields = (await client.listFields(tableId)).map(f => ({ id: f.field_id, name: f.field_name, type: Number(f.type), readonly: readonly(f) }));
    if (fields.some(f => !f.id || !f.name || !Number.isInteger(f.type)) || new Set(fields.map(f => f.id)).size !== fields.length) {
      throw error('invalid_schema', '表字段结构异常', 502);
    }
    const target = { url: parsed.url, appToken, tableId, ...(parsed.viewId ? { viewId: parsed.viewId } : {}) };
    return { target, tables, fields, needsTable: false };
  }

  async schema(input) { return this.#schema(input); }

  async readSource(input) {
    const schema = await this.#schema(input);
    if (schema.needsTable) throw error('table_required', '链接包含多张表，请先选择数据表');
    const { target, fields, tables } = schema;
    const records = await this.#client(target.appToken).listAllRecords(target.tableId, fields.map(f => f.name), { viewId: target.viewId, maxRecords: 1000 });
    return { kind: 'bitable', filename: tables.find(t => t.id === target.tableId)?.name ?? target.tableId, source: target,
      columns: fields.map(f => ({ key: f.id, label: f.name, type: f.type })),
      rawRows: records.map((r, index) => ({ rowNumber: index + 1, recordId: r.record_id,
        cells: Object.fromEntries(fields.map(f => [f.id, cell(r.fields?.[f.name], f)])) })) };
  }

  #validateMapping(request, schema) {
    const all = new Map(schema.fields.map(f => [f.id, f]));
    const identity = all.get(request.workIdField);
    if (!identity || identity.type !== 1 || identity.readonly) throw error('invalid_id_field', '作品 ID 列必须是可写文本列');
    if (request.workIdField === request._source?.shareField) throw error('invalid_id_field', '原始分享列必须保留，请另选作品 ID 文本列');
    if (!request.fields || typeof request.fields !== 'object' || Array.isArray(request.fields)) throw error('invalid_mapping', '请选择回传字段');
    const entries = Object.entries(request.fields);
    if (!entries.length || entries.some(([key, id]) => !OUTPUTS.has(key) || typeof id !== 'string') ||
        new Set(entries.map(([, id]) => id)).size !== entries.length || entries.some(([key, id]) =>
          key === 'aweme_id' ? id !== request.workIdField : id === request.workIdField) ||
        entries.some(([, id]) => id === request._source?.shareField)) {
      throw error('invalid_mapping', '回传字段无效或重复');
    }
    for (const [key, id] of entries) {
      const f = all.get(id);
      const allowed = METRICS.has(key) ? [2] : key === 'last_collected_at' ? [1, 5] : key === 'url' ? [1, 15] : [1];
      if (!f || f.readonly || !allowed.includes(f.type)) throw error('invalid_field_type', `${key} 的目标列类型不可写或不匹配`);
    }
    const selected = new Map([identity, ...entries.map(([, id]) => all.get(id))].map(f => [f.id, f]));
    if (request._source) {
      const source = all.get(request._source.shareField), original = request._source.column;
      if (!source || source.type !== original.type || source.name !== original.label) throw error('source_schema_changed', '原始分享列已变化，请重新导入', 409);
      selected.set(source.id, source);
    }
    return [...selected.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async #scan(request) {
    const schema = await this.#schema(request);
    if (schema.needsTable) throw error('table_required', '请先选择数据表');
    const fields = this.#validateMapping(request, schema);
    const records = await this.#client(schema.target.appToken).listAllRecords(schema.target.tableId, fields.map(f => f.name), { viewId: schema.target.viewId, maxRecords: 10000 });
    const identity = fields.find(f => f.id === request.workIdField), wanted = new Set(request.workIds);
    const rows = [];
    const members = records.map(r => r.record_id).sort();
    if (request._source) {
      const source = request._source;
      if (schema.target.appToken !== source.target.appToken || schema.target.tableId !== source.target.tableId ||
          (schema.target.viewId ?? null) !== (source.target.viewId ?? null)) throw error('source_target_changed', '来源目标已变化，请重新导入', 409);
      if (canonical(members) !== canonical(source.members)) throw error('source_records_changed', '来源视图记录集合已变化，请重新导入', 409);
      const share = fields.find(f => f.id === source.shareField);
      for (const sourceRow of source.rows) {
        const record = records.find(r => r.record_id === sourceRow.recordId);
        if (!record || canonical(cell(record.fields?.[share.name], share)) !== canonical(sourceRow.shareCell)) throw error('source_share_changed', '原始分享内容已变化，请重新导入', 409);
        const rawId = record.fields?.[identity.name], currentId = rawId == null || rawId === '' || (Array.isArray(rawId) && rawId.length === 0) ? '' : text(rawId)?.trim();
        if (currentId !== '' && currentId !== sourceRow.workId) throw error('existing_id_conflict', '目标 ID 列已有不同作品 ID，未覆盖', 409);
        rows.push({ recordId: record.record_id, workId: sourceRow.workId,
          values: Object.fromEntries(fields.map(f => [f.id, normalized(record.fields?.[f.name], f)])) });
      }
      rows.sort((a, b) => a.recordId.localeCompare(b.recordId));
      return { target: schema.target, fields, rows, members };
    }
    for (const record of records) {
      const id = text(record.fields?.[identity.name])?.trim();
      if (!wanted.has(id)) continue;
      rows.push({ recordId: record.record_id, workId: id,
        values: Object.fromEntries(fields.map(f => [f.id, normalized(record.fields?.[f.name], f)])) });
    }
    rows.sort((a, b) => a.recordId.localeCompare(b.recordId));
    return { target: schema.target, fields, rows };
  }

  async previewWriteback(body, sourceImport = undefined) {
    this.#assertEnabled();
    if (body.importId && !sourceImport) throw error('source_import_required', '需要服务端读取可信来源批次');
    let source;
    if (sourceImport) {
      if (['url', 'tableId', 'workIds'].some(key => key in body)) throw error('import_target_is_frozen', '来源批次的目标与作品集合不可覆盖', 409);
      if (sourceImport.kind !== 'bitable' || !sourceImport.source || !sourceImport.mapping?.workUrl || !Array.isArray(sourceImport.rawRows)) throw error('invalid_source_import', '需要保留原始分享列的飞书导入批次');
      const shareField = sourceImport.mapping.workUrl;
      const column = sourceImport.columns.find(c => c.key === shareField);
      const valid = sourceImport.rows.filter(r => ['valid', 'duplicate'].includes(r.status));
      if (!valid.length || valid.length > 1000 || !column) throw error('invalid_source_rows', '来源批次没有有效作品行或超出上限');
      const rows = valid.map(row => {
        const original = sourceImport.rawRows.find(r => r.recordId === row.recordId);
        if (!row.recordId || !original?.cells || !(shareField in original.cells)) throw error('missing_source_row', '来源原始行不完整');
        const id = workId(row.workId);
        return { recordId: row.recordId, workId: id, url: `https://www.douyin.com/video/${id}`, shareCell: structuredClone(original.cells[shareField]) };
      });
      if (new Set(rows.map(r => r.recordId)).size !== rows.length) throw error('duplicate_source_record', '来源记录标识重复');
      source = { target: structuredClone(sourceImport.source), shareField, column, rows, members: sourceImport.rawRows.map(r => r.recordId).sort() };
    }
    const ids = source ? source.rows.map(r => r.workId) : body.workIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000) throw error('invalid_work_ids', '请选择 1–1000 个作品 ID');
    const request = { url: source?.target.url ?? body.url, ...(source?.target.tableId || body.tableId ? { tableId: source?.target.tableId ?? body.tableId } : {}), workIdField: body.workIdField,
      fields: structuredClone(body.fields), workIds: [...new Set(ids.map(workId))], ...(source ? { _source: source } : {}) };
    const snapshot = await this.#scan(request);
    const rows = [];
    for (const id of request.workIds) {
      const matches = snapshot.rows.filter(r => r.workId === id), work = this.db.getWork(id);
      if (!matches.length) { rows.push({ workId: id, status: 'unmatched', before: {}, after: {}, reason: '目标表没有匹配作品 ID，不创建记录' }); continue; }
      for (const match of matches) {
        const after = {};
        for (const [key, fieldId] of Object.entries(request.fields)) {
          const value = key === 'aweme_id' ? id : key === 'url' ? `https://www.douyin.com/video/${id}` : work?.[key];
          if (value == null) continue;
          const field = snapshot.fields.find(f => f.id === fieldId);
          if (METRICS.has(key)) {
            if (!Number.isSafeInteger(value) || value < 0) throw error('invalid_metric', '指标不是有效的非负整数');
            after[fieldId] = value;
          } else if (key === 'last_collected_at') {
            const ms = Date.parse(value);
            if (!Number.isFinite(ms)) throw error('invalid_metric_time', '采集时间无效');
            after[fieldId] = field.type === 5 ? ms : value;
          } else if (key === 'url' && field.type === 15) after[fieldId] = { link: value, text: value };
          else after[fieldId] = Array.isArray(value) ? value.join(' / ') : String(value);
        }
        rows.push({ workId: id, recordId: match.recordId, before: match.values, after,
          status: Object.keys(after).length ? 'ready' : 'skipped', ...(!Object.keys(after).length ? { reason: '所选字段尚无已知值' } : {}) });
      }
    }
    const createdAt = new Date().toISOString();
    const plan = { id: randomUUID(), status: 'preview', createdAt, expiresAt: new Date(Date.now() + TTL).toISOString(),
      target: snapshot.target, workIdField: request.workIdField, fields: request.fields, rows, ...(sourceImport ? { importId: sourceImport.id } : {}),
      _request: request, _snapshot: snapshot };
    this.#save(plan);
    return this.#public(plan);
  }

  #counts(plan) {
    return { works: plan._request.workIds.length, matchedWorks: new Set(plan.rows.filter(r => r.recordId).map(r => r.workId)).size,
      matchedRows: plan.rows.filter(r => r.recordId).length,
      ...Object.fromEntries(['ready', 'updated', 'unmatched', 'skipped', 'failed', 'uncertain'].map(s => [s, plan.rows.filter(r => r.status === s).length])) };
  }
  #public(plan) { const { _request, _snapshot, ...visible } = plan; return structuredClone({ ...visible, counts: this.#counts(plan) }); }
  #save(plan) {
    this.db.db.prepare(`INSERT INTO bitable_writebacks(id,status,payload,created_at) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload`).run(plan.id, plan.status, JSON.stringify(plan), plan.createdAt);
  }
  #load(id) { const row = this.db.db.prepare('SELECT payload FROM bitable_writebacks WHERE id=?').get(id); return row ? JSON.parse(row.payload) : null; }
  getWriteback(id) { const plan = this.#load(id); return plan ? this.#public(plan) : null; }

  async #recheck(request) {
    try { return await this.#scan(request); }
    catch (cause) {
      // These mappings were valid when frozen. A later rejection describes
      // remote schema drift, not a newly invalid user request.
      if (['invalid_id_field', 'invalid_field_type', 'table_required', 'table_not_found'].includes(cause.code)) {
        throw error('writeback_conflict', '目标表或已选字段的类型、可写性已变化，请重新预览', 409);
      }
      throw cause;
    }
  }

  async executeWriteback(id) {
    this.#assertEnabled();
    const initial = this.#load(id);
    if (!initial) throw error('writeback_not_found', '回传计划不存在', 404);
    if (initial.status === 'completed') return this.#public(initial);
    if (initial.status !== 'preview') throw error('writeback_not_replayable', '该计划不可重放，请核对结果后重新预览', 409);
    const key = `${initial.target.appToken}/${initial.target.tableId}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => gate);
    this.locks.set(key, tail);
    await previous.catch(() => {});
    try { return await this.#execute(id); }
    finally { release(); if (this.locks.get(key) === tail) this.locks.delete(key); }
  }

  async #execute(id) {
    const plan = this.#load(id);
    if (plan.status === 'completed') return this.#public(plan);
    if (plan.status !== 'preview') throw error('writeback_not_replayable', '计划已执行或结果待核对', 409);
    if (Date.parse(plan.expiresAt) <= Date.now()) throw error('preview_expired', '预览已过期，请重新预览', 410);
    const target = `${plan.target.appToken}/${plan.target.tableId}`;
    this.db.transaction(() => {
      const occupied = this.db.db.prepare('INSERT OR IGNORE INTO bitable_writeback_targets(target,plan_id,owner_pid,owner_token) VALUES(?,?,?,?)')
        .run(target, id, process.pid, this.ownerToken);
      if (occupied.changes !== 1) throw error('writeback_target_busy', '该数据表已有回传正在执行，请稍后重新核对预览', 409);
      const claim = this.db.db.prepare("UPDATE bitable_writebacks SET status='executing' WHERE id=? AND status='preview'").run(id);
      if (claim.changes !== 1) throw error('writeback_busy', '计划正在执行', 409);
      plan.status = 'executing'; this.#save(plan);
    });
    let touched = false;
    try {
      let expected = plan._snapshot;
      const ready = plan.rows.filter(r => r.status === 'ready');
      // Even an empty patch must recheck the target before completing its preview.
      for (let offset = 0; offset < Math.max(1, ready.length); offset += 500) {
        const fresh = await this.#recheck(plan._request);
        if (canonical(fresh) !== canonical(expected)) {
          plan.status = 'conflict';
          for (const row of plan.rows) if (row.status === 'ready') { row.status = 'conflict'; row.reason = '目标表、字段或行值已变化，请重新预览'; }
          this.#save(plan);
          throw error('writeback_conflict', '目标表已变化，没有继续覆盖；请重新预览', 409);
        }
        const batch = ready.slice(offset, offset + 500);
        if (!batch.length) break;
        const names = new Map(fresh.fields.map(f => [f.id, f.name]));
        const patches = batch.map(row => ({ record_id: row.recordId, fields: Object.fromEntries(Object.entries(row.after).map(([fieldId, value]) => [names.get(fieldId), value])) }));
        for (const row of batch) row.status = 'uncertain';
        this.#save(plan); touched = true;
        try { await this.#client(plan.target.appToken).batchUpdate(plan.target.tableId, patches); } catch { /* Read back; never resend an ambiguous write. */ }
        let observed;
        try { observed = await this.#scan(plan._request); } catch { /* Uncertain until operator checks. */ }
        for (const row of batch) {
          const actual = observed?.rows.find(r => r.recordId === row.recordId && r.workId === row.workId);
          const sameSchema = observed && canonical(observed.fields) === canonical(fresh.fields) && canonical(observed.target) === canonical(fresh.target) &&
            canonical(observed.rows.map(r => [r.recordId, r.workId])) === canonical(fresh.rows.map(r => [r.recordId, r.workId]));
          if (sameSchema && actual && Object.entries(row.after).every(([fieldId, value]) => canonical(actual.values[fieldId]) === canonical(value))) row.status = 'updated';
          else row.reason = '无法确认远端写入结果；不会自动重试';
        }
        this.#save(plan);
        if (batch.some(r => r.status === 'uncertain')) {
          for (const row of plan.rows) if (row.status === 'ready') { row.status = 'skipped'; row.reason = '前一批结果不确定，已停止后续写入'; }
          break;
        }
        expected = structuredClone(expected);
        for (const row of batch) Object.assign(expected.rows.find(r => r.recordId === row.recordId).values, row.after);
      }
      const counts = this.#counts(plan);
      plan.status = counts.uncertain ? (counts.updated ? 'partial' : 'uncertain') : 'completed';
      this.#save(plan); return this.#public(plan);
    } catch (cause) {
      if (cause.status === 409 && plan.status !== 'conflict') {
        plan.status = 'conflict';
        for (const row of plan.rows) if (row.status === 'ready') { row.status = 'conflict'; row.reason = cause.message; }
        this.#save(plan);
      } else if (plan.status !== 'conflict') {
        plan.status = touched ? 'partial' : 'failed';
        for (const row of plan.rows) if (row.status === 'ready') { row.status = 'failed'; row.reason = '复核失败，未发送该行'; }
        this.#save(plan);
      }
      throw cause;
    } finally {
      this.db.db.prepare('DELETE FROM bitable_writeback_targets WHERE target=? AND plan_id=? AND owner_token=?').run(target, id, this.ownerToken);
    }
  }
}
