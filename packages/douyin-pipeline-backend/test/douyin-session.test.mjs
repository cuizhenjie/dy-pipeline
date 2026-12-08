import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { openDb } from '../src/db.mjs';
import { Runner } from '../src/runner.mjs';
import { CollectorClient, CollectorError, isDesktopCollector } from '../src/collector.mjs';
import { DouyinSession } from '../src/douyinSession.mjs';
import { startServer } from '../src/server.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workbench-douyin-session-'));
  const db = openDb(dir);
  t.after(() => { db.close(); rmSync(dir, { force: true, recursive: true }); });
  const config = { server: { port: 0 }, bitable: {}, dataDir: dir, filters: {}, collector: { baseUrl:'http://127.0.0.1:49001', requestDelayMs: 0, searchMaxPages: 1, maxWorksPerKeyword: 5 } };
  const collector = new CollectorClient(config.collector);
  const runner = new Runner({ collector, db, config });
  return { db, dir, config, collector, runner };
}

test('退出立即阻止手动、定时和恢复入口，重新打开工作台不会静默重连', async t => {
  const { db, dir, collector, runner } = setup(t);
  const account = { selectEndpoint() {}, async accountStatus() { return {state:'connected', name:'测试用户'}; } };
  let opens = 0;
  const session = new DouyinSession({ db, runner, account, window: { async open() { opens++; } } });
  assert.equal((await session.status()).state, 'connected');
  assert.equal(session.logout().signedOut, true);
  assert.equal((await session.status()).state, 'disconnected');
  const restarted = openDb(dir);
  try { assert.equal(restarted.isDouyinSignedOut(), true); } finally { restarted.close(); }
  for (const operation of [() => runner.startKeywordSearch('项目'), () => runner.startLinkImport(['12345']), () => runner.startRefresh(), () => runner.resume(), () => runner.retry({ status:'failed', params:{} })])
    assert.throws(operation, {code:'douyin_signed_out'});
  assert.equal(db.listJobs().length, 0);
  assert.equal((await session.open()).signedOut, true);
  assert.equal(opens, 1);
  assert.equal((await session.status()).signedOut, true);
  const restored = await session.login();
  assert.equal(restored.name, '测试用户');
  assert.equal(db.isDouyinSignedOut(), false);
  assert.equal(collector.pairToken, null);
});

test('未完成授权时保持等待，取消登录后过期状态不能恢复会话', async t => {
  const { db, runner } = setup(t);
  let authorized = false, windows = 0;
  const account = { selectEndpoint() {}, async accountStatus() { return {state: authorized ? 'connected':'disconnected'}; } };
  const session = new DouyinSession({ db, runner, account, sourceHome: () => '/fixture', window: { async open() { windows++; } } });
  session.logout();
  assert.equal((await session.login()).state,'pending');
  assert.equal((await session.login()).state,'pending');
  assert.equal(windows, 1);
  session.logout();
  authorized = true;
  assert.equal((await session.status()).signedOut, true);
  assert.equal((await session.login()).state,'connected');
});

test('离线任务合并到全局暂停，恢复 DDR 后原任务继续，在复查零结果时也不再报失败', async t => {
  const { db, runner, collector } = setup(t);
  collector.searchVideos = async () => { throw new CollectorError('collector_unavailable', '采集器离线', 503); };
  const { jobId } = runner.startKeywordSearch('项目').jobs[0];
  await runner.idle();
  assert.equal(db.getJob(jobId).status, 'blocked');
  assert.equal(db.getJob(jobId).error_code, 'collector_unavailable');
  assert.equal(runner.status().reason,'collector_unavailable');
  collector.searchVideos = async () => ({ items:[], pages:1, flags:[] });
  runner.resume();
  runner.control(jobId,'resume');
  await runner.idle();
  assert.equal(db.getJob(jobId).status, 'partial');
  assert.equal(db.getJob(jobId).error_code, null);
});

test('同一历史失败任务的两次并发重试只提交一个新任务', async t => {
  const { db, runner, collector, config } = setup(t);
  const original = db.insertJob('keyword_search','项目','failed',{keyword:'项目'});
  let reads=0;
  collector.searchVideos = async () => { reads++; return { items:[], pages:1, flags:[] }; };
  const server = startServer({ config, db, runner, log:{ log(){} } });
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/jobs/' + original + '/retry';
    const post = () => fetch(url,{ method:'POST', headers:{ 'Content-Type':'application/json' }, body:'{}' }).then(r=>r.json());
    const [a,b] = await Promise.all([post(),post()]);
    await runner.idle();
    assert.equal(a.jobId,b.jobId);
    assert.notEqual(a.jobId,original);
    assert.equal(db.getJob(original).status,'failed');
    assert.equal(db.getJob(a.jobId).status,'success');
    assert.equal(db.getJob(a.jobId).retry_of,original);
    assert.equal(db.listJobs().length,2);
    assert.equal(reads,1);
  } finally { await new Promise(resolve=>server.close(resolve)); }
});

test('自动发现仅采纳 DDR 健康协议和未配对响应均匹配的地址', async t => {
  const client = new CollectorClient({baseUrl:'http://127.0.0.1:47652'});
  t.mock.method(globalThis, 'fetch', async()=>Response.json({ok:true}));
  assert.equal(await isDesktopCollector(client.selectedUrl),false);
  await assert.rejects(client.health(), { code:'collector_wrong_service' });
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async url=>String(url).endsWith('/v1/status') ? Response.json({error:'not_paired'},{status:401}) : Response.json({ok:true,version:1}));
  assert.equal(await isDesktopCollector(client.selectedUrl),true);
});
