import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { materialAvailable } from './materialLibrary.mjs';

const CREDENTIAL_PREFIX = 'enc:v1:';
const CREDENTIAL_ALGORITHM = 'aes-256-gcm';

// 证照编号落库前加密：数据库备份、WAL 或误拷贝不会直接暴露证照明文。
// 支持启动方通过 MED_CREDENTIALS_KEY 注入 32 字节密钥；未注入时（独立运行/测试）
// 回退到数据目录下权限 0600 的本地密钥文件。
function loadCredentialKey(dataDir) {
  const injected = process.env.MED_CREDENTIALS_KEY;
  if (injected) {
    const key = Buffer.from(injected, 'base64');
    if (key.length === 32) return key;
    console.warn('[db] MED_CREDENTIALS_KEY 不是 32 字节 Base64，已回退到本地密钥文件');
  }
  const keyPath = path.join(dataDir, 'med-credentials.key');
  try {
    const existing = readFileSync(keyPath);
    if (existing.length === 32) return existing;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32);
  try {
    writeFileSync(keyPath, key, { mode: 0o600, flag: 'wx' });
    return key;
  } catch (error) {
    if (error.code === 'EEXIST') return readFileSync(keyPath);
    throw error;
  }
}

function encryptCredential(value, key) {
  const text = String(value ?? '');
  if (!text || text.startsWith(CREDENTIAL_PREFIX)) return text;
  const iv = randomBytes(12);
  const cipher = createCipheriv(CREDENTIAL_ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return CREDENTIAL_PREFIX + [iv, cipher.getAuthTag(), encrypted].map(part => part.toString('base64url')).join('.');
}

function decryptCredential(value, key) {
  const text = String(value ?? '');
  if (!text || !text.startsWith(CREDENTIAL_PREFIX)) return text;
  const [iv, tag, encrypted] = text.slice(CREDENTIAL_PREFIX.length).split('.');
  if (!iv || !tag || !encrypted) throw new Error('invalid_encrypted_credential');
  const decipher = createDecipheriv(CREDENTIAL_ALGORITHM, key, Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encrypted, 'base64url')), decipher.final()]).toString('utf8');
}

