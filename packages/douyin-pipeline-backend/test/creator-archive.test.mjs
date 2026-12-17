import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.mjs';
import { CreatorWorkspace } from '../src/creatorWorkspace.mjs';
import { createZip, readZip } from '../src/creatorArchive.mjs';

const profile = { name: '山栖', product: '折叠桌', audience: '露营新手', avoid: ['全网第一'] };

function setup(t, { importResult } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'creator-archive-'));
  const db = openDb(dir);
  const imported = [];
  const media = {
    assertUsable() { return {}; },
    isBusy() { return false; },
    async importFile(input) {
      imported.push(input);
      return { id: importResult ? importResult(input) : randomUUID() };
    },
    exportable(id) { return { path: path.join(dir, id + '.bin'), mime: id === audioId ? 'audio/mpeg' : 'image/png' }; },
    render() { return { id: randomUUID(), jobId: randomUUID() }; },
  };
  const audioId = randomUUID();
  const workspace = new CreatorWorkspace({ db, media, breakdowns: {} });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, media, workspace, imported, audioId };
}

test('ZIP 读写：支持 UTF-8 名称与二进制内容，拒绝路径穿越与损坏包', () => {
  const data = Buffer.from('作品数据'.repeat(1000));
  const zip = createZip([
    { name: 'manifest.json', data: Buffer.from('{"ok":true}') },
    { name: 'assets/中文 名称.png', data },
  ]);
  const entries = readZip(zip);
  assert.equal(entries.get('manifest.json').toString(), '{"ok":true}');
  assert.ok(entries.get('assets/中文 名称.png').equals(data));
  assert.throws(() => createZip([{ name: '../evil', data }]), /名称无效/);
  assert.throws(() => createZip([{ name: '/abs', data }]), /名称无效/);
  assert.throws(() => createZip([{ name: 'a\\b', data }]), /名称无效/);
  assert.throws(() => readZip(Buffer.from('not a zip')));
  assert.throws(() => readZip(zip.subarray(0, 30)));
  const corrupted = Buffer.from(zip);
  corrupted[45] ^= 0xff;
  assert.throws(() => readZip(corrupted), /校验失败|无效/);
});

test('项目归档导出（含素材）后可导入并映射素材、字幕与音轨设置', async t => {
  let imgFile;
  let audioFile;
  const { dir, db, workspace, imported, audioId } = setup(t, {
    importResult: input => input.name.includes('音乐') ? audioId : randomUUID(),
  });
  workspace.saveBrand({ ...profile, revision: 0, styleId: 'warm', styleNote: '暖色调' });
  const project = workspace.create({ title: '露营折叠桌怎么选', source: { kind: 'manual', label: '自拟选题' } });
  const imageId = randomUUID();
  imgFile = path.join(dir, imageId + '.bin');
  audioFile = path.join(dir, audioId + '.bin');
  writeFileSync(imgFile, Buffer.from('89504e470d0a1a0a0011223344556677', 'hex'));
  writeFileSync(audioFile, Buffer.from('ID3fake-audio-bytes'));
  const now = db.now();
  for (const [id, name, mime, file, rights, tags] of [
    [imageId, '门店.png', 'image/png', imgFile, 'owned', ['品牌图']],
    [audioId, '背景音乐.mp3', 'audio/mpeg', audioFile, 'licensed', ['配乐']],
  ]) {
    db.insertDownload({ download_id: id, source_url: '', channel: 'creator_import', status: 'completed',
      file_name: name, mime_type: mime, file_path: file, bytes: 8, sha256: id.replace(/-/g, '') });
    db.db.prepare('INSERT INTO creator_media(download_id, tags, rights) VALUES(?,?,?)')
      .run(id, JSON.stringify(tags), rights);
  }
  const saved = workspace.save(project.id, {
    revision: project.revision, title: project.title,
    shots: project.shots.map((shot, i) => i === 0 ? {
      ...shot, materialId: imageId,
      alternates: [{ label: 'v1', copy: '备选口播', visual: '备选画面', materialId: imageId }],
    } : shot),
    audioId, voiceId: null, sfxId: null, bgmVolume: 0.3, subtitleStyle: 'vivid',
  });
  const exported = await workspace.exportArchive(project.id, { assets: true });
  assert.equal(exported.filename, '露营折叠桌怎么选.creator.zip');
  assert.equal(exported.assetsIncluded, true);
  const zip = Buffer.from(exported.base64, 'base64');
  assert.equal(zip.length, exported.bytes);
  const entries = readZip(zip);
  const manifest = JSON.parse(entries.get('manifest.json').toString());
  assert.equal(manifest.format, '3cool-creator-archive');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.assets.length, 2);
  const exportedProject = JSON.parse(entries.get('project.json').toString());
  assert.equal(exportedProject.subtitleStyle, 'vivid');
  assert.equal(exportedProject.bgmVolume, 0.3);

  // 导入到另一个工作区：品牌重新建档，素材重新入库
  const secondDir = mkdtempSync(path.join(tmpdir(), 'creator-archive-import-'));
  const secondDb = openDb(secondDir);
  const newImage = randomUUID(), newAudio = randomUUID();
  const received = [];
  const second = new CreatorWorkspace({
    db: secondDb,
    media: {
      assertUsable() { return {}; },
      isBusy() { return false; },
      async importFile(input) {
        received.push(input);
        return { id: input.name === '背景音乐.mp3' ? newAudio : newImage };
      },
      exportable() { throw new Error('unused'); },
    },
    breakdowns: {},
  });
  t.after(() => { secondDb.close(); rmSync(secondDir, { recursive: true, force: true }); });
  second.saveBrand({ ...profile, revision: 0 });
  const restored = await second.importArchive({ base64: exported.base64, name: '同事的归档' });
  assert.equal(restored.title, '露营折叠桌怎么选');
  assert.equal(restored.source.kind, 'archive');
  assert.equal(restored.source.label, '同事的归档');
  assert.equal(restored.subtitleStyle, 'vivid');
  assert.equal(restored.bgmVolume, 0.3);
  assert.equal(restored.shots[0].materialId, newImage);
  assert.equal(restored.shots[0].alternates[0].materialId, newImage);
  assert.equal(restored.audioId, newAudio);
  assert.equal(restored.brand.styleId, 'editorial');
  assert.equal(received.length, 2);
  const imageMeta = received.find(item => item.name === '门店.png');
  const audioMeta = received.find(item => item.name === '背景音乐.mp3');
  assert.equal(imageMeta.rights, 'owned');
  assert.deepEqual(imageMeta.tags, ['品牌图']);
  assert.equal(audioMeta.rights, 'licensed');
  assert.deepEqual(audioMeta.tags, ['配乐']);
  assert.ok(imageMeta.base64 && audioMeta.base64);
  assert.equal(restored.revision, 1);
  // 修改导入项目不依赖原项目的 revision
  const patched = second.save(restored.id, {
    revision: restored.revision, title: restored.title, shots: restored.shots,
    audioId: restored.audioId, voiceId: null, sfxId: null, bgmVolume: restored.bgmVolume, subtitleStyle: restored.subtitleStyle,
  });
  assert.equal(patched.revision, 2);
});

