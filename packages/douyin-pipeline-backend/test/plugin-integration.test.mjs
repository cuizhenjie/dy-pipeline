import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { openDb } from '../src/db.mjs';
import { CollectorClient } from '../src/collector.mjs';
import { Runner } from '../src/runner.mjs';
import { startServer } from '../src/server.mjs';
import { createHandler } from '../../dsh-douyin-pipeline/lib/index.js';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
async function close(server) {
  if (!server?.listening) return;
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}

// This fixture models DDR's local HTTP contract, including pairing and cumulative
// comment pages. It never sends a request to Douyin or loads user configuration.
function fakeDdr() {
  let revision = 1, sequence = 0;
  const reads = [], sessions = new Map();
  const observedAt = new Date(Date.now() - 60_000).toISOString();
  const id = '7345678901234567890';
  const work = () => ({
    id: `explore:${id}`, videoId: id, title: '集成验收样本：面部提升',
    url: `https://www.douyin.com/video/${id}`, publishedAt: new Date(Date.now() - 86_400_000).toISOString(),
    authorProfile: { id: 'integration-author', handle: 'integration_matrix', name: '隔离验收账号' },
    stats: { diggCount: revision === 1 ? 65 : 120, commentCount: revision === 1 ? 3 : 4, collectCount: 6 },
  });
  const primary = () => [
    { id: 'integration-c1', text: '一级评论一', publishedAt: observedAt, likes: 2, replies: 1 },
    { id: 'integration-c2', text: '一级评论二', publishedAt: observedAt, likes: 1, replies: 0 },
    ...(revision > 1 ? [{ id: 'integration-c3', text: '后续新增评论', publishedAt: observedAt, likes: 0, replies: 0 }] : []),
  ];
  const server = createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    try {
      if (request.url === '/v1/health') return send(200, { ok: true, fixture: true });
      if (request.url === '/v1/pairing-code') return send(200, { code: 'integration-challenge' });
      let text = '';
      for await (const chunk of request) text += chunk;
      const body = text ? JSON.parse(text) : {};
      if (request.url === '/v1/pair') {
        return body.code === 'integration-challenge'
          ? send(200, { token: 'integration-ddr-token' }) : send(401, { error: 'not_paired' });
      }
      if (request.headers.authorization !== 'Bearer integration-ddr-token') return send(401, { error: 'not_paired' });
      if (request.url === '/v1/explore/close') {
        for (const sessionId of body.sessionIds ?? []) sessions.delete(sessionId);
        return send(200, { closed: true });
      }
      if (request.url !== '/v1/explore/read') return send(404, { error: 'unexpected_fixture_route' });
      reads.push(structuredClone(body));
      const sessionId = body.sessionId ?? `integration-session-${++sequence}`;
      if (!body.sessionId) sessions.set(sessionId, { page: 0, kind: body.kind });
      const session = sessions.get(sessionId);
      if (!session) return send(409, { error: 'session_expired' });
      if (body.kind === 'videos') return send(200, { sessionId, items: [work()], hasMore: false, limited: false });
      if (body.kind === 'detail') return send(200, { sessionId, video: work() });
      if (body.kind === 'comments') {
        session.page++;
        return send(200, { sessionId, items: session.page === 1 ? primary().slice(0, 1) : primary(), hasMore: session.page === 1, limited: false });
      }
      if (body.kind === 'replies') return send(200, { sessionId, items: [{
        id: 'integration-r1', parentId: body.commentId, text: '二级回复', publishedAt: observedAt, likes: 0,
      }], hasMore: false, limited: false });
      return send(400, { error: 'unexpected_fixture_kind' });
    } catch (error) { return send(500, { error: 'fixture_error', message: error.message }); }
  });
  return { server, id, reads, nextRevision() { revision++; } };
}

