import { randomUUID } from 'node:crypto';
import { CREATOR_LIMITS, JOB_KINDS, JOB_STATUSES } from './creatorContract.mjs';

const terminal = new Set(['completed', 'failed', 'cancelled']);
const now = () => new Date().toISOString();

export function jobView(row) {
  if (!row) return null;
  let result = null;
  if (row.result) {
    try { result = JSON.parse(row.result); } catch { result = null; }
  }
  return {
    id: row.id,
    projectId: row.project_id ?? null,
    kind: row.kind,
    status: row.status,
    progress: row.progress ?? 0,
    stage: row.stage ?? '',
    error: row.error ?? '',
    result,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at ?? null,
  };
}

export function createJob(sql, { projectId = null, kind, stage = '排队中', status = 'queued', payload = null }) {
  if (!JOB_KINDS.includes(kind)) throw new Error('无效的创作任务类型。');
  const id = randomUUID();
  const at = now();
  sql.prepare(`INSERT INTO creator_jobs(id, project_id, kind, status, progress, stage, error, result, created_at, updated_at, finished_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, kind, status, 0, stage, null, null, at, at, null);
  if (payload !== null) {
    // 仅内部追踪使用，不对外暴露。
    sql.prepare('UPDATE creator_jobs SET payload=? WHERE id=?').run(JSON.stringify(payload), id);
  }
  return jobView(getJobRow(sql, id));
}

export function getJobRow(sql, id) {
  return sql.prepare('SELECT * FROM creator_jobs WHERE id=?').get(id);
}

export function getJob(sql, id) {
  return jobView(getJobRow(sql, id));
}

export function updateJob(sql, id, patch) {
  const current = getJobRow(sql, id);
  if (!current) return null;
  if (current.status !== undefined && terminal.has(current.status) && patch.status && terminal.has(patch.status) === false) {
    // 终态不可回退；重复写终态允许（用于幂等收尾）。
  }
  const allowed = ['status', 'progress', 'stage', 'error', 'result'];
  const keys = Object.keys(patch).filter(key => allowed.includes(key));
  if (!keys.length) return jobView(current);
  const sets = keys.map(key => `${key}=?`);
  const values = keys.map(key => {
    if (key === 'result') return patch[key] == null ? null : JSON.stringify(patch[key]);
    if (key === 'progress') {
      const n = Number(patch[key]);
      return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
    }
    return patch[key] == null ? null : String(patch[key]);
  });
  if (patch.status && JOB_STATUSES.includes(patch.status)) {
    if (terminal.has(patch.status)) {
      sets.push('finished_at=?');
      values.push(now());
    }
  }
  sets.push('updated_at=?');
  values.push(now());
  sql.prepare(`UPDATE creator_jobs SET ${sets.join(', ')} WHERE id=?`).run(...values, id);
  return jobView(getJobRow(sql, id));
}

export function listJobs(sql, { projectId = null, limit = CREATOR_LIMITS.jobHistoryLimit } = {}) {
  const max = Math.max(1, Math.min(100, Number(limit) || CREATOR_LIMITS.jobHistoryLimit));
  const rows = projectId
    ? sql.prepare('SELECT * FROM creator_jobs WHERE project_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(projectId, max)
    : sql.prepare('SELECT * FROM creator_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(max);
  return rows.map(jobView);
}
