import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { materialAvailable } from './materialLibrary.mjs';
import { buildStoryboard } from './creatorStoryboard.mjs';
import { generateStudioCopy } from './studioLlm.mjs';
import {
  CREATOR_LIMITS, SUBTITLE_STYLES, DEFAULT_SUBTITLE_STYLE, DEFAULT_BGM_VOLUME,
  BRAND_STYLES, DEFAULT_BRAND_STYLE, SOURCE_KINDS,
} from './creatorContract.mjs';
import { createJob, updateJob, getJob, getJobRow, listJobs, jobView } from './creatorJobs.mjs';
import { createZip, readZip } from './creatorArchive.mjs';
import { buildAss, subtitleFileName } from './creatorSubtitles.mjs';

const problem = (message, status = 400, code = 'invalid_creator_request') => Object.assign(new Error(message), { status, code });
const stale = () => problem('内容已在其他窗口更新。请保留你的修改，刷新后再合并。', 409, 'revision_conflict');
const ACTIVE_JOB = ['queued', 'running'];
const MEDIA_EXTENSION = /\.(jpe?g|png|mp4|mp3)$/i;

function fields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !names.includes(key))) {
    throw problem('请检查工作台提交的字段。');
  }
}

function text(value, field, max, required = true) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || (required && !value.trim()) || value.trim().length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw problem(`${field}需要 ${required ? 1 : 0} 至 ${max} 个字符。`);
  }
  return value.trim();
}

function terms(list = []) {
  if (!Array.isArray(list) || list.length > 12) throw problem('关键词、禁用词各最多 12 个。');
  return [...new Set(list.map(word => text(word, '词条', 30)))];
}

function tags(list = []) {
  if (!Array.isArray(list) || list.length > CREATOR_LIMITS.maxTemplateTags) {
    throw problem(`最多添加 ${CREATOR_LIMITS.maxTemplateTags} 个标签。`);
  }
  const values = list.map(tag => text(tag, '标签', CREATOR_LIMITS.maxTemplateTagLength));
  return [...new Set(values)];
}

function uuid(id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw problem('记录 ID 格式无效。');
  return id;
}

function sourceOf(source) {
  fields(source, ['kind', 'label', 'workId', 'rank', 'index', 'capturedAt']);
  if (!SOURCE_KINDS.includes(source.kind)) throw problem('选题来源无效。');
  const value = { kind: source.kind, label: text(source.label, '来源名称', 160) };
  if (source.kind === 'work' || source.workId != null) {
    if (typeof source.workId !== 'string' || !/^\d{5,30}$/.test(source.workId)) throw problem('作品 ID 无效。');
    value.workId = source.workId;
  }
  for (const key of ['rank', 'index']) {
    if (source[key] == null) continue;
    if (!Number.isFinite(source[key]) || source[key] < 0) throw problem('热点指标无效。');
    value[key] = source[key];
  }
  if (source.capturedAt != null) {
    const date = Date.parse(text(source.capturedAt, '记录时间', 40));
    if (!Number.isFinite(date)) throw problem('记录时间无效。');
    value.capturedAt = new Date(date).toISOString();
  }
  return value;
}

function alternatesOf(list, index) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > CREATOR_LIMITS.maxAlternates) {
    throw problem(`第 ${index + 1} 镜最多保存 ${CREATOR_LIMITS.maxAlternates} 个对比版本。`);
  }
  return list.map(alt => {
    fields(alt, ['label', 'copy', 'visual', 'materialId']);
    return {
      label: text(alt.label, `第 ${index + 1} 镜对比版本标签`, CREATOR_LIMITS.maxAlternateLabel),
      copy: text(alt.copy, `第 ${index + 1} 镜对比版本文案`, CREATOR_LIMITS.maxCopyLength),
      visual: text(alt.visual, `第 ${index + 1} 镜对比版本画面说明`, CREATOR_LIMITS.maxVisualLength),
      materialId: alt.materialId == null ? null : uuid(alt.materialId),
    };
  });
}