// 下载文件路径比对前先规范化：解析 ./、..、符号链接，Windows 再统一小写。
// 否则同一个文件换个写法（./、sub/..、symlink、大小写）就能绕过素材库的下载来源限制。
function canonicalFilePath(value) {
  if (!value) return null;
  let resolved;
  try {
    resolved = path.resolve(String(value));
  } catch {
    return null;
  }
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // 文件不存在时保留规范化后的绝对路径，仍能拦住 ./、.. 这类等价写法。
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Additive migrations preserve the existing database; runtime data is never part of the package.
export function openDb(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'pipeline.db'));
  const credentialKey = loadCredentialKey(dataDir);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      sec_uid TEXT PRIMARY KEY, douyin_id TEXT, nickname TEXT, avatar_url TEXT,
      follower_count INTEGER, source TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS works (
      aweme_id TEXT PRIMARY KEY, url TEXT, author_sec_uid TEXT REFERENCES accounts(sec_uid),
      author_nickname TEXT, caption TEXT, published_at TEXT, media_type TEXT, duration_seconds REAL,
      play_count INTEGER, digg_count INTEGER, comment_count INTEGER, collect_count INTEGER, share_count INTEGER,
      source TEXT NOT NULL, keyword TEXT, first_collected_at TEXT NOT NULL, last_collected_at TEXT NOT NULL,
      bitable_record_id TEXT, bitable_dirty INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS work_stats_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT, aweme_id TEXT NOT NULL REFERENCES works(aweme_id),
      captured_at TEXT NOT NULL, play_count INTEGER, digg_count INTEGER, comment_count INTEGER,
      collect_count INTEGER, share_count INTEGER);
    CREATE TABLE IF NOT EXISTS comments (
      cid TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES works(aweme_id), parent_cid TEXT,
      reply_to_name TEXT, author_sec_uid TEXT, author_nickname TEXT, author_douyin_id TEXT,
      content TEXT, likes INTEGER, published_at TEXT, first_collected_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS keywords (
      id INTEGER PRIMARY KEY AUTOINCREMENT, word TEXT NOT NULL UNIQUE, enabled INTEGER NOT NULL DEFAULT 1,
      origin TEXT NOT NULL DEFAULT 'local', bitable_record_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS collect_jobs (
      job_id TEXT PRIMARY KEY, type TEXT NOT NULL, target TEXT, status TEXT NOT NULL,
      error_code TEXT, incomplete_flags TEXT, started_at TEXT NOT NULL, finished_at TEXT,
      works_found INTEGER, works_kept INTEGER, comments_collected INTEGER, notes TEXT, bitable_record_id TEXT);
    CREATE TABLE IF NOT EXISTS work_sources (
      work_id TEXT NOT NULL REFERENCES works(aweme_id), source TEXT NOT NULL CHECK(source IN ('internal','external')),
      first_seen_at TEXT NOT NULL, PRIMARY KEY(work_id,source));
    CREATE TABLE IF NOT EXISTS work_keywords (
      work_id TEXT NOT NULL REFERENCES works(aweme_id), word TEXT NOT NULL,
      first_seen_at TEXT NOT NULL, PRIMARY KEY(work_id,word));
    CREATE TABLE IF NOT EXISTS work_collection (
      work_id TEXT PRIMARY KEY REFERENCES works(aweme_id), status TEXT NOT NULL,
      flags TEXT NOT NULL DEFAULT '[]', job_id TEXT, captured_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_items (
      job_id TEXT NOT NULL REFERENCES collect_jobs(job_id), item_key TEXT NOT NULL,
      work_id TEXT, status TEXT NOT NULL, error TEXT, flags TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL,
      PRIMARY KEY(job_id,item_key));
    CREATE TABLE IF NOT EXISTS report_snapshots (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS collection_control (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS manual_work_sync(work_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS soyoung_items (
      slug TEXT PRIMARY KEY, kind TEXT NOT NULL, category TEXT NOT NULL, name TEXT NOT NULL,
      aliases TEXT NOT NULL DEFAULT '[]', brands TEXT NOT NULL DEFAULT '[]',
      pain_points TEXT NOT NULL DEFAULT '[]', search_keywords TEXT NOT NULL DEFAULT '[]',
      source_url TEXT, summary TEXT, origin TEXT NOT NULL DEFAULT 'builtin', updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS media_downloads (
      download_id TEXT PRIMARY KEY, work_id TEXT, source_url TEXT NOT NULL, channel TEXT NOT NULL,
      status TEXT NOT NULL, file_path TEXT, file_name TEXT, mime_type TEXT, bytes INTEGER,
      sha256 TEXT, transcript TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS creator_media (
      download_id TEXT PRIMARY KEY REFERENCES media_downloads(download_id) ON DELETE CASCADE,
      tags TEXT NOT NULL, rights TEXT NOT NULL);
    -- 下载失败重试会复用 ID。授权只适用于确认过的文件，替换或重新排队时保留标签并撤回授权。
    -- 首次合成从 queued/running 到 completed 的写入不会触发该规则。
    CREATE TRIGGER IF NOT EXISTS creator_reset_replaced_media
    AFTER UPDATE OF status, file_path, sha256, bytes ON media_downloads
    WHEN OLD.status='completed' AND (
      NEW.status<>'completed' OR NEW.file_path IS NOT OLD.file_path
      OR NEW.sha256 IS NOT OLD.sha256 OR NEW.bytes IS NOT OLD.bytes)
    BEGIN
      UPDATE creator_media SET rights='reference' WHERE download_id=OLD.download_id;
    END;
    CREATE TABLE IF NOT EXISTS creator_brand (
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, profile TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS creator_projects (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, draft TEXT NOT NULL,
      output_id TEXT, output_revision INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS creator_templates (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, tags TEXT NOT NULL,
      payload TEXT NOT NULL, source TEXT NOT NULL, uses INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS creator_jobs (
      id TEXT PRIMARY KEY, project_id TEXT, kind TEXT NOT NULL, status TEXT NOT NULL,
      progress INTEGER NOT NULL DEFAULT 0, stage TEXT, error TEXT, result TEXT, payload TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_creator_jobs_project ON creator_jobs(project_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS collector_download_files (
      owner TEXT NOT NULL, job_id TEXT NOT NULL, file_index INTEGER NOT NULL,
      download_id TEXT NOT NULL UNIQUE REFERENCES media_downloads(download_id) ON DELETE CASCADE,
      PRIMARY KEY(owner,job_id,file_index));
    CREATE TABLE IF NOT EXISTS video_breakdowns (
      id TEXT PRIMARY KEY, work_id TEXT, download_id TEXT, source_url TEXT NOT NULL,
      title TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, error TEXT, report TEXT, clone TEXT);
    CREATE INDEX IF NOT EXISTS idx_video_breakdowns_date ON video_breakdowns(created_at, id);
    CREATE TABLE IF NOT EXISTS ai_blueprints (
      blueprint_id TEXT PRIMARY KEY, kind TEXT NOT NULL, work_id TEXT, soyoung_slug TEXT,
      title TEXT NOT NULL, payload TEXT NOT NULL, compliance_status TEXT NOT NULL, created_at TEXT NOT NULL,
      publication_status TEXT NOT NULL DEFAULT 'draft');
    -- 医美工坊发布门禁：只存运营人员自行填写的证照编号，不表示已经核验。
    CREATE TABLE IF NOT EXISTS med_compliance_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      institution_license TEXT NOT NULL DEFAULT '',
      physician_qualification TEXT NOT NULL DEFAULT '',
      ad_review_certificate TEXT NOT NULL DEFAULT '',
      attested_at TEXT,
      updated_at TEXT);
    CREATE TABLE IF NOT EXISTS media_assets (
      asset_id TEXT PRIMARY KEY, title TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('own_finished','authorized_grant')),
      authorization_status TEXT NOT NULL CHECK(authorization_status IN ('pending','authorized','revoked')),
      soyoung_slug TEXT, file_path TEXT, file_name TEXT, notes TEXT,
      tags TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_assets_project ON media_assets(soyoung_slug, created_at);
    CREATE INDEX IF NOT EXISTS idx_assets_auth ON media_assets(authorization_status, created_at);
    CREATE TABLE IF NOT EXISTS explore_search_history (
      query TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'videos',
      search_count INTEGER NOT NULL DEFAULT 1,
      last_result_count INTEGER,
      first_searched_at TEXT NOT NULL,
      last_searched_at TEXT NOT NULL,
      PRIMARY KEY (query, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_works_author ON works(author_sec_uid);
    CREATE INDEX IF NOT EXISTS idx_works_dirty ON works(bitable_dirty);
    CREATE INDEX IF NOT EXISTS idx_comments_work ON comments(work_id,parent_cid);
    CREATE INDEX IF NOT EXISTS idx_stats_aweme ON work_stats_history(aweme_id,captured_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_time ON collect_jobs(started_at);
    CREATE INDEX IF NOT EXISTS idx_soyoung_cat ON soyoung_items(category,kind);
    CREATE INDEX IF NOT EXISTS idx_downloads_work ON media_downloads(work_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_blueprints_kind ON ai_blueprints(kind,created_at);
    CREATE INDEX IF NOT EXISTS idx_explore_search_recent ON explore_search_history(last_searched_at DESC);
  `);
  function column(table, name, definition) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
  column('creator_projects', 'output_job_id', 'TEXT');
  column('video_breakdowns', 'frame_count', 'INTEGER');
  column('video_breakdowns', 'use_vision', 'INTEGER NOT NULL DEFAULT 0');
  column('works', 'cover_url', 'TEXT');
  column('works', 'play_url', 'TEXT');
  column('works', 'music_title', 'TEXT');
  column('works', 'topics', 'TEXT');
  column('collect_jobs', 'params', 'TEXT');
  column('collect_jobs', 'checkpoint', 'TEXT');
  column('collect_jobs', 'retry_of', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_job_retry ON collect_jobs(retry_of) WHERE retry_of IS NOT NULL');
  column('comments', 'platform_cid', 'TEXT');
  column('comments', 'last_collected_at', 'TEXT');
  column('comments', 'reply_to_comment_id', 'TEXT');
  column('comments', 'root_comment_id', 'TEXT');
  column('keywords', 'archived', 'INTEGER NOT NULL DEFAULT 0');
  column('ai_blueprints', 'publication_status', "TEXT NOT NULL DEFAULT 'draft'");
  // 证照“已确认真实有效”的留痕时间；旧数据库补列后为 NULL，需要运营人员重新确认。
  column('med_compliance_profile', 'attested_at', 'TEXT');
  // Only surviving legacy provenance can be migrated; lost keyword history is not invented.
  db.exec(`INSERT OR IGNORE INTO work_sources SELECT aweme_id,source,first_collected_at FROM works WHERE source IN ('internal','external');
    INSERT OR IGNORE INTO work_keywords SELECT aweme_id,keyword,first_collected_at FROM works WHERE keyword IS NOT NULL AND keyword<>'';
    UPDATE comments SET platform_cid=cid WHERE platform_cid IS NULL AND cid NOT LIKE 'local:%';
    UPDATE comments SET last_collected_at=first_collected_at WHERE last_collected_at IS NULL;
    UPDATE comments SET root_comment_id=parent_cid WHERE root_comment_id IS NULL AND parent_cid IS NOT NULL;`);

  // 旧版本把证照编号明文写进 SQLite；首次打开时原地加密，保持接口返回值不变。
  const legacyCredentials = db.prepare('SELECT institution_license, physician_qualification, ad_review_certificate, updated_at FROM med_compliance_profile WHERE id=1').get();
  if (legacyCredentials) {
    const fields = ['institution_license', 'physician_qualification', 'ad_review_certificate'];
    if (fields.some(field => legacyCredentials[field] && !String(legacyCredentials[field]).startsWith(CREDENTIAL_PREFIX))) {
      db.prepare(`UPDATE med_compliance_profile SET institution_license=?, physician_qualification=?, ad_review_certificate=?, updated_at=? WHERE id=1`)
        .run(
          encryptCredential(legacyCredentials.institution_license, credentialKey),
          encryptCredential(legacyCredentials.physician_qualification, credentialKey),
          encryptCredential(legacyCredentials.ad_review_certificate, credentialKey),
          legacyCredentials.updated_at ?? new Date().toISOString(),
        );
    }
  }

  const now = () => new Date().toISOString();
  const flags = value => Array.isArray(value) ? [...new Set(value.map(String))].sort() : String(value || '').split(',').filter(Boolean);
  const parse = (text, fallback) => { if (text == null) return fallback; try { return JSON.parse(text); } catch { return fallback; } };
  function decorateAsset(row) {
    if (!row) return null;
    return { ...row, tags: parse(row.tags, []) };
  }
  let depth = 0;
  const transaction = fn => {
    const savepoint = `nested_${depth++}`;
    db.exec(depth === 1 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    try {
      const result = fn();
      db.exec(depth === 1 ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      db.exec(depth === 1 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    } finally { depth--; }
  };
  function catalogFilter({ kind, category, q }) {
    const sql = [], values = [];
    if (kind && kind !== 'all') { sql.push('kind=?'); values.push(kind); }
    if (category && category !== 'all') { sql.push('category=?'); values.push(category); }
    if (q) {
      const like = `%${q}%`;
      sql.push('(name LIKE ? OR aliases LIKE ? OR brands LIKE ? OR pain_points LIKE ? OR search_keywords LIKE ? OR summary LIKE ?)');
      values.push(like, like, like, like, like, like);
    }
    const clause = sql.length ? `WHERE ${sql.join(' AND ')}` : '';
    return { clause, values };
  }
  function decorate(row) {
    if (!row) return null;
    return { ...row,
      sources: db.prepare('SELECT source FROM work_sources WHERE work_id=? ORDER BY source').all(row.aweme_id).map(r => r.source),
      keywords: db.prepare('SELECT word FROM work_keywords WHERE work_id=? ORDER BY word').all(row.aweme_id).map(r => r.word),
      incomplete_flags: parse(row.incomplete_flags, ['legacy_coverage_unknown']),
      topics_list: parse(row.topics, []),
    };
  }
  // 作品行附上「是否已归入素材库」：一次批量查询取每个作品的最新下载记录，避免逐行 stat。
  function attachDownloads(rows) {
    const ids = rows.map(row => row?.aweme_id).filter(Boolean);
    if (!ids.length) return rows;
    const byWork = new Map();
    const availability = new Map();
    // SQLite 的绑定变量数有上限，作品列表可能一次传很多 ID，分批查询避免超限。
    for (let start = 0; start < ids.length; start += 400) {
      const chunk = ids.slice(start, start + 400);
      const placeholders = chunk.map(() => '?').join(',');
      const latest = db.prepare(`SELECT work_id, download_id, status, file_path, file_name, error, created_at FROM media_downloads WHERE work_id IN (${placeholders}) ORDER BY created_at DESC, rowid DESC`).all(...chunk);
      for (const row of latest) {
        if (!byWork.has(row.work_id)) byWork.set(row.work_id, row);
        // 每条下载记录只查一次本地文件：文件被删掉后作品行不能还显示「已归入素材库」。
        if (!availability.has(row.download_id)) availability.set(row.download_id, materialAvailable(row));
      }
    }
    return rows.map(row => {
      const hit = byWork.get(row?.aweme_id);
      if (!hit) return row;
      return { ...row, download: { download_id: hit.download_id, status: hit.status, file_name: hit.file_name, file_path: hit.file_path, error: hit.error, created_at: hit.created_at, available: availability.get(hit.download_id) === true } };
    });
  }
  const selection = `SELECT w.*, a.douyin_id, c.status AS collection_status, c.flags AS incomplete_flags,
    c.job_id AS collection_job_id, c.captured_at AS coverage_at FROM works w
    LEFT JOIN accounts a ON a.sec_uid=w.author_sec_uid LEFT JOIN work_collection c ON c.work_id=w.aweme_id`;
  function where(f) {
    const sql = [], values = [];
    const add = (query, ...args) => { sql.push(query); values.push(...args); };
    if (f.source && f.source !== 'all') add('EXISTS(SELECT 1 FROM work_sources s WHERE s.work_id=w.aweme_id AND s.source=?)', f.source);
    if (f.author) add('w.author_sec_uid=?', f.author);
    if (f.account) add('(w.author_sec_uid=? OR a.douyin_id=? OR a.nickname LIKE ?)', f.account, f.account, `%${f.account}%`);
    if (f.url) add('(w.url=? OR w.aweme_id=?)', f.url, f.url.match(/\/(?:video|note)\/(\d+)/)?.[1] ?? f.url);
    if (f.keyword) add('EXISTS(SELECT 1 FROM work_keywords k WHERE k.work_id=w.aweme_id AND k.word=?)', f.keyword);
    if (f.caption) add('w.caption LIKE ?', `%${f.caption}%`);
    if (f.since) add('w.first_collected_at>=?', f.since);
    if (f.until) add('w.first_collected_at<=?', f.until);
    return { sql: sql.length ? ` WHERE ${sql.join(' AND ')}` : '', values };
  }
  function accountQuery(f) {
    const scoped = Boolean(f.source && f.source !== 'all');
    const joinClause = scoped
      ? 'LEFT JOIN works w ON w.author_sec_uid=a.sec_uid AND EXISTS(SELECT 1 FROM work_sources s WHERE s.work_id=w.aweme_id AND s.source=?)'
      : 'LEFT JOIN works w ON w.author_sec_uid=a.sec_uid';
    const conditions = [], values = scoped ? [f.source] : [];
    if (scoped) {
      conditions.push('(w.aweme_id IS NOT NULL OR (a.source=? AND NOT EXISTS(SELECT 1 FROM works w2 WHERE w2.author_sec_uid=a.sec_uid)))');
      values.push(f.source);
    }
    if (f.q) {
      conditions.push('(a.sec_uid=? OR a.douyin_id=? OR a.nickname LIKE ?)');
      values.push(f.q, f.q, `%${f.q}%`);
    }
    return { sql: `FROM accounts a ${joinClause} ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''} GROUP BY a.sec_uid`, values };
  }
  function commentQuery(f) {
    const conditions=[],values=[];
    if(f.workId){conditions.push('c.work_id=?');values.push(f.workId);}
    if(f.account){conditions.push('(c.author_sec_uid=? OR c.author_douyin_id=? OR c.author_nickname LIKE ?)');values.push(f.account,f.account,`%${f.account}%`);}
    if(f.q){conditions.push('c.content LIKE ?');values.push(`%${f.q}%`);}
    if(f.level==='primary')conditions.push('c.parent_cid IS NULL');
    if(f.level==='reply')conditions.push('c.parent_cid IS NOT NULL');
    if(f.since){conditions.push('c.first_collected_at>=?');values.push(f.since);}
    if(f.until){conditions.push('c.first_collected_at<=?');values.push(f.until);}
    return {sql:`FROM comments c JOIN works w ON w.aweme_id=c.work_id LEFT JOIN work_collection wc ON wc.work_id=w.aweme_id LEFT JOIN accounts a ON a.sec_uid=w.author_sec_uid ${conditions.length?'WHERE '+conditions.join(' AND '):''}`,values};
  }
  const api = {
    db, now, transaction,
    close: () => db.close(),
    isDouyinSignedOut() { return Boolean(db.prepare("SELECT 1 FROM collection_control WHERE key='douyin_signed_out'").get()); },
    setDouyinSignedOut(value) {
      if (value) db.prepare("INSERT OR REPLACE INTO collection_control (key,value) VALUES ('douyin_signed_out','1')").run();
      else db.prepare("DELETE FROM collection_control WHERE key='douyin_signed_out'").run();
    },
    getCollectionPause() { return db.prepare("SELECT value FROM collection_control WHERE key='pause'").get()?.value ?? null; },
    retryFor(id) { return db.prepare('SELECT job_id AS jobId FROM collect_jobs WHERE retry_of=?').get(id); },
    markRetry(replacement, original) { db.prepare('UPDATE collect_jobs SET retry_of=? WHERE job_id=?').run(original, replacement); },
    setCollectionPause(reason) {
      if (reason == null) db.prepare("DELETE FROM collection_control WHERE key='pause'").run();
      else db.prepare("INSERT INTO collection_control VALUES ('pause',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(reason));
    },
    upsertAccount(author, source) {
      if (!author?.id) return;
      db.prepare(`INSERT INTO accounts VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(sec_uid) DO UPDATE SET
        douyin_id=COALESCE(excluded.douyin_id,douyin_id),nickname=COALESCE(excluded.nickname,nickname),
        avatar_url=COALESCE(excluded.avatar_url,avatar_url),follower_count=COALESCE(excluded.follower_count,follower_count),last_seen_at=excluded.last_seen_at`)
        .run(String(author.id), author.handle ?? null, author.name ?? null, author.avatar ?? null, author.followers ?? null, source, now(), now());
    },
    upsertWork(video, { source, keyword = null }) {
      const id = String(video?.videoId ?? video?.id ?? '').split(':').pop();
      if (!/^\d{5,30}$/.test(id)) throw new Error('invalid_work_id');
      if (!['internal', 'external'].includes(source)) throw new Error('invalid_source');
      return transaction(() => {
        api.upsertAccount(video.authorProfile, source);
        const s = video.stats ?? {}, time = now();
        const topicsJson = Array.isArray(video.topics) ? JSON.stringify(video.topics.map(String).filter(Boolean)) : null;
        const playUrl = video.playUrl ?? video.videoUrl ?? null;
        db.prepare(`INSERT INTO works (aweme_id,url,author_sec_uid,author_nickname,caption,published_at,media_type,duration_seconds,
          play_count,digg_count,comment_count,collect_count,share_count,source,keyword,first_collected_at,last_collected_at,
          cover_url,play_url,music_title,topics)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(aweme_id) DO UPDATE SET
          url=COALESCE(excluded.url,url), author_sec_uid=COALESCE(excluded.author_sec_uid,author_sec_uid),
          author_nickname=COALESCE(excluded.author_nickname,author_nickname),caption=COALESCE(excluded.caption,caption),
          published_at=COALESCE(excluded.published_at,published_at),media_type=COALESCE(excluded.media_type,media_type),
          duration_seconds=COALESCE(excluded.duration_seconds,duration_seconds),play_count=COALESCE(excluded.play_count,play_count),
          digg_count=COALESCE(excluded.digg_count,digg_count),comment_count=COALESCE(excluded.comment_count,comment_count),
          collect_count=COALESCE(excluded.collect_count,collect_count),share_count=COALESCE(excluded.share_count,share_count),
          source=CASE WHEN works.source='internal' OR excluded.source='internal' THEN 'internal' ELSE 'external' END,
          keyword=COALESCE(works.keyword,excluded.keyword),last_collected_at=excluded.last_collected_at,bitable_dirty=1,
          cover_url=COALESCE(excluded.cover_url,cover_url),play_url=COALESCE(excluded.play_url,play_url),
          music_title=COALESCE(excluded.music_title,music_title),topics=COALESCE(excluded.topics,topics)`)
          .run(id, video.url ?? `https://www.douyin.com/video/${id}`, video.authorProfile?.id ?? null,
            video.authorProfile?.name ?? video.author ?? null, video.title ?? null, video.publishedAt ?? null,
            video.mediaType ?? null, video.durationSeconds ?? null, s.playCount ?? null, s.diggCount ?? null,
            s.commentCount ?? null, s.collectCount ?? null, s.shareCount ?? null, source, keyword, time, time,
            video.coverUrl ?? null, playUrl, video.musicTitle ?? null, topicsJson);
        db.prepare('INSERT OR IGNORE INTO work_sources VALUES (?,?,?)').run(id, source, time);
        if (keyword) db.prepare('INSERT OR IGNORE INTO work_keywords VALUES (?,?,?)').run(id, keyword, time);
        db.prepare(`INSERT INTO work_stats_history (aweme_id,captured_at,play_count,digg_count,comment_count,collect_count,share_count)
          VALUES (?,?,?,?,?,?,?)`).run(id, time, s.playCount ?? null, s.diggCount ?? null, s.commentCount ?? null, s.collectCount ?? null, s.shareCount ?? null);
        return id;
      });
    },
    insertComment(comment, workId) {
      const platformId = comment.id ? String(comment.id) : null;
      const cid = platformId ?? 'local:' + createHash('sha256').update(JSON.stringify([
        workId, comment.parentId ?? null, comment.author?.id ?? null, comment.publishedAt ?? null, comment.text ?? '',
      ])).digest('hex');
      const prior = db.prepare('SELECT work_id FROM comments WHERE cid=?').get(cid);
      if (prior && prior.work_id !== workId) throw new Error('comment_work_conflict');
      db.prepare(`INSERT INTO comments (cid,work_id,parent_cid,reply_to_name,author_sec_uid,author_nickname,author_douyin_id,
        content,likes,published_at,first_collected_at,platform_cid,last_collected_at,reply_to_comment_id,root_comment_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(cid) DO UPDATE SET
        content=COALESCE(excluded.content,content),likes=COALESCE(excluded.likes,likes),
        parent_cid=COALESCE(excluded.parent_cid,parent_cid),reply_to_name=COALESCE(excluded.reply_to_name,reply_to_name),
        published_at=COALESCE(excluded.published_at,published_at),
        author_sec_uid=COALESCE(excluded.author_sec_uid,author_sec_uid),
        author_nickname=COALESCE(excluded.author_nickname,author_nickname),
        author_douyin_id=COALESCE(excluded.author_douyin_id,author_douyin_id),
        last_collected_at=excluded.last_collected_at,root_comment_id=COALESCE(excluded.root_comment_id,root_comment_id),
        reply_to_comment_id=COALESCE(excluded.reply_to_comment_id,reply_to_comment_id)`)
        .run(cid, workId, comment.parentId ?? null, comment.replyToName ?? null, comment.author?.id ?? null,
          comment.name ?? comment.author?.name ?? null, comment.author?.handle ?? null, comment.text ?? null,
          comment.likes ?? null, comment.publishedAt ?? null, now(), platformId, now(),
          comment.replyToCommentId ?? null, comment.rootCommentId ?? comment.parentId ?? null);
      return !prior;
    },
    setWorkCollection(id, { status, flags: issues = [], jobId = null }) {
      db.prepare(`INSERT INTO work_collection VALUES (?,?,?,?,?) ON CONFLICT(work_id) DO UPDATE SET
        status=excluded.status,flags=excluded.flags,job_id=excluded.job_id,captured_at=excluded.captured_at`)
        .run(String(id), status, JSON.stringify(flags(issues)), jobId, now());
    },
    ensureWorkCollection(id, { status, flags: issues = [], jobId = null }) {
      db.prepare('INSERT OR IGNORE INTO work_collection VALUES (?,?,?,?,?)')
        .run(String(id), status, JSON.stringify(flags(issues)), jobId, now());
    },
    insertJob(type, target, status = 'running', params = null) {
      const id = randomUUID();
      db.prepare('INSERT INTO collect_jobs(job_id,type,target,status,started_at,params) VALUES (?,?,?,?,?,?)')
        .run(id, type, target ?? null, status, now(), params == null ? null : JSON.stringify(params));
      return id;
    },
    transitionJob(id, from, status) {
      return db.prepare(`UPDATE collect_jobs SET status=?,finished_at=NULL WHERE job_id=? AND status IN (${from.map(() => '?').join(',')})`)
        .run(status, id, ...from).changes === 1;
    },
    setJobRunning(id) { return api.transitionJob(id, ['queued'], 'running'); },
    saveJobCheckpoint(id, checkpoint) {
      const result = db.prepare(`UPDATE collect_jobs SET checkpoint=?,works_found=?,works_kept=?,comments_collected=? WHERE job_id=?`)
        .run(JSON.stringify(checkpoint), checkpoint.worksFound ?? 0, checkpoint.worksKept ?? 0, checkpoint.commentsCollected ?? 0, id);
      if (result.changes !== 1) throw new Error('checkpoint_job_missing');
    },
    finishJob(id, patch) {
      db.prepare(`UPDATE collect_jobs SET status=?,error_code=?,incomplete_flags=?,finished_at=?,works_found=?,works_kept=?,comments_collected=?,notes=? WHERE job_id=?`)
        .run(patch.status, patch.errorCode ?? null, flags(patch.incompleteFlags).join(',') || null, now(),
          patch.worksFound ?? null, patch.worksKept ?? null, patch.commentsCollected ?? null, patch.notes ?? null, id);
    },
    recordJobItem(id, key, item) {
      db.prepare(`INSERT INTO job_items VALUES (?,?,?,?,?,?,?) ON CONFLICT(job_id,item_key) DO UPDATE SET
        work_id=excluded.work_id,status=excluded.status,error=excluded.error,flags=excluded.flags,updated_at=excluded.updated_at`)
        .run(id, String(key), item.workId ?? null, item.status, item.error == null ? null : String(item.error), JSON.stringify(flags(item.flags)), now());
    },
    recoverInterruptedJobs() {
      return transaction(() => {
        const items = db.prepare("SELECT job_id,status FROM collect_jobs WHERE status IN ('queued','running','pausing','terminating')").all();
        for (const { job_id: id, status: previous } of items) {
          const status = previous === 'terminating' ? 'terminated' : 'interrupted';
          db.prepare(`UPDATE collect_jobs SET status=?,error_code=?,finished_at=?,incomplete_flags=
            CASE WHEN ?='terminated' THEN COALESCE(incomplete_flags||',','')||'session_cleanup_unconfirmed' ELSE incomplete_flags END WHERE job_id=?`)
            .run(status, 'process_interrupted', status === 'terminated' ? now() : null, status, id);
          const inFlight = db.prepare(`SELECT work_id,flags FROM work_collection WHERE job_id=? AND
            (status='running' OR (?='terminated' AND status IN ('paused','blocked','interrupted')))` ).all(id, status);
          for (const work of inFlight) api.setWorkCollection(work.work_id, { status, flags: [...parse(work.flags, []), 'process_interrupted', ...(status === 'terminated' ? ['session_cleanup_unconfirmed'] : [])], jobId: id });
          db.prepare(`UPDATE job_items SET status=?,error='process_interrupted',updated_at=? WHERE job_id=? AND
            (status IN ('pending','running','queued') OR (?='terminated' AND status IN ('paused','blocked','interrupted')))` ).run(status, now(), id, status);
        }
        db.prepare(`UPDATE media_downloads SET status='failed',error='process_interrupted',updated_at=? WHERE status IN ('queued','running')`).run(now());
        db.prepare("UPDATE video_breakdowns SET status='failed',error='拆解因服务重启而中断，请重新提交。' WHERE status IN ('queued','downloading','analyzing')").run();
        return items.length;
      });
    },
    getJob(id) {
      const row = db.prepare('SELECT * FROM collect_jobs WHERE job_id=?').get(id);
      return row ? { ...row, params: parse(row.params, null), checkpoint: parse(row.checkpoint, null), items: db.prepare('SELECT * FROM job_items WHERE job_id=? ORDER BY item_key').all(id).map(r => ({ ...r, flags: parse(r.flags, []) })) } : null;
    },
    deleteJob(id) {
      return transaction(() => {
        const job = api.getJob(id);
        if (!job) throw Object.assign(new Error('任务不存在'), { code: 'job_not_found', status: 404 });
        if (!['success', 'partial', 'failed', 'terminated'].includes(job.status)) throw Object.assign(new Error('请先终止任务后再删除'), { code: 'job_not_terminal', status: 409 });
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='import_batches'").get()) {
          for (const batch of db.prepare('SELECT id,payload FROM import_batches WHERE job_id=?').all(id)) {
            const payload = { ...JSON.parse(batch.payload), status: 'committed', jobDeleted: true, deletedJobId: id };
            delete payload.jobId; delete payload.jobStatus;
            db.prepare('UPDATE import_batches SET job_id=NULL,payload=? WHERE id=?').run(JSON.stringify(payload), batch.id);
          }
        }
        db.prepare('UPDATE work_collection SET job_id=NULL WHERE job_id=?').run(id);
        db.prepare('DELETE FROM job_items WHERE job_id=?').run(id);
        db.prepare('DELETE FROM collect_jobs WHERE job_id=?').run(id);
        return { deleted: true, jobId: id };
      });
    },
    listJobs(limit = 50) { return db.prepare('SELECT * FROM collect_jobs ORDER BY started_at DESC,job_id LIMIT ?').all(limit); },
    getWork(id) { return attachDownloads([decorate(db.prepare(selection + ' WHERE w.aweme_id=?').get(String(id)))])[0]; },
    latestDownloadByWork(workId) {
      if (!workId) return null;
      return db.prepare('SELECT download_id,work_id,status,file_path,file_name,mime_type,bytes,error,created_at,updated_at FROM media_downloads WHERE work_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(String(workId)) || null;
    },
    listWorks(f = {}) {
      const q = where(f);
      const orderBy = {
        id: 'w.aweme_id',
        digg_desc: 'COALESCE(w.digg_count, -1) DESC, w.aweme_id',
        engagement_desc: '(COALESCE(w.digg_count, 0) + COALESCE(w.comment_count, 0) * 2 + COALESCE(w.collect_count, 0) * 2 + COALESCE(w.share_count, 0) * 3) DESC, w.aweme_id',
        published_desc: "COALESCE(w.published_at, '') DESC, w.aweme_id",
      }[f.sort || 'id'] ?? 'w.aweme_id';
      return attachDownloads(db.prepare(selection + q.sql + ` ORDER BY ${orderBy} LIMIT ? OFFSET ?`).all(...q.values, f.limit ?? 500, f.offset ?? 0).map(decorate));
    },
    countWorks(f = {}) { const q = where(f); return db.prepare('SELECT count(*) AS n FROM works w LEFT JOIN accounts a ON a.sec_uid=w.author_sec_uid' + q.sql).get(...q.values).n; },
    listComments(id) { return db.prepare('SELECT * FROM comments WHERE work_id=? ORDER BY first_collected_at,cid').all(String(id)); },
    knownCommentIds(id) { return new Set(db.prepare('SELECT cid FROM comments WHERE work_id=?').all(String(id)).map(r => r.cid)); },
    listAccounts(f={}) {
      const q=accountQuery(f);
      return db.prepare(`SELECT a.*,count(w.aweme_id) AS works_count,sum(w.digg_count) AS digg_count,sum(w.comment_count) AS comment_count,sum(w.share_count) AS share_count,
        count(w.digg_count) AS known_digg_count,count(w.comment_count) AS known_comment_count,count(w.share_count) AS known_share_count,
        COALESCE(max(w.last_collected_at), a.last_seen_at) AS last_collected_at ${q.sql} ORDER BY a.sec_uid LIMIT ? OFFSET ?`).all(...q.values,f.limit??30,f.offset??0);
    },
    countAccounts(f={}) { const q=accountQuery(f);return db.prepare(`SELECT count(*) AS n FROM (SELECT a.sec_uid ${q.sql})`).get(...q.values).n; },
    queryComments(f={}) {
      const q=commentQuery(f);
      return db.prepare(`SELECT c.*,w.caption AS work_caption,w.url AS work_url,w.author_nickname AS work_author_nickname,wc.status AS collection_status,wc.flags AS incomplete_flags,w.published_at AS work_published_at,w.media_type AS work_media_type,w.digg_count AS work_digg_count,w.comment_count AS work_comment_count,w.collect_count AS work_collect_count,w.share_count AS work_share_count,w.play_count AS work_play_count,w.source AS work_source,a.douyin_id AS work_douyin_id ${q.sql} ORDER BY c.first_collected_at,c.cid LIMIT ? OFFSET ?`).all(...q.values,f.limit??30,f.offset??0).map(r=>({...r,incomplete_flags:parse(r.incomplete_flags,['legacy_coverage_unknown'])}));
    },
    countComments(f={}) {const q=commentQuery(f);return db.prepare(`SELECT count(*) AS n ${q.sql}`).get(...q.values).n;},
    insertKeyword(word, { enabled = 1, origin = 'local', bitableRecordId = null } = {}) {
      db.prepare(`INSERT INTO keywords(word,enabled,origin,bitable_record_id,created_at,updated_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(word) DO UPDATE SET enabled=excluded.enabled,origin=excluded.origin,archived=0,
        bitable_record_id=COALESCE(excluded.bitable_record_id,bitable_record_id),updated_at=excluded.updated_at`)
        .run(word, Number(Boolean(enabled)), origin, bitableRecordId, now(), now());
    },
    updateKeyword(id, changes) {
      const row = db.prepare('SELECT * FROM keywords WHERE id=? AND archived=0').get(id);
      if (!row) return false;
      db.prepare('UPDATE keywords SET word=?,enabled=?,updated_at=? WHERE id=?')
        .run(changes.word ?? row.word, changes.enabled === undefined ? row.enabled : Number(changes.enabled), now(), id);
      return true;
    },
    archiveKeyword(id) { return db.prepare('UPDATE keywords SET archived=1,enabled=0,updated_at=? WHERE id=? AND archived=0').run(now(), id).changes > 0; },
    // API 输出层归一化：enabled 以布尔返回（存储仍为 SQLite 0/1）
    listKeywords() { return db.prepare('SELECT * FROM keywords WHERE archived=0 ORDER BY id').all().map((row) => ({ ...row, enabled: Boolean(row.enabled) })); },
    listEnabledKeywords() { return db.prepare('SELECT * FROM keywords WHERE enabled=1 AND archived=0 ORDER BY id').all(); },
    /**
     * 删除单条本地评论记录（不碰抖音平台上的评论）
     * ⚠️ 只删本地：作品详情页仍会显示该评论，下次采集会**重新采回来**
     *   → 想要「平台上也不见」，要用抖音侧删除（collector deleteComment）。
     * @returns {{deleted:boolean, cid?:string, work_id?:string, reason?:string}}
     */
    deleteComment(cid) {
      const id = String(cid || '');
      if (!id) return { deleted: false, reason: '评论标识无效' };
      const row = db.prepare('SELECT cid,work_id,author_nickname,content FROM comments WHERE cid=?').get(id);
      if (!row) return { deleted: false, reason: '本地没有这条评论' };
      // 子回复（parent_cid 指向它）要一并清掉，否则树结构会出现断链的孤儿
      const kids = db.prepare('SELECT cid FROM comments WHERE parent_cid=? OR root_comment_id=?').all(id, id);
      db.prepare('DELETE FROM comments WHERE parent_cid=? OR root_comment_id=? OR cid=?').run(id, id, id);
      return { deleted: true, cid: id, work_id: row.work_id, author_nickname: row.author_nickname, content: row.content, children_removed: kids.length };
    },
    /** 按作品删除全部本地评论 */
    deleteCommentsByWork(workId) {
      const id = String(workId || '');
      if (!id) return { deleted: 0, reason: '作品标识无效' };
      const info = db.prepare('DELETE FROM comments WHERE work_id=?').run(id);
      return { deleted: info.changes, work_id: id };
    },
    deleteWork(id) {
      // 手动删除作品：级联清理其全部从属记录；job_items 保留 work_id 作任务历史留痕。
      return transaction(() => {
        const row = db.prepare('SELECT aweme_id,caption FROM works WHERE aweme_id=?').get(id);
        if (!row) return { deleted: false };
        db.prepare('DELETE FROM comments WHERE work_id=?').run(id);
        db.prepare('DELETE FROM work_stats_history WHERE aweme_id=?').run(id);
        db.prepare('DELETE FROM work_sources WHERE work_id=?').run(id);
        db.prepare('DELETE FROM work_keywords WHERE work_id=?').run(id);
        db.prepare('DELETE FROM work_collection WHERE work_id=?').run(id);
        db.prepare('DELETE FROM manual_work_sync WHERE work_id=?').run(id);
        db.prepare('DELETE FROM works WHERE aweme_id=?').run(id);
        return { deleted: true, aweme_id: row.aweme_id, caption: row.caption };
      });
    },
    dirtyWorks(limit) { return db.prepare(selection + ' WHERE w.bitable_dirty=1 AND NOT EXISTS(SELECT 1 FROM manual_work_sync m WHERE m.work_id=w.aweme_id) ORDER BY w.aweme_id LIMIT ?').all(limit).map(decorate); },
    markWorkSynced(id, recordId) { db.prepare('UPDATE works SET bitable_record_id=?,bitable_dirty=0 WHERE aweme_id=?').run(recordId, id); },
    setJobBitable(id, recordId) { db.prepare('UPDATE collect_jobs SET bitable_record_id=? WHERE job_id=?').run(recordId, id); },
    setKeywordBitable(id, recordId) { db.prepare('UPDATE keywords SET bitable_record_id=? WHERE id=?').run(recordId, id); },
    upsertSoyoungItem(item) {
      const time = now();
      const jsonArr = v => JSON.stringify(Array.isArray(v) ? v.map(String).filter(Boolean) : []);
      db.prepare(`INSERT INTO soyoung_items (slug,kind,category,name,aliases,brands,pain_points,search_keywords,source_url,summary,origin,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(slug) DO UPDATE SET
        kind=excluded.kind, category=excluded.category, name=excluded.name,
        aliases=excluded.aliases, brands=excluded.brands, pain_points=excluded.pain_points,
        search_keywords=excluded.search_keywords, source_url=COALESCE(excluded.source_url,source_url),
        summary=COALESCE(excluded.summary,summary), origin=excluded.origin, updated_at=excluded.updated_at`)
        .run(String(item.slug), String(item.kind || 'project'), String(item.category || '光电抗衰'), String(item.name),
          jsonArr(item.aliases), jsonArr(item.brands), jsonArr(item.pain_points), jsonArr(item.search_keywords),
          item.source_url ?? null, item.summary ?? null, String(item.origin || 'builtin'), time);
      return api.getSoyoungItem(item.slug);
    },
    getSoyoungItem(slug) {
      const row = db.prepare('SELECT * FROM soyoung_items WHERE slug=?').get(String(slug));
      return row ? {
        ...row,
        aliases: parse(row.aliases, []),
        brands: parse(row.brands, []),
        pain_points: parse(row.pain_points, []),
        search_keywords: parse(row.search_keywords, []),
      } : null;
    },
    countSoyoungItems(filters = {}) {
      const { clause, values } = catalogFilter(filters);
      return db.prepare(`SELECT COUNT(*) AS total FROM soyoung_items ${clause}`).get(...values).total;
    },
    listSoyoungItems({ limit = 100, offset = 0, ...filters } = {}) {
      const { clause, values } = catalogFilter(filters);
      return db.prepare(`SELECT * FROM soyoung_items ${clause} ORDER BY CASE origin WHEN 'soyoung_web' THEN 0 WHEN 'custom' THEN 1 ELSE 2 END, category, name, slug LIMIT ? OFFSET ?`)
        .all(...values, limit, offset).map(row => ({
          ...row,
          aliases: parse(row.aliases, []),
          brands: parse(row.brands, []),
          pain_points: parse(row.pain_points, []),
          search_keywords: parse(row.search_keywords, []),
        }));
    },
    insertDownload(row) {
      const id = row.download_id || randomUUID();
      const time = now();
      db.prepare(`INSERT INTO media_downloads (download_id,work_id,source_url,channel,status,file_path,file_name,mime_type,bytes,sha256,transcript,error,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, row.work_id ?? null, row.source_url, row.channel || 'auto', row.status || 'queued',
          row.file_path ?? null, row.file_name ?? null, row.mime_type ?? null, row.bytes ?? null,
          row.sha256 ?? null, row.transcript ?? null, row.error ?? null, time, time);
      return api.getDownload(id);
    },
    updateDownload(id, patch) {
      const existing = api.getDownload(id);
      if (!existing) return null;
      const merged = { ...existing, ...patch, updated_at: now() };
      db.prepare(`UPDATE media_downloads SET work_id=?,source_url=?,channel=?,status=?,file_path=?,file_name=?,mime_type=?,bytes=?,sha256=?,transcript=?,error=?,updated_at=? WHERE download_id=?`)
        .run(merged.work_id ?? null, merged.source_url, merged.channel, merged.status, merged.file_path ?? null,
          merged.file_name ?? null, merged.mime_type ?? null, merged.bytes ?? null, merged.sha256 ?? null,
          merged.transcript ?? null, merged.error ?? null, merged.updated_at, id);
      return api.getDownload(id);
    },
    getDownload(id) { return db.prepare('SELECT * FROM media_downloads WHERE download_id=?').get(String(id)) ?? null; },
    collectorDownloadFiles(owner, jobId) {
      return db.prepare(`SELECT f.file_index,d.* FROM collector_download_files f JOIN media_downloads d USING(download_id)
        WHERE f.owner=? AND f.job_id=? ORDER BY f.file_index`).all(owner, jobId);
    },
    linkCollectorDownload(owner, jobId, index, downloadId) {
      db.prepare('INSERT INTO collector_download_files(owner,job_id,file_index,download_id) VALUES (?,?,?,?)')
        .run(owner, jobId, index, downloadId);
    },
    listDownloads({ workId, limit = 50 } = {}) {
      if (workId) return db.prepare('SELECT * FROM media_downloads WHERE work_id=? ORDER BY created_at DESC LIMIT ?').all(String(workId), limit);
      return db.prepare('SELECT * FROM media_downloads ORDER BY created_at DESC LIMIT ?').all(limit);
    },
    deleteDownloadRow(id) {
      const existing = api.getDownload(id);
      if (!existing) return { deleted: false };
      db.prepare('DELETE FROM media_downloads WHERE download_id=?').run(String(id));
      return { deleted: true, row: existing };
    },
    insertBlueprint(row) {
      const id = row.blueprint_id || randomUUID();
      const time = now();
      // 新蓝图一律以草稿入库。可发布状态只能由证照门禁通过后的导出动作写入。
      db.prepare(`INSERT INTO ai_blueprints (blueprint_id,kind,work_id,soyoung_slug,title,payload,compliance_status,created_at,publication_status)
        VALUES (?,?,?,?,?,?,?,?,'draft')`)
        .run(id, String(row.kind), row.work_id ?? null, row.soyoung_slug ?? null, String(row.title),
          typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload ?? {}),
          String(row.compliance_status || 'clean'), time);
      return api.getBlueprint(id);
    },
    getBlueprint(id) {
      const row = db.prepare('SELECT * FROM ai_blueprints WHERE blueprint_id=?').get(String(id));
      return row ? { ...row, payload: parse(row.payload, {}) } : null;
    },
    countBlueprints({ kind, workId } = {}) {
      const sql = [], values = [];
      if (kind && kind !== 'all') { sql.push('kind=?'); values.push(kind); }
      if (workId) { sql.push('work_id=?'); values.push(String(workId)); }
      const clause = sql.length ? `WHERE ${sql.join(' AND ')}` : '';
      return db.prepare(`SELECT COUNT(*) AS total FROM ai_blueprints ${clause}`).get(...values).total;
    },
    listBlueprints({ kind, workId, limit = 50, offset = 0 } = {}) {
      const sql = [], values = [];
      if (kind && kind !== 'all') { sql.push('kind=?'); values.push(kind); }
      if (workId) { sql.push('work_id=?'); values.push(String(workId)); }
      const clause = sql.length ? `WHERE ${sql.join(' AND ')}` : '';
      return db.prepare(`SELECT * FROM ai_blueprints ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...values, limit, offset)
        .map(row => ({ ...row, payload: parse(row.payload, {}) }));
    },
    deleteBlueprint(id) {
      const info = db.prepare('DELETE FROM ai_blueprints WHERE blueprint_id=?').run(String(id));
      return { deleted: info.changes > 0, blueprint_id: String(id) };
    },
    setBlueprintPublication(id, status) {
      if (status !== 'draft' && status !== 'publish_ready') throw new Error('invalid_publication_status');
      const info = db.prepare('UPDATE ai_blueprints SET publication_status=? WHERE blueprint_id=?').run(status, String(id));
      return info.changes ? api.getBlueprint(id) : null;
    },
    demotePublishReadyBlueprints() {
      return db.prepare("UPDATE ai_blueprints SET publication_status='draft' WHERE publication_status='publish_ready'").run().changes;
    },
    getMedCredentials() {
      const row = db.prepare('SELECT institution_license, physician_qualification, ad_review_certificate, attested_at, updated_at FROM med_compliance_profile WHERE id=1').get();
      const decrypt = (value) => {
        try {
          return decryptCredential(value, credentialKey);
        } catch {
          console.warn('[db] 证照字段解密失败，请重新填写证照信息');
          return '';
        }
      };
      return {
        institutionLicense: decrypt(row?.institution_license),
        physicianQualification: decrypt(row?.physician_qualification),
        adReviewCertificate: decrypt(row?.ad_review_certificate),
        attestedAt: row?.attested_at ?? null,
        updatedAt: row?.updated_at ?? null,
      };
    },
    saveMedCredentials({ institutionLicense, physicianQualification, adReviewCertificate, attestedAt }) {
      const time = now();
      db.prepare(`INSERT INTO med_compliance_profile (id, institution_license, physician_qualification, ad_review_certificate, attested_at, updated_at)
        VALUES (1,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          institution_license=excluded.institution_license,
          physician_qualification=excluded.physician_qualification,
          ad_review_certificate=excluded.ad_review_certificate,
          attested_at=excluded.attested_at,
          updated_at=excluded.updated_at`)
        .run(
          encryptCredential(institutionLicense, credentialKey),
          encryptCredential(physicianQualification, credentialKey),
          encryptCredential(adReviewCertificate, credentialKey),
          attestedAt ?? null,
          time,
        );
      return api.getMedCredentials();
    },
    findDownloadByFilePath(filePath) {
      if (!filePath) return null;
      const exact = db.prepare('SELECT download_id, file_path, work_id FROM media_downloads WHERE file_path=? LIMIT 1').get(String(filePath));
      if (exact) return exact ?? null;
      const target = canonicalFilePath(filePath);
      if (!target) return null;
      const rows = db.prepare('SELECT download_id, file_path, work_id FROM media_downloads WHERE file_path IS NOT NULL').all();
      return rows.find(row => canonicalFilePath(row.file_path) === target) ?? null;
    },
    insertAsset(row) {
      const id = row.asset_id || randomUUID();
      const time = now();
      db.prepare(`INSERT INTO media_assets (asset_id,title,source,authorization_status,soyoung_slug,file_path,file_name,notes,tags,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, String(row.title), String(row.source), String(row.authorization_status), row.soyoung_slug ?? null,
          row.file_path ?? null, row.file_name ?? null, row.notes ?? null,
          JSON.stringify(Array.isArray(row.tags) ? row.tags : []), time, time);
      return api.getAsset(id);
    },
    updateAsset(id, patch) {
      const existing = api.getAsset(id);
      if (!existing) return null;
      const merged = {
        title: patch.title ?? existing.title,
        source: patch.source ?? existing.source,
        authorization_status: patch.authorization_status ?? existing.authorization_status,
        soyoung_slug: Object.hasOwn(patch, 'soyoung_slug') ? patch.soyoung_slug : existing.soyoung_slug,
        file_path: Object.hasOwn(patch, 'file_path') ? patch.file_path : existing.file_path,
        file_name: Object.hasOwn(patch, 'file_name') ? patch.file_name : existing.file_name,
        notes: Object.hasOwn(patch, 'notes') ? patch.notes : existing.notes,
        tags: Object.hasOwn(patch, 'tags') ? patch.tags : existing.tags,
      };
      db.prepare(`UPDATE media_assets SET title=?,source=?,authorization_status=?,soyoung_slug=?,file_path=?,file_name=?,notes=?,tags=?,updated_at=? WHERE asset_id=?`)
        .run(merged.title, merged.source, merged.authorization_status, merged.soyoung_slug ?? null,
          merged.file_path ?? null, merged.file_name ?? null, merged.notes ?? null,
          JSON.stringify(Array.isArray(merged.tags) ? merged.tags : []), now(), String(id));
      return api.getAsset(id);
    },
    getAsset(id) {
      return decorateAsset(db.prepare('SELECT * FROM media_assets WHERE asset_id=?').get(String(id)));
    },
    listAssets({ soyoungSlug, authorizationStatus, source, limit = 50 } = {}) {
      const sql = [], values = [];
      if (soyoungSlug) { sql.push('soyoung_slug=?'); values.push(String(soyoungSlug)); }
      if (authorizationStatus) { sql.push('authorization_status=?'); values.push(String(authorizationStatus)); }
      if (source) { sql.push('source=?'); values.push(String(source)); }
      const clause = sql.length ? `WHERE ${sql.join(' AND ')}` : '';
      return db.prepare(`SELECT * FROM media_assets ${clause} ORDER BY created_at DESC, asset_id LIMIT ?`)
        .all(...values, limit).map(decorateAsset);
    },
    deleteAsset(id) {
      const existing = api.getAsset(id);
      if (!existing) return { deleted: false, asset_id: String(id) };
      db.prepare('DELETE FROM media_assets WHERE asset_id=?').run(String(id));
      return { deleted: true, asset_id: String(id) };
    },
    recordExploreSearch(query, { kind = 'videos', resultCount = null } = {}) {
      const cleaned = String(query ?? '').trim();
      if (!cleaned || cleaned.length > 100 || /[\u0000-\u001f]/u.test(cleaned)) return null;
      if (/^https?:\/\//i.test(cleaned) || /douyin\.com\//i.test(cleaned) || /^\d{15,30}$/u.test(cleaned)) return null;
      const safeKind = kind === 'users' ? 'users' : 'videos';
      const count = Number.isInteger(resultCount) && resultCount >= 0 ? resultCount : null;
      const time = now();
      db.prepare(`INSERT INTO explore_search_history (query,kind,search_count,last_result_count,first_searched_at,last_searched_at)
        VALUES (?,?,1,?,?,?)
        ON CONFLICT(query,kind) DO UPDATE SET
          search_count = explore_search_history.search_count + 1,
          last_result_count = COALESCE(excluded.last_result_count, explore_search_history.last_result_count),
          last_searched_at = excluded.last_searched_at`)
        .run(cleaned, safeKind, count, time, time);
      return db.prepare('SELECT * FROM explore_search_history WHERE query=? AND kind=?').get(cleaned, safeKind);
    },
    listExploreSearchHistory(limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return db.prepare('SELECT * FROM explore_search_history ORDER BY last_searched_at DESC, search_count DESC LIMIT ?').all(safeLimit);
    },
    listWorkKeywordStats(limit = 100) {
      const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
      return db.prepare(`SELECT wk.word, COUNT(*) AS matched_works, MAX(w.digg_count) AS top_digg, MAX(wk.first_seen_at) AS last_seen_at
        FROM work_keywords wk JOIN works w ON w.aweme_id = wk.work_id
        GROUP BY wk.word ORDER BY matched_works DESC, COALESCE(top_digg, 0) DESC LIMIT ?`).all(safeLimit);
    },
  };
  api.prepare = (...args) => db.prepare(...args);
  return api;
}
