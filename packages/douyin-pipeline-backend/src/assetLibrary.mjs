// 本账号素材库：只收用户自己的成片，或用户明确标记已获授权的素材。
// 他人抖音下载（media_downloads）不是素材库条目，不能作为克隆分镜的复用画面。

const ASSET_SOURCES = Object.freeze(['own_finished', 'authorized_grant']);
const ASSET_AUTH = Object.freeze(['pending', 'authorized', 'revoked']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fail = (message, status = 400, code = 'invalid_request') => Object.assign(new Error(message), { status, code });

function string(value, name, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw fail(`${name} 需要1–${max}个字符`);
  return value.trim();
}

function fileNameFromPath(filePath) {
  if (!filePath) return null;
  const parts = String(filePath).split(/[/\\]/);
  const name = parts[parts.length - 1];
  return name || null;
}

export class AssetLibrary {
  constructor({ db }) {
    this.db = db;
  }

  create(body) {
    const title = string(body.title, 'title', 120);
    const source = this.#source(body.source);
    const authorizationStatus = body.authorizationStatus == null || body.authorizationStatus === ''
      ? 'pending'
      : this.#auth(body.authorizationStatus);
    const soyoungSlug = body.soyoungSlug ? this.#project(body.soyoungSlug) : null;
    const filePath = this.#path(body.filePath);
    if (filePath) this.#rejectDownloadPath(filePath);
    const fileName = body.fileName ? string(body.fileName, 'fileName', 200) : fileNameFromPath(filePath);
    const notes = body.notes ? string(body.notes, 'notes', 500) : null;
    const tags = body.tags == null ? [] : this.#tags(body.tags);
    return this.db.insertAsset({
      title,
      source,
      authorization_status: authorizationStatus,
      soyoung_slug: soyoungSlug,
      file_path: filePath,
      file_name: fileName,
      notes,
      tags,
    });
  }

  update(id, body) {
    const existing = this.db.getAsset(id);
    if (!existing) return null;
    const patch = {};
    if (body.title !== undefined) patch.title = string(body.title, 'title', 120);
    if (body.source !== undefined) patch.source = this.#source(body.source);
    if (body.authorizationStatus !== undefined) patch.authorization_status = this.#auth(body.authorizationStatus);
    if ('soyoungSlug' in body) patch.soyoung_slug = body.soyoungSlug == null || body.soyoungSlug === '' ? null : this.#project(body.soyoungSlug);
    if ('filePath' in body) {
      patch.file_path = this.#path(body.filePath);
      if (patch.file_path) this.#rejectDownloadPath(patch.file_path);
    }
    if ('fileName' in body) patch.file_name = body.fileName == null || body.fileName === '' ? null : string(body.fileName, 'fileName', 200);
    if ('notes' in body) patch.notes = body.notes == null || body.notes === '' ? null : string(body.notes, 'notes', 500);
    if ('tags' in body) patch.tags = this.#tags(body.tags);
    return this.db.updateAsset(id, patch);
  }

  list(filters) {
    return this.db.listAssets(filters);
  }

  get(id) {
    return this.db.getAsset(id);
  }

  remove(id) {
    return this.db.deleteAsset(id);
  }

  #source(value) {
    const text = string(value, 'source', 40);
    if (!ASSET_SOURCES.includes(text)) {
      throw fail('素材来源只接受本账号成片 own_finished 或已授权素材 authorized_grant，不能登记他人下载', 400, 'asset_source_rejected');
    }
    return text;
  }

  #auth(value) {
    const text = string(value, 'authorizationStatus', 40);
    if (!ASSET_AUTH.includes(text)) throw fail('authorizationStatus 仅支持 pending / authorized / revoked');
    return text;
  }

  #project(value) {
    const slug = string(value, 'soyoungSlug', 80);
    const item = this.db.getSoyoungItem(slug);
    if (!item || item.kind !== 'project') throw fail('只能关联已入库的医美项目', 400, 'project_not_found');
    return slug;
  }

  #path(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    const text = string(value, 'filePath', 1024);
    if (/[\0\r\n]/.test(text)) throw fail('filePath 无效');
    if (/^[a-z][a-z0-9+.-]*:/i.test(text) || text.startsWith('//')) {
      throw fail('素材库只接受本机文件路径，不接受链接', 400, 'remote_asset_rejected');
    }
    if (/douyin\.com|iesdouyin\.com|tiktok\.com/i.test(text)) {
      throw fail('不能把他人平台作品链接登记为可复用素材', 400, 'remote_asset_rejected');
    }
    return text;
  }

  #tags(value) {
    if (!Array.isArray(value) || value.length > 8) throw fail('tags 需要 0–8 个标签');
    return value.map(tag => string(tag, 'tag', 32));
  }

  #rejectDownloadPath(filePath) {
    const download = this.db.findDownloadByFilePath(filePath);
    if (download) {
      throw fail('该文件来自他人作品下载，不能收入素材库作为克隆复用素材', 409, 'download_not_reusable');
    }
  }
}

// 分镜只能引用已授权素材。下载任务 ID 不会被当成素材 ID。
export function resolveCloneAssets(db, assetIds, { explicitProjectSlug = null } = {}) {
  if (assetIds == null) return [];
  if (!Array.isArray(assetIds)) throw fail('assetIds 需要数组', 400, 'invalid_request');
  if (assetIds.length > 5) throw fail('一次分镜最多引用 5 条素材', 400, 'asset_ids_overflow');
  const rows = [];
  for (const raw of assetIds) {
    if (typeof raw !== 'string' || !UUID.test(raw)) throw fail('assetId 格式无效', 400, 'invalid_asset_id');
    const asset = db.getAsset(raw);
    if (!asset) throw fail('素材不存在，下载任务不能当作素材库条目', 404, 'asset_not_found');
    if (!ASSET_SOURCES.includes(asset.source)) throw fail('该素材来源不能用于克隆复用', 400, 'asset_source_rejected');
    if (asset.authorization_status !== 'authorized') throw fail('素材尚未标记为已授权，不能挂到分镜', 409, 'asset_not_authorized');
    if (explicitProjectSlug && asset.soyoung_slug && asset.soyoung_slug !== explicitProjectSlug) {
      throw fail('素材关联的医美项目与本次克隆项目不一致', 409, 'asset_project_mismatch');
    }
    rows.push(asset);
  }
  return rows;
}
