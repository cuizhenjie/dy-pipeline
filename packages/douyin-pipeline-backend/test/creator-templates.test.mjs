import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { CreatorWorkspace } from '../src/creatorWorkspace.mjs';

const profile = {
  name: '山栖', product: '折叠桌', audience: '露营新手', benefit: '便携收纳',
  goal: '咨询', keywords: ['露营'], avoid: ['全网第一'],
};
const idea = { title: '第一次露营，折叠桌怎么选？', source: { kind: 'brand', label: '选购指南' } };

function setup(t, providers) {
  const dir = mkdtempSync(path.join(tmpdir(), 'creator-p1-'));
  const db = openDb(dir);
  const imported = [];
  const media = {
    assertUsable() { return {}; },
    isBusy() { return false; },
    async importFile(input) { imported.push(input); return { id: randomUUID() }; },
    exportable() { throw new Error('not used'); },
    render() { return { id: randomUUID(), jobId: randomUUID() }; },
    cancel(id) { return { id, status: 'cancelled' }; },
  };
  const workspace = new CreatorWorkspace({
    db, media, providers,
    breakdowns: { ready() { throw new Error('unused'); } },
  });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { db, workspace, imported };
}

test('品牌风格锁定、音轨、字幕与对比版本字段可保存并持久化', t => {
  const { workspace } = setup(t);
  const brand = workspace.saveBrand({ ...profile, revision: 0, styleId: 'trust', styleNote: '冷静专业，留白构图' });
  assert.equal(brand.styleId, 'trust');
  assert.equal(brand.styleNote, '冷静专业，留白构图');
  const project = workspace.create(idea);
  assert.equal(project.brand.styleId, 'trust');
  assert.equal(project.subtitleStyle, 'none');
  assert.equal(project.bgmVolume, 0.5);
  const voiceId = randomUUID(), bgmId = randomUUID(), sfxId = randomUUID();
  const shots = project.shots.map((shot, i) => i === 0 ? {
    ...shot,
    alternates: [{ label: 'v1', copy: '备选口播文案', visual: '备选画面描述', materialId: null }],
  } : shot);
  const saved = workspace.save(project.id, {
    revision: project.revision, title: project.title, shots,
    voiceId, audioId: bgmId, sfxId, bgmVolume: 0.35, subtitleStyle: 'classic',
  });
  assert.equal(saved.voiceId, voiceId);
  assert.equal(saved.audioId, bgmId);
  assert.equal(saved.sfxId, sfxId);
  assert.equal(saved.bgmVolume, 0.35);
  assert.equal(saved.subtitleStyle, 'classic');
  assert.equal(saved.shots[0].alternates[0].label, 'v1');
  assert.equal(saved.shots[1].alternates.length, 0);
  // 再次打开（从数据库读回）仍保留默认归一化字段
  const reloaded = workspace.get(project.id);
  assert.equal(reloaded.subtitleStyle, 'classic');
  assert.equal(reloaded.shots[0].alternates[0].copy, '备选口播文案');

  const patch = (overrides, code = 400) => assert.throws(() => workspace.save(project.id, {
    revision: saved.revision, title: saved.title, shots: saved.shots,
    audioId: null, voiceId: null, sfxId: null, bgmVolume: 0.5, subtitleStyle: 'none',
    ...overrides,
  }), { status: code });
  patch({ bgmVolume: 1.5 });
  patch({ bgmVolume: -0.1 });
  patch({ subtitleStyle: 'weird' });
  patch({ shots: saved.shots.map((shot, i) => i === 0 ? { ...shot, alternates: Array.from({ length: 4 }, () => ({ label: 'v', copy: 'c', visual: 'v', materialId: null })) } : shot) });
  patch({ shots: saved.shots.map((shot, i) => i === 0 ? { ...shot, alternates: [{ label: ' ', copy: 'c', visual: 'v', materialId: null }] } : shot) });
  patch({ shots: saved.shots.map((shot, i) => i === 0 ? { ...shot, alternates: [{ label: 'v', copy: 'c', visual: 'v', materialId: 'bad' }] } : shot) });
  assert.equal(workspace.get(project.id).revision, saved.revision);
});

