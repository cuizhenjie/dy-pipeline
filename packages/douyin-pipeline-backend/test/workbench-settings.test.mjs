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

function encodeDshLlm(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

test('settings persist only collector and filters, strip legacy llm on startup, and reject llm updates', t => {
  const config = configuration(t);
  const system = createWorkbenchSettings(config);
  const initial = system.read();
  assert.equal(initial.collector.maxWorksPerKeyword, 12);
  assert.equal(initial.filters.minDiggCount, 7);
  assert.equal('llm' in initial, false);

  const saved = system.update({ collector: { maxWorksPerKeyword: 9 }, filters: { publishedWithinDays: 21 } });
  assert.equal(saved.collector.maxWorksPerKeyword, 9);
  assert.equal(saved.filters.publishedWithinDays, 21);
  assert.equal('llm' in saved, false);
  assert.equal(statSync(path.join(config.dataDir, 'workbench-settings.json')).mode & 0o777, 0o600);

  assert.throws(() => system.update({ llm: { enabled: true, model: 'other' } }), { code: 'invalid_settings', status: 400 });
  assert.throws(() => system.update({ collector: { launch: { command: 'no' } } }), { code: 'invalid_settings' });
  assert.throws(() => system.update({ filters: { minDiggCount: -1 } }), { code: 'invalid_settings' });

  const nextConfig = { dataDir: config.dataDir, filters: { minDiggCount: 17 } };
  const restarted = createWorkbenchSettings(nextConfig);
  assert.equal(restarted.read().filters.minDiggCount, 17);
  assert.equal(restarted.read().collector.maxWorksPerKeyword, 9);
  assert.equal(restarted.read().filters.publishedWithinDays, 21);

  // Legacy workbench-settings.json containing local llm configuration must still load without crashing.
  writeFileSync(
    path.join(config.dataDir, 'workbench-settings.json'),
    JSON.stringify({ llm: { enabled: true, baseUrl: 'https://legacy.example/v1', model: 'legacy', apiKey: 'secret' }, collector: { maxWorksPerKeyword: 15 } }),
  );
  const upgradedConfig = configuration(t);
  writeFileSync(
    path.join(upgradedConfig.dataDir, 'workbench-settings.json'),
    JSON.stringify({ llm: { enabled: true, baseUrl: 'https://legacy.example/v1', model: 'legacy', apiKey: 'secret' }, collector: { maxWorksPerKeyword: 15 } }),
  );
  const upgraded = createWorkbenchSettings(upgradedConfig);
  assert.equal(upgraded.read().collector.maxWorksPerKeyword, 15);
  assert.equal('llm' in upgraded.read(), false);
  assert.equal(upgradedConfig.llm, undefined);
});

test('settings API exposes DSH global model status and drives model requests via X-Dsh-Llm', async t => {
  const config = configuration(t);
  const requests = [];
  let fail = false;
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks));
    const userPayload = JSON.parse(input.messages[1].content);
    requests.push({ url: req.url, auth: req.headers.authorization, model: input.model, userPayload });
    res.writeHead(fail ? 401 : 200, { 'Content-Type': 'application/json' });
    if (fail) {
      res.end('token-do-not-return');
      return;
    }
    if (Array.isArray(userPayload.rows)) {
      const texts = userPayload.rows.map((_, i) => '经模型润色的文案' + i);
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ texts }) } }] }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            verdict: '标题具体性偏弱',
            gaps: [{ label: '标题具体性', current: '20', baseline: '80', why: '缺少数字锚点', advice: '加入具体天数与核心动作' }],
            wins: [],
            actions: ['重写前 3 秒开场'],
          }),
        },
      }],
    }));
  });
  const modelBase = await serverAddress(t, mock.listen(0, '127.0.0.1'));
  const db = openDb(config.dataDir);
  t.after(() => db.close());
  db.upsertWork({
    videoId: '7349107860237864201',
    url: 'https://www.douyin.com/video/7349107860237864201',
    title: '面诊前必看',
    durationSeconds: 35,
    authorProfile: { id: 'sec-1', name: '测试作者', followers: 3000 },
    stats: { likes: 200, comments: 15, collects: 40, shares: 8, plays: 2000 },
  }, { source: 'internal' });
  const runner = new Runner({ db, config, collector: { searchVideos: async () => ({ items: [], flags: [] }) }, log: { log() {}, warn() {} } });
  const base = await serverAddress(t, startServer({ db, config, runner, log: { log() {} } }));

  const dshHeader = encodeDshLlm({
    enabled: true,
    configured: true,
    source: 'dsh',
    provider: 'openai',
    providerName: 'OpenAI',
    model: 'my-global-editor',
    modelName: 'Global Editor',
    supportsVision: true,
    baseUrl: modelBase + '/v1',
    apiKey: 'token-do-not-return',
  });

  const call = async (route, method = 'GET', body, extraHeaders = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extraHeaders },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, value: await response.json() };
  };

  // Without X-Dsh-Llm, DSH global model is reported as unconfigured.
  const offline = await call('/settings');
  assert.equal(offline.status, 200);
  assert.equal(offline.value.llm.enabled, false);
  assert.equal(offline.value.llm.source, 'dsh');
  assert.equal('baseUrl' in offline.value.llm, false);
  assert.equal('apiKey' in offline.value.llm, false);

  // Rejects non-loopback SSRF baseUrl in X-Dsh-Llm header.
  const ssrf = await call('/settings', 'GET', undefined, {
    'X-Dsh-Llm': encodeDshLlm({ enabled: true, model: 'evil', baseUrl: 'https://evil.example/v1', apiKey: 'x' }),
  });
  assert.equal(ssrf.status, 400);
  assert.equal(ssrf.value.error, 'invalid_dsh_llm_context');

  // Rejects PATCH /settings attempts to configure local llm.
  const rejectLlmPatch = await call('/settings', 'PATCH', { llm: { enabled: true } }, { 'X-Dsh-Llm': dshHeader });
  assert.equal(rejectLlmPatch.status, 400);
  assert.equal(rejectLlmPatch.value.error, 'invalid_settings');

  // Updates collector and filters while reflecting public DSH model status without secrets.
  const updated = await call('/settings', 'PATCH', {
    filters: { minDiggCount: 123 },
    collector: { maxWorksPerKeyword: 5 },
  }, { 'X-Dsh-Llm': dshHeader });
  assert.equal(updated.status, 200);
  assert.equal(updated.value.llm.enabled, true);
  assert.equal(updated.value.llm.providerName, 'OpenAI');
  assert.equal(updated.value.llm.model, 'my-global-editor');
  assert.equal(updated.value.llm.supportsVision, true);
  assert.equal('baseUrl' in updated.value.llm, false);
  assert.equal('apiKey' in updated.value.llm, false);
  assert.doesNotMatch(JSON.stringify(updated), /token-do-not-return/);

  const cases = [
    ['topic-radar', { limit: 3 }, p => p.topics[0].hook3s],
    ['hook-lab', { customCaption: '讨论日常面诊该问什么问题' }, p => p.rewriteHooks[0]],
    ['clone-plan', { persona: 'doctor_ip' }, p => p.shots[0].voiceover],
  ];
  for (const [endpoint, body, resultText] of cases) {
    const result = await call('/studio/' + endpoint, 'POST', body, { 'X-Dsh-Llm': dshHeader });
    assert.equal(result.status, 201, JSON.stringify(result));
    assert.equal(resultText(result.value.blueprint.payload), '经模型润色的文案0');
    assert.equal(resultText(db.getBlueprint(result.value.blueprint.blueprint_id).payload), '经模型润色的文案0');
    const request = requests.at(-1);
    assert.equal(request.model, 'my-global-editor');
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.auth, 'Bearer token-do-not-return');
  }

  const compared = await call('/analysis/compare', 'POST', { workId: '7349107860237864201' }, { 'X-Dsh-Llm': dshHeader });
  assert.equal(compared.status, 200, JSON.stringify(compared));
  assert.equal(compared.value.comparison.verdict, '标题具体性偏弱');
  assert.equal(compared.value.comparison.model, 'my-global-editor');

  const compareDisabled = await call('/analysis/compare', 'POST', { workId: '7349107860237864201' });
  assert.equal(compareDisabled.status, 409);
  assert.equal(compareDisabled.value.error, 'llm_disabled');

  fail = true;
  const denied = await call('/studio/hook-lab', 'POST', { customCaption: '素材' }, { 'X-Dsh-Llm': dshHeader });
  assert.equal(denied.status, 502);
  assert.doesNotMatch(JSON.stringify(denied), /token-do-not-return/);
  assert.equal(db.listBlueprints({}).length, 3);

  // Without X-Dsh-Llm, studio falls back to offline rule generation cleanly.
  assert.equal((await call('/studio/hook-lab', 'POST', { customCaption: '离线拆解' })).status, 201);
  assert.equal(requests.length, 5);

  const { jobs } = runner.startKeywordSearch('测试');
  const job = db.getJob(jobs[0].jobId);
  assert.equal(job.checkpoint.filters.minDiggCount, 123);
  assert.equal(job.checkpoint.budgets.maxWorksPerKeyword, 5);
  await runner.idle();
});