function editedShots(shots) {
  if (!Array.isArray(shots) || !shots.length || shots.length > CREATOR_LIMITS.maxShots) {
    throw problem(`请保留 1 至 ${CREATOR_LIMITS.maxShots} 个镜头。`);
  }
  let ticks = 0;
  return shots.map((shot, i) => {
    fields(shot, ['role', 'seconds', 'copy', 'visual', 'materialId', 'alternates']);
    const { seconds, materialId } = shot;
    if (!Number.isFinite(seconds) || !Number.isInteger(seconds * 10)
      || seconds < CREATOR_LIMITS.minShotSeconds || seconds > CREATOR_LIMITS.maxShotSeconds) {
      throw problem(`第 ${i + 1} 镜应为 0.5 至 15 秒，最多一位小数。`);
    }
    ticks += seconds * 10;
    if (ticks > CREATOR_LIMITS.maxTotalSeconds * 10) throw problem('分镜总时长不能超过 45 秒。');
    return {
      role: text(shot.role, '镜头用途', CREATOR_LIMITS.maxRoleLength), seconds,
      copy: text(shot.copy, '口播文案', CREATOR_LIMITS.maxCopyLength),
      visual: text(shot.visual, '画面说明', CREATOR_LIMITS.maxVisualLength),
      materialId: materialId == null ? null : uuid(materialId),
      alternates: alternatesOf(shot.alternates, i),
    };
  });
}

function checkWords(brand, title, shots) {
  const normalize = value => value.normalize('NFKC').replace(/\s/gu, '').toLowerCase();
  const words = [brand.name, title, ...shots.flatMap(s => [s.role, s.copy, s.visual])].map(normalize);
  const blocked = brand.avoid.filter(term => words.some(word => word.includes(normalize(term))));
  if (blocked.length) throw problem('请先修改品牌禁用词：' + blocked.join('、'), 422, 'brand_terms');
}

function normalizeDraft(draft) {
  return {
    ...draft,
    audioId: draft.audioId ?? null,
    voiceId: draft.voiceId ?? null,
    sfxId: draft.sfxId ?? null,
    bgmVolume: Number.isFinite(draft.bgmVolume) && draft.bgmVolume >= 0 && draft.bgmVolume <= 1 ? draft.bgmVolume : DEFAULT_BGM_VOLUME,
    subtitleStyle: SUBTITLE_STYLES.includes(draft.subtitleStyle) ? draft.subtitleStyle : DEFAULT_SUBTITLE_STYLE,
    shots: Array.isArray(draft.shots)
      ? draft.shots.map(shot => ({ ...shot, alternates: Array.isArray(shot.alternates) ? shot.alternates : [] }))
      : draft.shots,
  };
}

const selectProjects = `SELECT p.*, d.status, d.error, d.file_path FROM creator_projects p
  LEFT JOIN media_downloads d ON d.download_id=p.output_id`;

function unpack(row) {
  return {
    ...normalizeDraft(JSON.parse(row.draft)), id: row.id, revision: row.revision,
    createdAt: row.created_at, updatedAt: row.updated_at,
    output: row.output_id ? {
      id: row.output_id, revision: row.output_revision, status: row.status ?? 'completed',
      jobId: row.output_job_id ?? null,
      error: row.status ? row.error : '成片已从素材库删除。', available: materialAvailable(row),
    } : null,
  };
}

export class CreatorWorkspace {
  #generationQueue = Promise.resolve();
  #generationControllers = new Map();
  #generationCancelled = new Set();

  constructor({ db, media, breakdowns, providers }) {
    this.store = db;
    this.sql = db.db;
    this.media = media;
    this.breakdowns = breakdowns;
    this.gateway = providers ?? null;
  }

  brand() {
    const row = this.sql.prepare('SELECT revision, profile FROM creator_brand WHERE id=1').get();
    if (!row) return null;
    const profile = JSON.parse(row.profile);
    return {
      ...profile,
      styleId: BRAND_STYLES[profile.styleId] ? profile.styleId : DEFAULT_BRAND_STYLE,
      styleNote: typeof profile.styleNote === 'string' ? profile.styleNote : '',
      revision: row.revision,
    };
  }

