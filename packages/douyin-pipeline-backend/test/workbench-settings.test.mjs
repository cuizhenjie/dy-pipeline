import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkbenchSettings } from '../src/workbenchSettings.mjs';
import { openDb } from '../src/db.mjs';
import { startServer } from '../src/server.mjs';
import { Runner } from '../src/runner.mjs';

function configuration(t) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'douyin-settings-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, server: { port: 0 }, collector: { maxWorksPerKeyword: 12 }, filters: { minDiggCount: 7 } };
}

async function serverAddress(t, server) {
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return 'http://127.0.0.1:' + server.address().port;
}

test('settings persist only edited fields, redact keys and bind credentials to their endpoint', t => {
  const config = configuration(t);
  const system = createWorkbenchSettings(config);
  const initial = system.read();
  assert.equal(initial.collector.maxWorksPerKeyword, 12);
  assert.equal(initial.filters.minDiggCount, 7);
  const saved = system.update({ llm: { baseUrl: 'https://model.example/v1/', model: 'editor', apiKey: 'test-token', enabled: true }, collector: { maxWorksPerKeyword: 9 } });
  assert.equal(saved.llm.hasApiKey, true);
  assert.doesNotMatch(JSON.stringify(saved), /test-token/);
  assert.equal(statSync(path.join(config.dataDir, 'workbench-settings.json')).mode & 0o777, 0o600);
  assert.throws(() => system.update({ llm: { baseUrl: 'https://user:password@model.example' } }));
  assert.throws(() => system.update({ collector: { launch: { command: 'no' } } }));
  assert.throws(() => system.update({ filters: { minDiggCount: -1 }, llm: { model: 'other' } }));
  assert.equal(system.read().llm.model, 'editor');
  const nextConfig = { dataDir: config.dataDir, filters: { minDiggCount: 17 } };
  const restarted = createWorkbenchSettings(nextConfig);
  assert.equal(nextConfig.llm.apiKey, 'test-token');
  assert.equal(restarted.read().filters.minDiggCount, 17);
  assert.equal(restarted.read().collector.maxWorksPerKeyword, 9);
  assert.equal(restarted.update({ llm: { baseUrl: 'https://other.example/v1' } }).llm.hasApiKey, false);
  assert.equal(nextConfig.llm.apiKey, '');
  assert.throws(() => restarted.update({ llm: { apiKey: 'unbound' } }));
  const baseUrl = restarted.read().llm.baseUrl;
  restarted.update({ llm: { baseUrl, apiKey: 'replacement' } });
  assert.throws(() => restarted.update({ llm: { baseUrl, apiKey: '   ' } }));
  assert.equal(restarted.read().llm.hasApiKey, true);
  restarted.update({ llm: { apiKey: null } });
  assert.equal(createWorkbenchSettings({ dataDir: config.dataDir }).read().llm.hasApiKey, false);
});

test('enabling a model backed by deployment defaults survives a change of defaults', t => {
  const config = configuration(t);
  config.llm = { baseUrl: 'https://studio.example/v1', model: 'editor' };
  const settings = createWorkbenchSettings(config);
  settings.update({ llm: { enabled: true } });
  const restored = createWorkbenchSettings({ dataDir: config.dataDir }).read();
  assert.deepEqual(restored.llm, { hasApiKey: false, enabled: true, baseUrl: 'https://studio.example/v1', model: 'editor' });
});

test('incomplete model settings leave collection available and can be repaired through settings', t => {
  const config = configuration(t);
  writeFileSync(path.join(config.dataDir, 'workbench-settings.json'), JSON.stringify({ llm: { enabled: true } }));
  const settings = createWorkbenchSettings(config);
  assert.equal(settings.read().llm.enabled, false);
  assert.equal(settings.read().collector.maxWorksPerKeyword, 12);
  const repaired = settings.update({ llm: { enabled: true, baseUrl: 'https://studio.example/v1', model: 'editor' } });
  assert.equal(repaired.llm.enabled, true);
});

test('settings API drives actual model requests, saved blueprints, and future job checkpoints', async t => {
  const config = configuration(t);
  const requests = [];
  let fail = false;
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    const data = JSON.parse(input.messages[1].content);
    requests.push({ url: req.url, auth: req.headers.authorization, model: input.model, data });
    const texts = data.rows.map((_, i) => '经模型润色的文案' + i);
    res.writeHead(fail ? 401 : 200, { 'Content-Type': 'application/json' });
    res.end(fail ? 'token-do-not-return' : JSON.stringify({ choices: [{ message: { content: JSON.stringify({ texts }) } }] }));
  });
  const modelBase = await serverAddress(t, mock.listen(0, '127.0.0.1'));
  const db = openDb(config.dataDir);
  t.after(() => db.close());
  const runner = new Runner({ db, config, collector: { searchVideos: async () => ({ items: [], flags: [] }) }, log: { log() {}, warn() {} } });
  const base = await serverAddress(t, startServer({ db, config, runner, log: { log() {} } }));
  const call = async (route, method = 'GET', body) => {
    const response = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
  };
  const settings = await call('/settings', 'PATCH', {
    llm: { enabled: true, baseUrl: modelBase + '/v1', model: 'my-local-editor', apiKey: 'token-do-not-return' },
    filters: { minDiggCount: 123 }, collector: { maxWorksPerKeyword: 5 },
  });
  assert.equal(settings.status, 200);
  assert.equal((await call('/settings')).value.llm.hasApiKey, true);
  assert.doesNotMatch(JSON.stringify(settings), /token-do-not-return/);
  db.upsertWork({
    videoId: '7400000000000000901',
    title: '第五代热玛吉面诊前先核对发数，别只看报价',
    publishedAt: '2026-12-01T10:00:00.000Z',
    authorProfile: { id: 'author-901', handle: 'h-901', name: '测试作者' },
    stats: { diggCount: 1200, commentCount: 180, collectCount: 460, shareCount: 95 },
  }, { source: 'external', keyword: '热玛吉避坑' });
  const cases = [
    ['topic-radar', { limit: 3 }, p => p.topics[0].hook3s],
    ['hook-lab', { customCaption: '讨论日常面诊该问什么问题' }, p => p.rewriteHooks[0]],
    ['clone-plan', { persona: 'doctor_ip' }, p => p.shots[0].voiceover],
  ];
  for (const [endpoint, body, resultText] of cases) {
    const result = await call('/studio/' + endpoint, 'POST', body);
    assert.equal(result.status, 201, JSON.stringify(result));
    assert.equal(resultText(result.value.blueprint.payload), '经模型润色的文案0');
    assert.equal(resultText(db.getBlueprint(result.value.blueprint.blueprint_id).payload), '经模型润色的文案0');
    const request = requests.at(-1);
    assert.equal(request.model, 'my-local-editor');
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.auth, 'Bearer token-do-not-return');
  }
  fail = true;
  const denied = await call('/studio/hook-lab', 'POST', { customCaption: '素材' });
  assert.equal(denied.status, 502);
  assert.doesNotMatch(JSON.stringify(denied), /token-do-not-return/);
  assert.equal(db.listBlueprints({}).length, 3);
  await call('/settings', 'PATCH', { llm: { enabled: false } });
  assert.equal((await call('/studio/hook-lab', 'POST', { customCaption: '离线拆解' })).status, 201);
  assert.equal(requests.length, 4);
  const { jobs } = runner.startKeywordSearch('测试');
  const job = db.getJob(jobs[0].jobId);
  assert.equal(job.checkpoint.filters.minDiggCount, 123);
  assert.equal(job.checkpoint.budgets.maxWorksPerKeyword, 5);
  await runner.idle();
});
