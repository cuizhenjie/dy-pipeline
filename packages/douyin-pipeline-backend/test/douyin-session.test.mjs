import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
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

test('工作台内授权流程可将凭据与账号状态同步到采集助手并解除退出态', async t => {
  const { db, runner, config } = setup(t);
  let pairedCalls = 0;
  let validToken = 'tok-1';
  let activeAccountId = 'default';
  let syncedAccount = null;
  let pendingCandidate = null;
  let smsStage = 'choose';
  let cancelledId = null;

  const mockCollector = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === '/v1/pairing-code') return send(200, { code: '123456' });
    if (url.pathname === '/v1/pair') {
      pairedCalls++;
      return send(200, { token: validToken });
    }
    if (req.headers.authorization !== `Bearer ${validToken}`) return send(401, { error: 'not_paired' });
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      return send(200, syncedAccount
        ? {
            account: { id: activeAccountId, nickname: syncedAccount.nickname, uid: syncedAccount.uid },
            browserSource: { mode: 'cdp', browser: syncedAccount.browser, credentials: 'ready' },
            readPermissions: syncedAccount.readPermissions,
          }
        : {
            account: { id: activeAccountId, nickname: '' },
            browserSource: { mode: 'cdp', credentials: 'reconnect_required' },
            readPermissions: { videos: true, chat: false },
          });
    }
    if (req.method === 'GET' && url.pathname === '/v1/browser/sources') {
      return send(200, {
        sources: [
          { id: 'app', label: '应用内登录', available: true, debugging: true },
          { id: 'chrome', label: 'Chrome', available: true, debugging: false },
        ],
        status: { account: { id: activeAccountId, nickname: syncedAccount?.nickname || '' } },
      });
    }
    if (req.method === 'GET' && url.pathname === '/v1/accounts') {
      return send(200, {
        activeId: activeAccountId,
        accounts: [
          { id: 'default', nickname: syncedAccount?.nickname || '默认账号' },
          { id: 'acct-2', nickname: '二号矩阵' },
        ],
      });
    }
    if (req.method === 'POST' && url.pathname === '/v1/browser/connect') {
      pendingCandidate = {
        id: '11111111-1111-4111-8111-111111111111',
        browser: body.browser,
        uid: '99887766',
        nickname: '测试授权号',
        newAccount: false,
        adoptable: true,
        readPermissions: { videos: true, chat: false },
      };
      return send(200, { candidate: pendingCandidate });
    }
    if (req.method === 'GET' && url.pathname === '/v1/browser/login-qrcode') {
      return send(200, { qrcode: { image: 'data:image/png;base64,iVBORw0KGgo=', hint: '请扫码确认', verify: false } });
    }
    if (req.method === 'GET' && url.pathname === '/v1/browser/verification') {
      return send(200, { verifying: true, sms: { stage: smsStage, phone: '138****0000', sendLabel: '获取验证码', canSend: true, error: null } });
    }
    if (req.method === 'POST' && url.pathname === '/v1/browser/verification') {
      if (body.action === 'choose') smsStage = 'code';
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/v1/browser/login-window') {
      return send(200, {});
    }
    if (req.method === 'POST' && url.pathname === '/v1/browser/confirm') {
      assert.equal(body.id, pendingCandidate.id);
      assert.deepEqual(body.readPermissions, { videos: true, chat: true });
      assert.equal(body.adopt, true);
      syncedAccount = {
        uid: pendingCandidate.uid,
        nickname: pendingCandidate.nickname,
        browser: pendingCandidate.browser,
        readPermissions: body.readPermissions,
      };
      pendingCandidate = null;
      return send(200, {
        activeId: activeAccountId,
        accounts: [
          { id: 'default', nickname: syncedAccount.nickname },
          { id: 'acct-2', nickname: '二号矩阵' },
        ],
        status: { account: { id: activeAccountId, nickname: syncedAccount.nickname }, browserSource: { credentials: 'ready' } },
      });
    }
    if (req.method === 'DELETE' && url.pathname === '/v1/browser/pending') {
      cancelledId = body.id;
      pendingCandidate = null;
      return send(200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/v1/accounts/acct-2/activate') {
      activeAccountId = 'acct-2';
      syncedAccount = { uid: '22223333', nickname: '二号矩阵', browser: 'app', readPermissions: { videos: true, chat: false } };
      return send(200, {
        activeId: 'acct-2',
        accounts: [
          { id: 'default', nickname: '测试授权号' },
          { id: 'acct-2', nickname: '二号矩阵' },
        ],
        status: { account: { id: 'acct-2', nickname: '二号矩阵' }, browserSource: { credentials: 'ready' } },
      });
    }
    return send(404, { error: 'not_found' });
  });
  await once(mockCollector.listen(0, '127.0.0.1'), 'listening');
  t.after(() => mockCollector.close());

  const collectorUrl = `http://127.0.0.1:${mockCollector.address().port}`;
  const realCollector = new CollectorClient({ ...config.collector, baseUrl: collectorUrl, requestDelayMs: 0 });
  const realRunner = new Runner({ collector: realCollector, db, config });
  const server = startServer({ config, db, runner: realRunner, log: { log() {} } });
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const base = `http://127.0.0.1:${server.address().port}`;
  const get = path => fetch(base + path).then(r => r.json());
  const post = (path, body = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(async r => ({ status: r.status, body: await r.json() }));

  // 即使此前在工作台点击过退出，工作台内授权与同步仍然可用
  await post('/douyin/session/logout');
  assert.equal(db.isDouyinSignedOut(), true);

  const sources = await get('/douyin/session/sources');
  assert.equal(sources.sources.length, 2);
  assert.equal(sources.accounts.length, 2);
  assert.equal(sources.session.signedOut, true);

  const connected = await post('/douyin/session/connect', { browser: 'app', fresh: false, accountId: 'default' });
  assert.equal(connected.status, 200);
  assert.equal(connected.body.candidate.nickname, '测试授权号');

  const qr = await get('/douyin/session/qrcode');
  assert.match(qr.qrcode.image, /^data:image\/png;base64,/);

  const verifyBefore = await get('/douyin/session/verification');
  assert.equal(verifyBefore.sms.stage, 'choose');
  assert.equal((await post('/douyin/session/verification', { action: 'choose' })).body.ok, true);
  assert.equal((await get('/douyin/session/verification')).sms.stage, 'code');
  assert.equal((await post('/douyin/session/login-window')).status, 200);

  // 模拟采集器令牌失效时的自动重配对
  validToken = 'tok-2';
  const confirmed = await post('/douyin/session/confirm', {
    id: connected.body.candidate.id,
    readPermissions: { videos: true, chat: true },
    adopt: true,
    accountId: 'default',
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.body.state, 'connected');
  assert.equal(confirmed.body.name, '测试授权号');
  assert.equal(confirmed.body.synced, true);
  assert.equal(db.isDouyinSignedOut(), false);
  assert.ok(pairedCalls >= 2);
  assert.deepEqual(syncedAccount, {
    uid: '99887766',
    nickname: '测试授权号',
    browser: 'app',
    readPermissions: { videos: true, chat: true },
  });

  // 验证取消挂起授权与切换已保存账号
  const nextConnect = await post('/douyin/session/connect', { browser: 'chrome' });
  const cancelled = await post('/douyin/session/cancel', { id: nextConnect.body.candidate.id });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelledId, nextConnect.body.candidate.id);

  const switched = await post('/douyin/session/activate', { accountId: 'acct-2' });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.state, 'connected');
  assert.equal(switched.body.name, '二号矩阵');
  assert.equal(switched.body.activeAccountId, 'acct-2');
});