  saveBrand(body) {
    fields(body, ['revision', 'name', 'product', 'audience', 'benefit', 'goal', 'keywords', 'avoid', 'styleId', 'styleNote']);
    const styleId = body.styleId === undefined ? DEFAULT_BRAND_STYLE : body.styleId;
    if (!BRAND_STYLES[styleId]) throw problem('请选择有效的视觉风格。');
    const profile = {
      name: text(body.name, '品牌名', 60), product: text(body.product, '产品或服务', 100),
      audience: text(body.audience, '受众', 100), benefit: text(body.benefit, '卖点', 160, false),
      goal: text(body.goal, '目标', 80, false), keywords: terms(body.keywords), avoid: terms(body.avoid),
      styleId, styleNote: text(body.styleNote ?? '', '风格锁定说明', 200, false),
    };
    return this.store.transaction(() => {
      if ((this.brand()?.revision ?? 0) !== body.revision) throw stale();
      this.sql.prepare(`INSERT INTO creator_brand(id, revision, profile) VALUES(1, 1, ?)
        ON CONFLICT(id) DO UPDATE SET revision = revision + 1, profile = excluded.profile`).run(JSON.stringify(profile));
      return this.brand();
    });
  }

  snapshot() {
    return { brand: this.brand(), projects: this.sql.prepare(selectProjects + ' ORDER BY p.updated_at DESC, p.rowid DESC').all().map(unpack) };
  }

  get(id) {
    const row = this.sql.prepare(selectProjects + ' WHERE p.id=?').get(uuid(id));
    if (!row) throw problem('找不到这个内容项目，请刷新列表。', 404, 'project_not_found');
    return unpack(row);
  }

  writable(id, revision) {
    const project = this.get(id);
    if (project.revision !== revision) throw stale();
    this.guardRender(project);
    return project;
  }

  guardRender(project) {
    if (['queued', 'running'].includes(project.output?.status)) throw problem('正在合成，请等任务结束后再操作。', 409, 'render_active');
  }

  create(body) {
    fields(body, ['title', 'source', 'breakdownId']);
    const brand = this.brand();
    if (!brand) throw problem('请先填写品牌档案。', 409, 'brand_missing');
    const source = sourceOf(body.source);
    if (source.workId && !this.store.getWork(source.workId)) throw problem('来源作品已移除，请刷新作品列表。', 404, 'work_not_found');
    const draft = {
      brand, source, title: text(body.title, '选题', CREATOR_LIMITS.maxTitleLength),
      audioId: null, voiceId: null, sfxId: null, bgmVolume: DEFAULT_BGM_VOLUME,
      subtitleStyle: DEFAULT_SUBTITLE_STYLE,
      breakdownId: body.breakdownId == null ? null : uuid(body.breakdownId),
    };
    draft.shots = buildStoryboard(draft, draft.breakdownId ? this.breakdowns.ready(draft.breakdownId).report.shots ?? [] : null)
      .map(shot => ({ ...shot, alternates: [] }));
    const id = randomUUID(), now = this.store.now();
    this.sql.prepare('INSERT INTO creator_projects(id,revision,draft,created_at,updated_at) VALUES(?,1,?,?,?)')
      .run(id, JSON.stringify(draft), now, now);
    return this.get(id);
  }

  assertMedia({ shots, audioId, voiceId, sfxId }) {
    for (const shot of shots) {
      if (shot.materialId) this.media.assertUsable(shot.materialId, 'visual');
      for (const alt of shot.alternates ?? []) if (alt.materialId) this.media.assertUsable(alt.materialId, 'visual');
    }
    for (const id of [audioId, voiceId, sfxId]) if (id) this.media.assertUsable(id, 'audio');
  }

  save(id, body, adapt = false) {
    fields(body, adapt
      ? ['revision', 'breakdownId']
      : ['revision', 'title', 'shots', 'audioId', 'voiceId', 'sfxId', 'bgmVolume', 'subtitleStyle']);
    const current = this.writable(id, body.revision);
    const { brand, source, breakdownId, title } = current;
    const draft = {
      brand, source, breakdownId, title,
      audioId: current.audioId, voiceId: current.voiceId, sfxId: current.sfxId,
      bgmVolume: current.bgmVolume, subtitleStyle: current.subtitleStyle,
    };
    if (adapt) {
      draft.breakdownId = uuid(body.breakdownId);
      draft.shots = buildStoryboard(draft, this.breakdowns.ready(draft.breakdownId).report.shots ?? [])
        .map(shot => ({ ...shot, alternates: [] }));
    } else {
      draft.title = text(body.title, '选题', CREATOR_LIMITS.maxTitleLength);
      draft.shots = editedShots(body.shots);
      if (body.audioId !== undefined) draft.audioId = body.audioId == null ? null : uuid(body.audioId);
      if (body.voiceId !== undefined) draft.voiceId = body.voiceId == null ? null : uuid(body.voiceId);
      if (body.sfxId !== undefined) draft.sfxId = body.sfxId == null ? null : uuid(body.sfxId);
      if (body.bgmVolume !== undefined) {
        const volume = Number(body.bgmVolume);
        if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw problem('背景音乐音量需在 0 到 1 之间。');
        draft.bgmVolume = Math.round(volume * 100) / 100;
      }
      if (body.subtitleStyle !== undefined) {
        if (!SUBTITLE_STYLES.includes(body.subtitleStyle)) throw problem('字幕样式无效。');
        draft.subtitleStyle = body.subtitleStyle;
      }
    }
    this.assertMedia(draft);
    const result = this.sql.prepare(`UPDATE creator_projects SET draft=?, updated_at=?, revision=revision+1
      WHERE id=? AND revision=?`).run(JSON.stringify(draft), this.store.now(), id, body.revision);
    if (!result.changes) throw stale();
    return this.get(id);
  }

