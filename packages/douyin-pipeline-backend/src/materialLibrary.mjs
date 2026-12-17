import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const error = (message, status, code) => Object.assign(new Error(message), { status, code });
const mediaTypes = new Map([
  ['video/mp4', 'video'], ['video/webm', 'video'], ['video/quicktime', 'video'],
  ['image/jpeg', 'image'], ['image/png', 'image'], ['image/webp', 'image'], ['image/gif', 'image'],
  ['audio/mpeg', 'audio'], ['audio/mp4', 'audio'], ['audio/wav', 'audio'], ['audio/ogg', 'audio'],
  ['application/zip', 'archive'],
]);

const legacyExtensions = new Map([
  ['mp4','video/mp4'], ['mov','video/quicktime'], ['webm','video/webm'], ['jpg','image/jpeg'], ['jpeg','image/jpeg'],
  ['png','image/png'], ['webp','image/webp'], ['gif','image/gif'], ['mp3','audio/mpeg'], ['m4a','audio/mp4'],
  ['wav','audio/wav'], ['ogg','audio/ogg'], ['zip','application/zip'],
]);
function resolvedMime(row) {
  const mime = row.mime_type?.split(';', 1)[0].trim().toLowerCase();
  if (mime && mime !== 'application/octet-stream') return mime;
  return legacyExtensions.get(row.file_name?.split('.').pop()?.toLowerCase()) || 'application/octet-stream';
}

export function isVideoMaterial(row) {
  return Boolean(row && mediaTypes.get(resolvedMime(row)) === 'video');
}

export function materialAvailable(row) {
  if (row?.status !== 'completed' || !row.file_path) return false;
  try {
    if (!statSync(row.file_path, { throwIfNoEntry: false })?.isFile()) return false;
    accessSync(row.file_path, constants.R_OK);
    return true;
  }
  catch (cause) {
    if (['EACCES','EPERM','ENOENT','ENOTDIR','ELOOP'].includes(cause.code)) return false;
    throw cause;
  }
}