test('不含素材的归档导入时把素材位置重置为图卡', async t => {
  const { db, workspace, audioId } = setup(t);
  workspace.saveBrand({ ...profile, revision: 0 });
  const project = workspace.create({ title: '无素材归档', source: { kind: 'manual', label: '自拟选题' } });
  const imageId = randomUUID();
  const saved = workspace.save(project.id, {
    revision: project.revision, title: project.title,
    shots: project.shots.map((shot, i) => i === 0 ? { ...shot, materialId: imageId } : shot),
    audioId, voiceId: null, sfxId: null, bgmVolume: 0.5, subtitleStyle: 'classic',
  });
  assert.equal(saved.shots[0].materialId, imageId);
  const exported = await workspace.exportArchive(project.id, { assets: false });
  assert.equal(exported.assetsIncluded, false);
  const entries = readZip(Buffer.from(exported.base64, 'base64'));
  assert.equal(entries.has('assets.json'), false);
  assert.equal(JSON.parse(entries.get('manifest.json').toString()).assets.length, 0);

  const secondDir = mkdtempSync(path.join(tmpdir(), 'creator-archive-plain-'));
  const secondDb = openDb(secondDir);
  const second = new CreatorWorkspace({ db: secondDb, media: { assertUsable() { return {}; }, isBusy() { return false; }, async importFile() { throw new Error('should not import assets'); } }, breakdowns: {} });
  t.after(() => { secondDb.close(); rmSync(secondDir, { recursive: true, force: true }); });
  second.saveBrand({ ...profile, revision: 0 });
  const restored = await second.importArchive({ base64: exported.base64 });
  assert.equal(restored.shots[0].materialId, null);
  assert.equal(restored.audioId, null);
  assert.equal(restored.subtitleStyle, 'classic');
  assert.equal(restored.source.label, '项目归档');
});

test('损坏、版本不符、超大与无品牌的归档会被拒绝', async t => {
  const { workspace, db } = setup(t);
  await assert.rejects(() => workspace.importArchive({ base64: 'abc' }), { status: 413, code: 'invalid_archive' });
  await assert.rejects(() => workspace.importArchive({ base64: Buffer.from('hello world').toString('base64') }), { status: 422, code: 'invalid_archive' });
  workspace.saveBrand({ ...profile, revision: 0 });
  const future = createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: '3cool-creator-archive', version: 99, assets: [] })) },
    { name: 'project.json', data: Buffer.from(JSON.stringify({ title: 'x', shots: [] })) },
  ]);
  await assert.rejects(() => workspace.importArchive({ base64: future.toString('base64') }), { status: 422, code: 'archive_version_unsupported' });
  const badShots = createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: '3cool-creator-archive', version: 1, assets: [] })) },
    { name: 'project.json', data: Buffer.from(JSON.stringify({ title: 'x', shots: [] })) },
  ]);
  await assert.rejects(() => workspace.importArchive({ base64: badShots.toString('base64') }), { status: 422, code: 'invalid_archive' });
  const tooBig = Buffer.alloc(49 * 1024 * 1024, 1).toString('base64');
  await assert.rejects(() => workspace.importArchive({ base64: tooBig }), { status: 413 });

  const blankDir = mkdtempSync(path.join(tmpdir(), 'creator-archive-nobrand-'));
  const blankDb = openDb(blankDir);
  t.after(() => { blankDb.close(); rmSync(blankDir, { recursive: true, force: true }); });
  const blank = new CreatorWorkspace({ db: blankDb, media: { assertUsable() { return {}; }, isBusy() { return false; } }, breakdowns: {} });
  const valid = createZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: '3cool-creator-archive', version: 1, assets: [] })) },
    { name: 'project.json', data: Buffer.from(JSON.stringify({ title: 'x', shots: [{ role: '吸引', seconds: 1, copy: '文案', visual: '画面', materialId: null }] })) },
  ]);
  await assert.rejects(() => blank.importArchive({ base64: valid.toString('base64') }), { status: 409, code: 'brand_missing' });
});