test('模板可保存、列出、实例化、累加使用次数与删除', t => {
  const { workspace } = setup(t);
  assert.throws(() => workspace.useTemplate(randomUUID(), {}), { status: 404, code: 'template_not_found' });
  workspace.saveBrand({ ...profile, revision: 0 });
  const project = workspace.create(idea);
  const voiceId = randomUUID();
  const saved = workspace.save(project.id, {
    revision: project.revision, title: project.title, shots: project.shots,
    audioId: null, voiceId, sfxId: null, bgmVolume: 0.4, subtitleStyle: 'vivid',
  });
  assert.throws(() => workspace.saveTemplate({ projectId: project.id, revision: saved.revision + 1, name: '旧版本', description: '', tags: [] }),
    { status: 409, code: 'revision_conflict' });
  const template = workspace.saveTemplate({
    projectId: project.id, revision: saved.revision, name: ' 选购三问结构 ', description: ' 适合选购类口播 ', tags: ['选购', ' 口播 ', '选购'],
  });
  assert.equal(template.name, '选购三问结构');
  assert.deepEqual(template.tags, ['选购', '口播']);
  assert.equal(template.shotCount, saved.shots.length);
  assert.equal(template.totalSeconds, Math.round(saved.shots.reduce((sum, shot) => sum + shot.seconds, 0) * 10) / 10);
  assert.equal(template.source.kind, 'project');
  assert.equal(template.uses, 0);
  assert.equal(template.subtitleStyle, 'vivid');
  assert.equal(template.bgmVolume, 0.4);

  const list = workspace.listTemplates();
  assert.equal(list.length, 1);
  assert.ok(!('shots' in list[0]));

  const used = workspace.useTemplate(template.id, {});
  assert.equal(used.title, '选购三问结构');
  assert.equal(used.source.kind, 'template');
  assert.equal(used.source.label, '选购三问结构');
  assert.equal(used.subtitleStyle, 'vivid');
  assert.equal(used.bgmVolume, 0.4);
  assert.equal(used.voiceId, null);
  assert.ok(used.shots.every(shot => shot.materialId === null && shot.alternates.length === 0));
  assert.deepEqual(used.shots.map(shot => [shot.role, shot.seconds, shot.copy, shot.visual]),
    saved.shots.map(shot => [shot.role, shot.seconds, shot.copy, shot.visual]));
  const retitled = workspace.useTemplate(template.id, { title: '新的选题标题' });
  assert.equal(retitled.title, '新的选题标题');
  assert.equal(workspace.listTemplates()[0].uses, 2);

  assert.throws(() => workspace.saveTemplate({ projectId: project.id, revision: saved.revision, name: '', description: '', tags: [] }), { status: 400 });
  assert.throws(() => workspace.saveTemplate({ projectId: project.id, revision: saved.revision, name: 'x', description: '', tags: Array.from({ length: 9 }, () => 'a') }), { status: 400 });
  assert.deepEqual(workspace.removeTemplate(template.id), { deleted: true });
  assert.throws(() => workspace.removeTemplate(template.id), { status: 404, code: 'template_not_found' });
  assert.equal(workspace.listTemplates().length, 0);
});

test('无品牌时不能实例化模板', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'creator-nobrand-'));
  const db = openDb(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const templateId = randomUUID();
  db.db.prepare(`INSERT INTO creator_templates(id, name, description, tags, payload, source, uses, created_at, updated_at)
    VALUES(?,?,?,?,?,?,0,?,?)`).run(templateId, '模板', '', '[]',
    JSON.stringify({ shots: [{ role: '吸引', seconds: 2, copy: '文案', visual: '画面' }], subtitleStyle: 'none', bgmVolume: 0.5 }),
    JSON.stringify({ kind: 'project', label: '创作项目' }), db.now(), db.now());
  const bare = new CreatorWorkspace({ db, media: { assertUsable() { return {}; }, isBusy() { return false; } }, breakdowns: {} });
  assert.throws(() => bare.useTemplate(templateId, {}), { status: 409, code: 'brand_missing' });
});