// 版本同时绑定文件与授权，避免同 ID 重下载后沿用旧窗口中的确认。
// 未标注的旧下载与列表使用相同默认值。只把摘要交给浏览器。
export function materialVersion(file, annotation = file) {
  const snapshot = [
    file.download_id, file.status, file.file_path, file.sha256, file.bytes, file.updated_at,
    annotation.tags ?? '[]', annotation.rights ?? 'reference',
  ];
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export function materialPage(db, { q = '', kind = 'all', status = 'all', limit, offset }) {
  if (q.length > 500 || !['all', 'video', 'image', 'audio', 'archive', 'other'].includes(kind)
    || !['all', 'completed', 'queued', 'running', 'failed'].includes(status)) {
    throw error('素材筛选条件无效。', 400, 'invalid_material_filter');
  }
  const where = [], values = [];
  if (q.trim()) {
    where.push("instr(lower(title || ' ' || author || ' ' || coalesce(file_name,'') || ' ' || coalesce(work_id,'') || ' ' || source_url || ' ' || tags || ' ' || download_id), lower(?)) > 0");
    values.push(q.trim());
  }
  if (status !== 'all') { where.push('status = ?'); values.push(status); }
  const countWhere = [...where], countValues = [...values];
  if (kind !== 'all') { where.push('kind = ?'); values.push(kind); }
  const classification = Array.from(mediaTypes, ([mime, type]) => `WHEN '${mime}' THEN '${type}'`).join(' ');
  const suffixes = Array.from(legacyExtensions, ([ext,mime]) => `WHEN lower(d.file_name) LIKE '%.${ext}' THEN '${mime}'`).join(' ');
  const normalized = "lower(trim(substr(coalesce(d.mime_type,''), 1, instr(coalesce(d.mime_type,'') || ';',';') - 1)))";
  const effectiveMime = `CASE WHEN ${normalized} IN ('','application/octet-stream') THEN (CASE ${suffixes} END) ELSE ${normalized} END`;
  const view = `FROM (SELECT d.*, coalesce(nullif(w.caption,''),nullif(d.file_name,''),d.work_id,'抖音素材') AS title,
    coalesce(w.author_nickname,'') AS author, w.duration_seconds AS duration_seconds,
    w.play_count AS play_count, w.url AS work_url,
    coalesce(m.tags,'[]') AS tags, coalesce(m.rights,'reference') AS rights,
    CASE ${effectiveMime} ${classification} ELSE 'other' END AS kind
    FROM media_downloads d LEFT JOIN works w ON w.aweme_id=d.work_id
    LEFT JOIN creator_media m ON m.download_id=d.download_id)`;
  const filteredView = `${view} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  const total = db.prepare('SELECT count(*) AS total ' + filteredView).get(...values).total;
  const countSql = `SELECT kind, count(*) AS total ${view} ${countWhere.length ? 'WHERE ' + countWhere.join(' AND ') : ''} GROUP BY kind`;
  const counts = { all: 0, video: 0, image: 0, audio: 0, archive: 0, other: 0 };
  for (const entry of db.prepare(countSql).all(...countValues)) {
    if (Object.hasOwn(counts, entry.kind)) counts[entry.kind] = entry.total;
    counts.all += entry.total;
  }
  const items = db.prepare('SELECT download_id,work_id,source_url,channel,status,file_path,file_name,mime_type,bytes,sha256,error,created_at,updated_at,title,author,kind,duration_seconds,play_count,work_url,tags,rights ' +
    filteredView + ' ORDER BY created_at DESC,download_id DESC LIMIT ? OFFSET ?').all(...values, limit, offset);
  return { total, counts, items: items.map(row => {
    const available = materialAvailable(row);
    const { file_path, sha256, ...publicRow } = row;
    return { ...publicRow, tags: JSON.parse(row.tags), available, metadataVersion: materialVersion(row) };
  }) };
}

function parseRange(header, size) {
  if (header == null) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !(match[1] || match[2]) || size === 0) return false;
  const a = Number(match[1]), b = Number(match[2]);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return false;
  const start = match[1] ? a : Math.max(0, size - b);
  const end = match[1] && match[2] ? Math.min(b, size - 1) : size - 1;
  return start < size && start <= end ? { start, end } : false;
}

export async function serveFile(request, response, { path, mime, filename, inline = false }) {
  let fd;
  try { fd = await open(path, 'r'); }
  catch (cause) {
    if (['ENOENT', 'ENOTDIR'].includes(cause.code)) throw error('本地文件已移走或删除。', 410, 'media_missing');
    if (['EACCES', 'EPERM'].includes(cause.code)) throw error('没有读取此素材的权限。', 403, 'media_unreadable');
    throw cause;
  }
  try {
    const info = await fd.stat();
    if (!info.isFile()) throw error('素材不是可读文件。', 409, 'media_unavailable');
    const range = parseRange(request.headers.range, info.size);
    const headers = {
      'Accept-Ranges': 'bytes', 'Content-Type': mime, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
      'Content-Disposition': (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(filename).replace(/'/g, '%27'),
    };
    if (range === false) {
      response.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + info.size }); response.end(); return;
    }
    const length = range ? range.end - range.start + 1 : info.size;
    if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${info.size}`;
    response.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': String(length) });
    if (request.method === 'HEAD' || length === 0) { response.end(); return; }
    await pipeline(fd.createReadStream({ ...(range || {}), autoClose: false }), response);
  } finally { await fd.close(); }
}

export function downloadFile(row, preview) {
  if (!row) throw error('下载记录不存在。', 404, 'download_not_found');
  if (row.status !== 'completed' || !row.file_path) throw error('素材下载尚未完成。', 409, 'download_file_unavailable');
  const mime = resolvedMime(row);
  const type = mediaTypes.get(mime);
  if (preview && !['video','image','audio'].includes(type)) throw error('该文件类型仅支持下载。', 415, 'preview_unsupported');
  return { path: row.file_path, mime: type ? mime : 'application/octet-stream', filename: row.file_name || row.download_id, inline: preview };
}