  async rewrite(id, body, llm) {
    fields(body, ['revision']);
    const { brand, title, shots } = this.writable(id, body.revision);
    if (!llm?.enabled) throw problem('请先在 DSH 设置中配置模型，或直接编辑分镜。', 409, 'llm_disabled');
    const styleNote = brand.styleNote ? `；保持品牌语气与视觉调性：${brand.styleNote}` : '';
    const texts = await generateStudioCopy(llm, {
      kind: 'brand_storyboard',
      context: { brand, title, instructions: `按每镜时长写口播，每条最多100字，避开品牌禁用词，不得新增效果、数据、经历或产品承诺${styleNote}。` },
      rows: shots.map(({ role, seconds, visual, copy }) => ({ role, seconds, visual, copy })),
    });
    this.writable(id, body.revision);
    const suggestions = shots.map((shot, i) => ({ ...shot, copy: text(texts[i], '模型口播文案', 100) }));
    checkWords(brand, title, suggestions);
    return suggestions;
  }

  render(id, body) {
    fields(body, ['revision', 'layers', 'subtitleLayers']);
    return this.store.transaction(() => {
      const project = this.writable(id, body.revision);
      checkWords(project.brand, project.title, project.shots);
      this.assertMedia(project);
      const output = this.media.render(project, body.layers, body.subtitleLayers);
      this.sql.prepare('UPDATE creator_projects SET output_id=?, output_revision=revision, output_job_id=?, updated_at=? WHERE id=?')
        .run(output.id, output.jobId ?? null, this.store.now(), id);
      return this.get(id);
    });
  }

  remove(id, revision) {
    return this.store.transaction(() => {
      this.writable(id, revision);
      const result = this.sql.prepare('DELETE FROM creator_projects WHERE id=? AND revision=?').run(id, revision);
      if (!result.changes) throw stale();
      return { deleted: true };
    });
  }

  // ---------- 任务 ----------
  latestJob(id) {
    return listJobs(this.sql, { projectId: uuid(id), limit: 1 })[0] ?? null;
  }

  job(id) {
    const job = getJob(this.sql, uuid(id));
    if (!job) throw problem('找不到这个任务，请刷新后重试。', 404, 'creator_job_not_found');
    return job;
  }

  jobs(projectId) {
    return listJobs(this.sql, { projectId: uuid(projectId) });
  }

  cancelJob(id) {
    const row = getJobRow(this.sql, uuid(id));
    if (!row) throw problem('找不到这个任务，请刷新后重试。', 404, 'creator_job_not_found');
    if (!ACTIVE_JOB.includes(row.status)) return jobView(row);
    if (row.kind === 'render') return this.media.cancel(row.id);
    this.#generationCancelled.add(row.id);
    const updated = updateJob(this.sql, row.id, { status: 'cancelled', stage: '已取消', error: '已取消生成。' });
    this.#generationControllers.get(row.id)?.abort();
    return updated;
  }

  imageProvider() {
    return this.gateway?.info() ?? {
      provider: null, model: null, available: false, reason: '尚未配置生图模型。请在 config.creator.providers.image 或环境变量中设置。',
      pricePerImage: null, currency: 'USD', size: '1024x1536',
    };
  }