test('AI 生图需成本与授权确认，生成后入库为自有素材；排队任务可取消', async t => {
  const jobResults = [];
  const providers = {
    info() {
      return { provider: 'mock', model: 'mock', available: true, reason: '', pricePerImage: 0.2, currency: 'USD', size: '1024x1536' };
    },
    estimate() { return { known: true, total: 0.2, currency: 'USD' }; },
    async generateImage({ prompt }) {
      jobResults.push(prompt);
      return { base64: Buffer.from('fake-png').toString('base64'), extension: 'png', mime: 'image/png' };
    },
  };
  const { workspace, imported } = setup(t, providers);
  workspace.saveBrand({ ...profile, revision: 0 });
  const project = workspace.create(idea);
  const base = { revision: project.revision, shotIndex: 0, prompt: '干净的桌面产品特写' };
  assert.throws(() => workspace.generate(project.id, { ...base, confirm: { cost: true } }), { status: 409, code: 'generation_confirmation_required' });
  assert.throws(() => workspace.generate(project.id, { ...base, confirm: { cost: true, rights: false } }), { status: 409, code: 'generation_confirmation_required' });
  assert.throws(() => workspace.generate(project.id, { ...base, confirm: { cost: true, rights: true, extra: true } }), { status: 400 });
  assert.throws(() => workspace.generate(project.id, { ...base, prompt: '全网第一的折叠桌', confirm: { cost: true, rights: true } }), { status: 422, code: 'brand_terms' });
  assert.throws(() => workspace.generate(project.id, { ...base, shotIndex: 99, confirm: { cost: true, rights: true } }), { status: 400 });
  assert.equal(workspace.imageProvider().available, true);
  assert.equal(workspace.imageProvider().pricePerImage, 0.2);

  const job = workspace.generate(project.id, { ...base, confirm: { cost: true, rights: true } });
  assert.equal(job.kind, 'image');
  assert.equal(job.status, 'queued');
  let done = workspace.job(job.id);
  for (let i = 0; i < 200 && ['queued', 'running'].includes(done.status); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    done = workspace.job(job.id);
  }
  assert.equal(done.status, 'completed');
  assert.equal(done.progress, 100);
  assert.equal(done.result.shotIndex, 0);
  assert.match(done.result.materialId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(jobResults, ['干净的桌面产品特写']);
  assert.equal(imported.length, 1);
  assert.equal(imported[0].rights, 'owned');
  assert.deepEqual(imported[0].tags, ['AI生成']);
  assert.match(imported[0].name, /^ai-01-\d+\.png$/);
  assert.equal(workspace.jobs(project.id).length, 1);
  assert.equal(workspace.cancelJob(job.id).status, 'completed');
});

test('生图模型未配置时返回可读原因并拒绝提交', t => {
  const providers = {
    info() { return { provider: null, model: null, available: false, reason: '尚未配置生图模型。', pricePerImage: null, currency: 'USD' }; },
    async generateImage() { throw new Error('should not run'); },
  };
  const { workspace } = setup(t, providers);
  workspace.saveBrand({ ...profile, revision: 0 });
  const project = workspace.create(idea);
  assert.throws(() => workspace.generate(project.id, {
    revision: project.revision, shotIndex: 0, prompt: '产品特写', confirm: { cost: true, rights: true },
  }), { status: 409, code: 'provider_unavailable' });
});

test('字幕导出按项目字幕样式生成 ASS，未启用字幕时给出提示', t => {
  const { workspace } = setup(t);
  workspace.saveBrand({ ...profile, revision: 0 });
  const project = workspace.create(idea);
  assert.throws(() => workspace.subtitleAss(project.id), { status: 409, code: 'subtitle_style_none' });
  const saved = workspace.save(project.id, {
    revision: project.revision, title: project.title, shots: project.shots,
    audioId: null, voiceId: null, sfxId: null, bgmVolume: 0.5, subtitleStyle: 'classic',
  });
  assert.equal(saved.subtitleStyle, 'classic');
  const result = workspace.subtitleAss(project.id);
  assert.match(result.filename, /字幕\.ass$/);
  assert.match(result.text, /Dialogue: 0,0:00:00\.00,/);
  assert.ok(result.text.includes(project.shots[0].copy.slice(0, 4)));
});
