import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const defaults = {
  collector: { searchMaxPages: 3, maxWorksPerKeyword: 30 },
  filters: { publishedWithinDays: 15, minDiggCount: 50 },
};
const invalid = message => Object.assign(new Error(message), { status: 400, code: 'invalid_settings' });

function permit(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(name => !names.includes(name))) {
    throw invalid('设置包含无法识别的字段或格式。');
  }
}

function mergeChanges(previous, patch) {
  permit(patch, Object.keys(defaults));
  const next = structuredClone(previous);
  for (const [section, fields] of Object.entries(patch)) {
    permit(fields, Object.keys(defaults[section]));
    for (const [key, value] of Object.entries(fields)) {
      const min = key === 'minDiggCount' ? 0 : 1;
      const max = section === 'collector' ? 10000 : Number.MAX_SAFE_INTEGER;
      if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(key + ' 超出允许的整数范围。');
      next[section][key] = value;
    }
  }
  return next;
}

export function createWorkbenchSettings(config) {
  const location = config.dataDir && path.join(config.dataDir, 'workbench-settings.json');
  let current = structuredClone(defaults);
  // Match existing pipeline limits unless the workbench has explicitly overridden a field.
  for (const section of ['collector', 'filters']) {
    for (const key of Object.keys(defaults[section])) current[section][key] = config[section]?.[key] ?? defaults[section][key];
  }
  let overrides = {};
  if (location) {
    try { overrides = JSON.parse(readFileSync(location, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取工作台设置文件。'); }
  }
  // Drop legacy local LLM overrides from older workbench-settings.json files cleanly.
  if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) delete overrides.llm;
  function activate(next) {
    current = next;
    for (const section of Object.keys(defaults)) Object.assign(config[section] ??= {}, next[section]);
  }
  activate(mergeChanges(current, overrides));
  function read() {
    return { collector: { ...current.collector }, filters: { ...current.filters } };
  }
  function update(patch) {
    if (patch && typeof patch === 'object' && !Array.isArray(patch) && Object.hasOwn(patch, 'llm')) {
      throw invalid('语言模型已统一使用外层 DSH 全局配置，请在 DSH 设置 → 模型 中管理。');
    }
    const next = mergeChanges(current, patch);
    if (!location) throw Object.assign(new Error('管道缺少数据目录，无法保存设置。'), { status: 503 });
    const changes = structuredClone(overrides);
    for (const [section, fields] of Object.entries(patch)) {
      changes[section] ??= {};
      for (const key of Object.keys(fields)) changes[section][key] = next[section][key];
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