  generate(id, body) {
    fields(body, ['revision', 'shotIndex', 'prompt', 'confirm']);
    const project = this.writable(id, body.revision);
    if (!Number.isInteger(body.shotIndex) || body.shotIndex < 0 || body.shotIndex >= project.shots.length) {
      throw problem('请选择要生成画面的镜头。');
    }
    const prompt = text(body.prompt, '画面提示词', 500);
    fields(body.confirm, ['cost', 'rights']);
    if (body.confirm.cost !== true || body.confirm.rights !== true) {
      throw problem('请先确认预计成本与素材使用授权。', 409, 'generation_confirmation_required');
    }
    const info = this.imageProvider();
    if (!info.available) throw problem(info.reason || '生图模型不可用，请检查配置。', 409, 'provider_unavailable');
    checkWords(project.brand, project.title, [{ role: 'AI画面', copy: prompt, visual: prompt }]);
    const job = createJob(this.sql, { projectId: id, kind: 'image', stage: '排队中', payload: { shotIndex: body.shotIndex } });
    const shotIndex = body.shotIndex;
    this.#generationQueue = this.#generationQueue
      .then(() => this.#runGeneration(job.id, shotIndex, prompt))
      .catch(() => {});
    return job;
  }

  async #runGeneration(jobId, shotIndex, prompt) {
    const current = getJob(this.sql, jobId);
    if (!current || current.status === 'cancelled' || this.#generationCancelled.has(jobId)) return;
    if (!this.gateway) {
      updateJob(this.sql, jobId, { status: 'failed', stage: '失败', error: '尚未配置生图模型。' });
      return;
    }
    updateJob(this.sql, jobId, { status: 'running', progress: 10, stage: '请求模型' });
    const controller = new AbortController();
    this.#generationControllers.set(jobId, controller);
    try {
      updateJob(this.sql, jobId, { progress: 40, stage: '生成画面' });
      const result = await this.gateway.generateImage({ prompt, signal: controller.signal });
      if (this.#generationCancelled.has(jobId)) return;
      updateJob(this.sql, jobId, { progress: 75, stage: '存入素材库' });
      const imported = await this.media.importFile({
        name: `ai-${String(shotIndex + 1).padStart(2, '0')}-${Date.now()}.${result.extension}`,
        base64: result.base64, rights: 'owned', tags: ['AI生成'],
      });
      if (this.#generationCancelled.has(jobId)) return;
      updateJob(this.sql, jobId, {
        status: 'completed', progress: 100, stage: '已完成',
        result: { materialId: imported.id, shotIndex },
      });
    } catch (error) {
      const cancelled = this.#generationCancelled.has(jobId);
      const message = cancelled ? '已取消生成。' : (error.status ? error.message : '生成失败，请检查模型配置或稍后重试。');
      updateJob(this.sql, jobId, { status: cancelled ? 'cancelled' : 'failed', stage: cancelled ? '已取消' : '失败', error: message });
    } finally {
      this.#generationControllers.delete(jobId);
      this.#generationCancelled.delete(jobId);
    }
  }

  async stop() {
    for (const controller of this.#generationControllers.values()) controller.abort();
    await this.#generationQueue.catch(() => {});
  }

  // ---------- 模板 ----------
  #templateRow(id) {
    const row = this.sql.prepare('SELECT * FROM creator_templates WHERE id=?').get(uuid(id));
    if (!row) throw problem('找不到这个模板，请刷新列表。', 404, 'template_not_found');
    return row;
  }

  #templateView(row, full = false) {
    const payload = JSON.parse(row.payload);
    const shots = payload.shots ?? [];
    const view = {
      id: row.id, name: row.name, description: row.description, tags: JSON.parse(row.tags),
      shotCount: shots.length,
      totalSeconds: Math.round(shots.reduce((sum, shot) => sum + Number(shot.seconds || 0), 0) * 10) / 10,
      source: JSON.parse(row.source), uses: row.uses, createdAt: row.created_at, updatedAt: row.updated_at,
    };
    return full ? {
      ...view, shots,
      subtitleStyle: SUBTITLE_STYLES.includes(payload.subtitleStyle) ? payload.subtitleStyle : DEFAULT_SUBTITLE_STYLE,
      bgmVolume: Number.isFinite(payload.bgmVolume) ? payload.bgmVolume : DEFAULT_BGM_VOLUME,
    } : view;
  }

  listTemplates() {
    return this.sql.prepare('SELECT * FROM creator_templates ORDER BY updated_at DESC, rowid DESC').all().map(row => this.#templateView(row));
  }

  getTemplate(id) {
    return this.#templateView(this.#templateRow(id), true);
  }

  saveTemplate(body) {
    fields(body, ['projectId', 'revision', 'name', 'description', 'tags']);
    const project = this.get(uuid(body.projectId));
    if (project.revision !== body.revision) throw stale();
    const name = text(body.name, '模板名称', CREATOR_LIMITS.maxTemplateName);
    const description = text(body.description ?? '', '模板说明', CREATOR_LIMITS.maxTemplateDescription, false);
    const tagList = tags(body.tags ?? []);
    const shots = project.shots.map(({ role, seconds, copy, visual }) => ({ role, seconds, copy, visual }));
    const payload = { shots, subtitleStyle: project.subtitleStyle, bgmVolume: project.bgmVolume };
    const source = {
      kind: project.breakdownId ? 'breakdown' : 'project',
      label: project.source?.label || (project.breakdownId ? '拆解节奏' : '创作项目'),
      ...(project.breakdownId ? { breakdownId: project.breakdownId } : {}),
    };
    const id = randomUUID(), now = this.store.now();
    this.sql.prepare(`INSERT INTO creator_templates(id, name, description, tags, payload, source, uses, created_at, updated_at)
      VALUES(?,?,?,?,?,?,0,?,?)`).run(id, name, description, JSON.stringify(tagList), JSON.stringify(payload), JSON.stringify(source), now, now);
    return this.#templateView(this.#templateRow(id), true);
  }

  useTemplate(id, body) {
    fields(body, ['title']);
    const template = this.getTemplate(id);
    const brand = this.brand();
    if (!brand) throw problem('请先填写品牌档案。', 409, 'brand_missing');
    const title = text(body.title == null ? template.name : body.title, '选题', CREATOR_LIMITS.maxTitleLength);
    const shots = editedShots(template.shots.map(shot => ({
      role: shot.role, seconds: shot.seconds, copy: shot.copy, visual: shot.visual, materialId: null, alternates: [],
    })));
    const draft = {
      brand, source: { kind: 'template', label: template.name }, title,
      audioId: null, voiceId: null, sfxId: null, bgmVolume: template.bgmVolume,
      subtitleStyle: template.subtitleStyle, breakdownId: null, shots,
    };
    checkWords(brand, title, shots);
    const projectId = randomUUID(), now = this.store.now();
    this.store.transaction(() => {
      this.sql.prepare('INSERT INTO creator_projects(id,revision,draft,created_at,updated_at) VALUES(?,1,?,?,?)')
        .run(projectId, JSON.stringify(draft), now, now);
      this.sql.prepare('UPDATE creator_templates SET uses=uses+1, updated_at=? WHERE id=?').run(now, template.id);
    });
    return this.get(projectId);
  }

  removeTemplate(id) {
    const result = this.sql.prepare('DELETE FROM creator_templates WHERE id=?').run(uuid(id));
    if (!result.changes) throw problem('找不到这个模板，请刷新列表。', 404, 'template_not_found');
    return { deleted: true };
  }

  // ---------- 字幕导出 ----------
  subtitleAss(id) {
    const project = this.get(id);
    if (project.subtitleStyle === 'none') {
      throw problem('当前项目未启用字幕层，请先在编辑页选择字幕样式并保存。', 409, 'subtitle_style_none');
    }
    return {
      filename: subtitleFileName(project.title),
      text: buildAss({ shots: project.shots, style: project.subtitleStyle, title: project.title }),
    };
  }

  // ---------- 项目归档 ----------
  async exportArchive(id, { assets = false } = {}) {
    const project = this.get(id);
    const shots = project.shots.map(shot => ({
      role: shot.role, seconds: shot.seconds, copy: shot.copy, visual: shot.visual, materialId: shot.materialId ?? null,
      alternates: (shot.alternates ?? []).map(alt => ({
        label: alt.label, copy: alt.copy, visual: alt.visual, materialId: alt.materialId ?? null,
      })),
    }));
    const projectJson = {
      title: project.title, subtitleStyle: project.subtitleStyle, bgmVolume: project.bgmVolume,
      shots, audio: { audioId: project.audioId, voiceId: project.voiceId, sfxId: project.sfxId },
    };
    const entries = [];
    const index = [];
    if (assets) {
      const ids = new Set();
      const collect = value => { if (value) ids.add(value); };
      for (const shot of shots) {
        collect(shot.materialId);
        for (const alt of shot.alternates) collect(alt.materialId);
      }
      collect(project.audioId); collect(project.voiceId); collect(project.sfxId);
      let total = 0;
      for (const assetId of ids) {
        const row = this.store.getDownload(assetId);
        if (!row) continue;
        const kind = /^audio\//i.test(row.mime_type || '') ? 'audio' : 'visual';
        let file;
        try { file = this.media.exportable(assetId, kind); } catch { continue; }
        const info = await stat(file.path);
        total += info.size;
        if (total > 32 * 1024 * 1024) {
          throw problem('素材总体积超过 32 MB，请选择不含素材的项目归档。', 413, 'archive_too_large');
        }
        const extension = (file.path.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] || '').toLowerCase() || '.bin';
        const entry = `assets/${assetId}${extension}`;
        const meta = this.sql.prepare('SELECT tags, rights FROM creator_media WHERE download_id=?').get(assetId);
        const bytes = await readFile(file.path);
        entries.push({ name: entry, data: bytes });
        index.push({
          ref: assetId, entry, fileName: row.file_name || assetId + extension, mime: file.mime,
          rights: meta?.rights ?? 'reference', tags: meta ? JSON.parse(meta.tags || '[]') : [],
        });
      }
    }
    const manifest = {
      format: CREATOR_LIMITS.archiveFormat, version: CREATOR_LIMITS.archiveVersion,
      exportedAt: new Date().toISOString(), assetsIncluded: index.length > 0, assets: index,
    };
    const zip = createZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'project.json', data: Buffer.from(JSON.stringify(projectJson, null, 2), 'utf8') },
      ...entries,
    ]);
    if (zip.length > CREATOR_LIMITS.maxArchiveBytes) {
      throw problem('归档体积过大，请选择不含素材的项目归档。', 413, 'archive_too_large');
    }
    const base = String(project.title || '项目').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, '_').trim().slice(0, 40) || '项目';
    return { filename: `${base}.creator.zip`, bytes: zip.length, base64: zip.toString('base64'), assetsIncluded: index.length > 0 };
  }

  async importArchive(body) {
    fields(body, ['base64', 'name']);
    if (typeof body.base64 !== 'string' || !body.base64.length || body.base64.length % 4
      || body.base64.length > 4 * Math.ceil(CREATOR_LIMITS.maxArchiveBytes / 3)) {
      throw problem('归档编码无效或文件过大。', 413, 'invalid_archive');
    }
    const bytes = Buffer.from(body.base64, 'base64');
    if (bytes.toString('base64') !== body.base64 || bytes.length > CREATOR_LIMITS.maxArchiveBytes) {
      throw problem('归档编码无效或文件过大。', 413, 'invalid_archive');
    }
    let entries;
    try { entries = readZip(bytes, { maxTotalBytes: 128 * 1024 * 1024, maxEntryBytes: 32 * 1024 * 1024 }); }
    catch { throw problem('归档文件损坏或格式无效。', 422, 'invalid_archive'); }
    const manifestRaw = entries.get('manifest.json') ?? entries.get('project.json');
    const projectRaw = entries.get('project.json');
    if (!manifestRaw || !projectRaw || !entries.has('manifest.json')) {
      throw problem('归档文件缺少项目描述。', 422, 'invalid_archive');
    }
    let manifest, data;
    try {
      manifest = JSON.parse(manifestRaw.toString('utf8'));
      data = JSON.parse(projectRaw.toString('utf8'));
    } catch { throw problem('归档文件内容无效。', 422, 'invalid_archive'); }
    if (manifest?.format !== CREATOR_LIMITS.archiveFormat || manifest?.version !== CREATOR_LIMITS.archiveVersion) {
      throw problem('归档版本不受支持，请使用当前版本导出的归档。', 422, 'archive_version_unsupported');
    }
    const brand = this.brand();
    if (!brand) throw problem('请先填写品牌档案。', 409, 'brand_missing');
    const title = text(data.title, '选题', CREATOR_LIMITS.maxTitleLength);
    const subtitleStyle = data.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE;
    if (!SUBTITLE_STYLES.includes(subtitleStyle)) throw problem('归档中的字幕样式无效。', 422, 'invalid_archive');
    const bgmVolume = data.bgmVolume == null ? DEFAULT_BGM_VOLUME : Number(data.bgmVolume);
    if (!Number.isFinite(bgmVolume) || bgmVolume < 0 || bgmVolume > 1) throw problem('归档中的音量设置无效。', 422, 'invalid_archive');
    if (!Array.isArray(data.shots) || !data.shots.length || data.shots.length > CREATOR_LIMITS.maxShots) {
      throw problem('归档中的分镜数量无效。', 422, 'invalid_archive');
    }
    const refs = new Map();
    const assets = Array.isArray(manifest.assets) ? manifest.assets : [];
    if (assets.length > 64) throw problem('归档素材数量超出限制。', 422, 'invalid_archive');
    for (const asset of assets) {
      if (!asset || typeof asset !== 'object' || typeof asset.ref !== 'string' || typeof asset.entry !== 'string') continue;
      const assetBytes = entries.get(asset.entry);
      if (!assetBytes) continue;
      const fileName = typeof asset.fileName === 'string' && MEDIA_EXTENSION.test(asset.fileName) && !/[/\\]/u.test(asset.fileName)
        ? asset.fileName : (asset.entry.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] ? `asset${asset.entry.match(/\.[A-Za-z0-9]{1,5}$/)[0].toLowerCase()}` : '');
      if (!MEDIA_EXTENSION.test(fileName)) continue;
      const meta = {
        name: fileName,
        base64: assetBytes.toString('base64'),
        rights: ['reference', 'licensed', 'owned'].includes(asset.rights) ? asset.rights : 'reference',
        tags: Array.isArray(asset.tags) ? asset.tags : [],
      };
      let imported;
      try { imported = await this.media.importFile(meta); }
      catch (error) {
        if (error.status) throw error;
        throw problem('归档素材导入失败。', 422, 'invalid_archive_asset');
      }
      refs.set(asset.ref, imported.id);
    }
    const mapRef = value => (value && refs.has(value) ? refs.get(value) : null);
    const shots = data.shots.map(raw => {
      if (!raw || typeof raw !== 'object') throw problem('归档中的分镜无效。', 422, 'invalid_archive');
      const alternates = Array.isArray(raw.alternates) ? raw.alternates.map(alt => ({
        label: alt?.label, copy: alt?.copy, visual: alt?.visual, materialId: mapRef(alt?.materialId),
      })) : [];
      return { role: raw.role, seconds: raw.seconds, copy: raw.copy, visual: raw.visual, materialId: mapRef(raw.materialId), alternates };
    });
    const normalized = editedShots(shots);
    const audioRaw = data.audio && typeof data.audio === 'object' ? data.audio : {};
    const draft = {
      brand, source: { kind: 'archive', label: text(body.name || '项目归档', '来源名称', 160) },
      title, subtitleStyle, bgmVolume,
      audioId: mapRef(audioRaw.audioId), voiceId: mapRef(audioRaw.voiceId), sfxId: mapRef(audioRaw.sfxId),
      breakdownId: null, shots: normalized,
    };
    checkWords(brand, title, normalized);
    this.assertMedia(draft);
    const id = randomUUID(), now = this.store.now();
    this.sql.prepare('INSERT INTO creator_projects(id,revision,draft,created_at,updated_at) VALUES(?,1,?,?,?)')
      .run(id, JSON.stringify(draft), now, now);
    return this.get(id);
  }

  guardRemoval(id) {
    const reference = this.sql.prepare(`SELECT json_extract(draft,'$.title') AS title FROM creator_projects
      WHERE json_extract(draft,'$.audioId')=? OR json_extract(draft,'$.voiceId')=? OR json_extract(draft,'$.sfxId')=?
      OR EXISTS (
        SELECT 1 FROM json_each(draft,'$.shots') AS shot
        WHERE json_extract(shot.value,'$.materialId')=?
        OR EXISTS (SELECT 1 FROM json_each(shot.value,'$.alternates') AS alt WHERE json_extract(alt.value,'$.materialId')=?)
      ) LIMIT 1`).get(id, id, id, id, id);
    if (reference) throw problem(`请先从项目「${reference.title}」移除此素材并保存。`, 409, 'media_referenced');
    if (this.media.isBusy(id) || this.sql.prepare(`SELECT 1 FROM video_breakdowns
      WHERE download_id=? AND status IN ('queued','downloading','analyzing')`).get(id)) {
      throw problem('素材正在拆解或合成，请稍后再删除。', 409, 'media_busy');
    }
  }
}