test('plugin HTTP proxy integrates keyword collection, matrix provenance, comments and immutable HTML reports', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'douyin-plugin-integration-'));
  const db = openDb(dir);
  const provider = fakeDdr();
  const priorEnv = new Map(['PIPELINE_BASE_URL', 'PIPELINE_API_TOKEN'].map(key => [key, process.env[key]]));
  let pipeline, host, runner;
  t.after(async () => {
    await runner?.idle();
    await Promise.all([close(host), close(pipeline), close(provider.server)]);
    db.close();
    rmSync(dir, { recursive: true, force: true });
    for (const [key, value] of priorEnv) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const collectorBase = await listen(provider.server);
  const token = `integration-${randomUUID()}`;
  const config = {
    dataDir: dir,
    server: { port: 0, apiToken: token },
    filters: { publishedWithinDays: 15, minDiggCount: 50 },
    collector: { baseUrl: collectorBase, requestDelayMs: 0, searchMaxPages: 2,
      commentsMaxPages: 3, repliesMaxPagesPerComment: 2, maxWorksPerKeyword: 30, maxCommentsWithReplies: 50 },
  };
  const collector = new CollectorClient(config.collector);
  runner = new Runner({ db, collector, config, log: { warn() {} } });
  pipeline = startServer({ config, db, runner, bitableSync: { enabled: () => false }, log: { log() {} } });
  await once(pipeline, 'listening');
  const pipelineBase = `http://127.0.0.1:${pipeline.address().port}`;
  process.env.PIPELINE_BASE_URL = pipelineBase;
  process.env.PIPELINE_API_TOKEN = token;
  host = createServer(createHandler());
  const origin = await listen(host);
  const base = origin + '/douyin-pipeline/api';
  const api = async (route, { method = 'GET', body, status = 200 } = {}) => {
    const response = await fetch(base + route, {
      method,
      headers: body === undefined ? {} : { Origin: origin, 'X-Douyin-Request': 'workbench', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(result)}`);
    return result;
  };
  const finish = async jobId => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await api(`/jobs/${jobId}`);
      if (!['queued', 'running'].includes(job.status)) {
        assert.equal(job.status, 'success', JSON.stringify(job));
        return job;
      }
      await delay(10);
    }
    assert.fail(`Timed out waiting for isolated job ${jobId}`);
  };

  // The proxy must provide its own configured token to the real pipeline.
  const unauthorized = await fetch(pipelineBase + '/health');
  assert.equal(unauthorized.status, 401);
  await unauthorized.text();
  assert.equal((await api('/health')).collector, 'ok');
  const keywords = await api('/keywords', { method: 'POST', body: { word: '面部提升', enabled: true } });
  assert.equal(keywords.keywords.length, 1);
  assert.equal(typeof keywords.keywords[0].enabled, 'boolean');
  const listed = await api('/keywords');
  assert.equal(listed.keywords[0].word, '面部提升');
  assert.equal(listed.keywords[0].enabled, true);
  const toggled = await api(`/keywords/${listed.keywords[0].id}`, { method: 'PATCH', body: { enabled: false } });
  assert.equal(typeof toggled.keywords[0].enabled, 'boolean');
  assert.equal(toggled.keywords[0].enabled, false);
  assert.equal((await api(`/keywords/${listed.keywords[0].id}`, { method: 'PATCH', body: { enabled: true } })).keywords[0].enabled, true);
  const search = await api('/jobs/keyword-search', { method: 'POST', body: {}, status: 202 });
  const searchJob = await finish(search.jobs[0].jobId);
  assert.equal(searchJob.works_kept, 1);
  assert.equal(searchJob.comments_collected, 3);
  assert.equal(provider.reads.find(read => read.kind === 'videos').query, '面部提升');

  const imported = await api('/jobs/link-import', { method: 'POST', body: { links: [`https://www.douyin.com/video/${provider.id}`] }, status: 202 });
  const importJob = await finish(imported.jobId);
  assert.equal(importJob.comments_collected, 0);
  const works = await api('/works?source=internal&account=integration_matrix&limit=10&offset=0');
  assert.equal(works.total, 1);
  assert.deepEqual(works.works[0].sources, ['external', 'internal']);
  assert.deepEqual(works.works[0].keywords, ['面部提升']);
  const comments = await api(`/works/${provider.id}/comments`);
  assert.equal(comments.comments.length, 3);
  assert.equal(comments.comments.find(row => row.cid === 'integration-r1').parent_cid, 'integration-c1');
  assert.equal(comments.collection_status, 'success');

  const replay = await api('/jobs/refresh', { method: 'POST', body: { scope: 'all' }, status: 202 });
  assert.equal((await finish(replay.jobId)).comments_collected, 0);
  assert.equal((await api('/works?source=all')).total, 1);
  const snapshot = await api('/reports', { method: 'POST', body: { title: '隔离集成验收内容复盘', source: 'all' }, status: 201 });
  assert.equal(snapshot.metrics.works, 1);
  assert.equal(snapshot.metrics.primaryComments, 2);
  assert.equal(snapshot.metrics.replies, 1);
  assert.equal(snapshot.metrics.likes.value, 65);
  assert.equal(snapshot.metrics.internalWorks, 1);
  assert.equal(snapshot.metrics.externalWorks, 1);
  assert.deepEqual(await api(`/reports/${snapshot.id}`), snapshot);
  assert.equal((await api('/reports')).reports.length, 1);

  const readsBeforeExport = provider.reads.length;
  const exported = await fetch(`${base}/reports/${snapshot.id}/export.html`);
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-type'), /text\/html/);
  assert.match(exported.headers.get('content-disposition'), /attachment/);
  const beforeHtml = await exported.text();
  assert.match(beforeHtml, /connect-src 'none'/);
  assert.match(beforeHtml, /隔离集成验收内容复盘/);
  assert.ok(beforeHtml.includes(snapshot.id));
  assert.equal(provider.reads.length, readsBeforeExport, 'export must not start collection');

  provider.nextRevision();
  const changed = await api('/jobs/refresh', { method: 'POST', body: { scope: 'all' }, status: 202 });
  assert.equal((await finish(changed.jobId)).comments_collected, 1);
  assert.equal((await api('/works?source=all')).works[0].digg_count, 120);
  assert.equal((await api(`/works/${provider.id}/comments`)).comments.length, 4);
  assert.deepEqual(await api(`/reports/${snapshot.id}`), snapshot, 'saved snapshot must not reread mutable tables');
  const readsAfterRefresh = provider.reads.length;
  const afterExport = await fetch(`${base}/reports/${snapshot.id}/export.html`);
  assert.equal(afterExport.status, 200);
  assert.equal(await afterExport.text(), beforeHtml, 'same snapshot must export identically after data changes');
  assert.equal(provider.reads.length, readsAfterRefresh);
});
