import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const defaults = {
  llm: { enabled: false, baseUrl: '', model: '', apiKey: '' },
  collector: { searchMaxPages: 3, maxWorksPerKeyword: 30 },
  filters: { publishedWithinDays: 15, minDiggCount: 50 },
};
const invalid = message => Object.assign(new Error(message), { status: 400, code: 'invalid_settings' });

function permit(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(name => !names.includes(name))) {
    throw invalid('设置包含无法识别的字段或格式。');
  }
}

function textField(value, limit, label) {
  if (typeof value !== 'string' || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid(label + '格式无效。');
  return value.trim();
}

function normalizeEndpoint(input) {
  const text = textField(input, 1024, '模型服务地址');
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch { throw invalid('请输入完整的模型 API 基础地址。'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw invalid('模型地址须使用 HTTPS 或本机 HTTP，且不能包含账号、密码、查询参数或片段。');
  }
  return url.href.replace(/\/+$/, '');
}

function mergeChanges(previous, patch, { requireComplete = true } = {}) {
  permit(patch, Object.keys(defaults));
  const next = structuredClone(previous);
  for (const [section, fields] of Object.entries(patch)) {
    permit(fields, Object.keys(defaults[section]));
    if (section === 'llm') {
      if ('enabled' in fields && typeof fields.enabled !== 'boolean') throw invalid('模型启用状态无效。');
      if ('enabled' in fields) next.llm.enabled = fields.enabled;
      if ('baseUrl' in fields) {
        next.llm.baseUrl = normalizeEndpoint(fields.baseUrl);
        if (next.llm.baseUrl !== previous.llm.baseUrl) next.llm.apiKey = '';
      }
      if ('model' in fields) next.llm.model = textField(fields.model, 200, '模型名称');
      if ('apiKey' in fields) next.llm.apiKey = fields.apiKey === null ? '' : textField(fields.apiKey, 4096, 'API Key');
    } else {
      for (const [key, value] of Object.entries(fields)) {
        const min = key === 'minDiggCount' ? 0 : 1;
        const max = section === 'collector' ? 10000 : Number.MAX_SAFE_INTEGER;
        if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(key + ' 超出允许的整数范围。');
        next[section][key] = value;
      }
    }
  }
  if (requireComplete && next.llm.enabled && (!next.llm.baseUrl || !next.llm.model)) throw invalid('启用 LLM 前请填写模型服务地址和模型名称。');
  return next;
}

export function createWorkbenchSettings(config) {
  const location = config.dataDir && path.join(config.dataDir, 'workbench-settings.json');
  let current = structuredClone(defaults);
  // Match existing pipeline limits unless the workbench has explicitly overridden a field.
  for (const section of ['collector', 'filters']) {
    for (const key of Object.keys(defaults[section])) current[section][key] = config[section]?.[key] ?? defaults[section][key];
  }
  if (config.llm) current = mergeChanges(current, { llm: config.llm }, { requireComplete: false });
  let overrides = {};
  if (location) {
    try { overrides = JSON.parse(readFileSync(location, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取工作台设置文件。'); }
  }
  function activate(next) {
    current = next;
    for (const section of Object.keys(defaults)) Object.assign(config[section] ??= {}, next[section]);
  }
  const restored = mergeChanges(current, overrides, { requireComplete: false });
  if (restored.llm.enabled && (!restored.llm.baseUrl || !restored.llm.model)) {
    restored.llm.enabled = false;
    overrides.llm = { ...overrides.llm, enabled: false };
  }
  activate(restored);
  function read() {
    const { enabled, baseUrl, model, apiKey } = current.llm;
    return { llm: { enabled, baseUrl, model, hasApiKey: Boolean(apiKey) }, collector: { ...current.collector }, filters: { ...current.filters } };
  }
  function update(patch) {
    if (patch?.llm && Object.hasOwn(patch.llm, 'apiKey') && patch.llm.apiKey !== null) {
      if (!Object.hasOwn(patch.llm, 'baseUrl') || !normalizeEndpoint(patch.llm.baseUrl)) throw invalid('更新密钥时须同时指定对应的模型服务地址。');
      if (!textField(patch.llm.apiKey, 4096, 'API Key')) throw invalid('API Key 不能为空白。如需删除，请勾选清除密钥。');
    }
    const next = mergeChanges(current, patch);
    if (!location) throw Object.assign(new Error('管道缺少数据目录，无法保存设置。'), { status: 503 });
    const changes = structuredClone(overrides);
    for (const [section, fields] of Object.entries(patch)) {
      changes[section] ??= {};
      for (const key of Object.keys(fields)) changes[section][key] = next[section][key];
    }
    if (patch.llm && (Object.hasOwn(patch.llm, 'apiKey') || next.llm.baseUrl !== current.llm.baseUrl)) {
      changes.llm.apiKey = next.llm.apiKey;
      changes.llm.baseUrl = next.llm.baseUrl;
    }
    if (patch.llm && next.llm.enabled) {
      // A saved model choice must remain usable if deployment defaults later change.
      changes.llm.baseUrl = next.llm.baseUrl;
      changes.llm.model = next.llm.model;
    }
    const temporary = location + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify(changes, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temporary, location);
    } finally {
      rmSync(temporary, { force: true });
    }
    overrides = changes;
    activate(next);
    return read();
  }
  return { read, update };
}
