import test from 'node:test';
import assert from 'node:assert/strict';
import { ExploreWorkspaceBridge } from '../src/exploreWorkspace.mjs';

const id = 'a7063f08-a630-4488-ba1c-7bc7123c6ede';
function setup() {
  const calls = [];
  let account = { state: 'connected', name: '测试', accountId: 'account-a' };
  const session = { status: async () => account };
  const collector = {
    read: async body => ({ ...body, items: [], sessionId: body.sessionId || 'owned' }),
    closeSession: async ids => { calls.push({ close: ids }); },
    workspaceRequest: async (method, route, values, options) => {
      calls.push({ method, route, values, options });
      if (route === '/v1/downloads') return Response.json({ job: { id, streamKey: 'server-only-key' } });
      return Response.json({ ok: true });
    },
  };
  const config = { llm: { enabled: true, model: 'configured', baseUrl: 'https://configured.example', apiKey: 'test-server-key' } };
  const bridge = new ExploreWorkspaceBridge({ collector, session, config });
  const request = (route, values, method = 'POST') => bridge.request({ route, method, values, account: account.accountId });
  return { bridge, calls, collector, request, setAccount(value) { account = value; } };
}

test('原版探索只接受受支持的读操作和本工作台的分页、评论、清理会话', async () => {
  const f = setup();
  await assert.rejects(f.request('/v1/pairing-code', {}, 'GET'), { code: 'invalid_explore_request' });
  await assert.rejects(f.request('/v1/browser/sources', {}, 'GET'), { code: 'invalid_explore_request' });
  await assert.rejects(f.request('/v1/explore/read', { kind: 'feed' }), { code: 'invalid_explore_request' });
  await assert.rejects(f.request('/v1/creator/read', { requests: [{ key:'dashboard' }] }), { code: 'invalid_explore_request' });
  await assert.rejects(f.request('/v1/explore/read', { kind:'users', sessionId:'foreign' }), { code: 'explore_resource_expired' });
  const first = await f.request('/v1/explore/read', { kind:'users', query:'测试' });
  await f.request('/v1/explore/read', { kind:'users', query:'测试', sessionId:first.sessionId });
  await f.request('/v1/explore/close', { sessionIds:[first.sessionId, 'foreign'] });
  assert.deepEqual(f.calls, [{ close:['owned'] }]);
  await assert.rejects(f.request('/v1/explore/interact', { action:'follow',sessionId:'owned' }), { code: 'explore_resource_expired' });
});

test('搜索媒体限当前账号创建的任务，播放密钥仅由服务端持有', async () => {
  const f = setup();
  await assert.rejects(f.request('/v1/downloads', { url:'https://bad.example/video/12345' }), { code:'invalid_explore_request' });
  await assert.rejects(f.request('/v1/downloads/' + id, {}, 'GET'), {code:'explore_resource_expired'});
  const job = await f.request('/v1/downloads', { url:'https://www.douyin.com/video/12345', playback:true });
  assert.equal(job.job.streamKey,'local');
  await f.bridge.media(id, 'stream', new URLSearchParams('key=local'), { range:'bytes=0-100' });
  assert.equal(f.calls.at(-1).route, '/v1/downloads/' + id + '/stream?key=server-only-key');
  assert.equal(f.calls.at(-1).options.range,'bytes=0-100');
  f.setAccount({state:'connected', accountId:'account-b'});
  await assert.rejects(f.bridge.media(id, 'stream', new URLSearchParams('key=local')), {code:'explore_resource_expired'});
  f.setAccount({state:'disconnected', signedOut:true});
  await assert.rejects(f.request('/v1/creator/read',{requests:[{key:'index_hot_topic'}]}), {code:'douyin_signed_out'});
});

test('解析绑定当前账号和配置的模型，拒绝页面指定的地址、模型和密钥', async () => {
  const f = setup();
  await f.request('/v1/video-analysis/12345', { kind:'notes',engine:'qwen',withFrames:true,config:{ baseUrl:'https://bad.example',apiKey:'bad',model:'bad' } });
  assert.equal(f.calls[0].route,'/v1/video-analysis/12345?account=account-a');
  assert.equal(f.calls[0].values.config.baseUrl,'https://configured.example');
  assert.equal(f.calls[0].values.config.apiKey,'test-server-key');
  await f.request('/v1/video-analysis/12345', { kind:'transcript',engine:'qwen',withFrames:false });
  assert.equal(f.calls[1].values.config, undefined);
});

test('取消首屏读取时释放迟到的新会话', async () => {
  const f = setup();
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  f.collector.read = async () => { started.resolve();return finish.promise; };
  const controller = new AbortController();
  const read = f.bridge.request({ route:'/v1/explore/read', method:'POST', values:{kind:'videos',query:'测试'} }, controller.signal);
  await started.promise; controller.abort();
  finish.resolve({ kind:'videos',sessionId:'inflight',items:[] });
  await assert.rejects(read, {code:'explore_resource_expired'});
  assert.deepEqual(f.calls,[{close:['inflight']}]);
});

function holdOneRead(collector) {
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  const read = collector.read;
  collector.read = () => {
    collector.read = read;
    entered.resolve();
    return response.promise;
  };
  return { entered: entered.promise, finish: response.resolve };
}

test('同账号取消加载更多后，保留当前列表的会话以便重试', async () => {
  const f = setup();
  const route = '/v1/explore/read';
  const values = { kind:'videos', query:'露营' };
  const first = await f.request(route, values);
  const next = { ...values, sessionId:first.sessionId };
  const gate = holdOneRead(f.collector);
  const cancel = new AbortController();
  const late = f.bridge.request({ route, method:'POST', values:next }, cancel.signal);
  await gate.entered;
  cancel.abort();
  gate.finish(first);
  await assert.rejects(late, {code:'explore_resource_expired'});
  assert.deepEqual(f.calls, []);
  assert.equal((await f.request(route,next)).sessionId, first.sessionId);
});

test('切换账号或显式关闭旧搜索后，迟到分页不能重新登记旧会话', async t => {
  for (const reason of ['切换账号','开始新搜索']) await t.test(reason, async () => {
    const f = setup();
    const route = '/v1/explore/read';
    const values = { kind:'videos', query:'露营' };
    f.collector.read = async body => ({ ...body, sessionId:body.sessionId || (body.query === '露营' ? 'old' : 'new'), items:[] });
    const first = await f.request(route,values);
    const gate = holdOneRead(f.collector);
    const late = f.request(route, { ...values, sessionId:first.sessionId });
    await gate.entered;
    if (reason === '切换账号') f.setAccount({ state:'connected', accountId:'account-b' });
    else await f.request('/v1/explore/close', { sessionIds:[first.sessionId] });
    const second = await f.request(route, { kind:'videos', query:'徒步' });
    gate.finish(first);
    await assert.rejects(late, {code:'explore_resource_expired'});
    await assert.rejects(f.request(route,{ ...values, sessionId:first.sessionId }), {code:'explore_resource_expired'});
    assert.ok(f.calls.some(call => call.close?.includes(first.sessionId)));
    assert.ok(f.calls.every(call => !call.close?.includes(second.sessionId)));
    assert.equal((await f.request(route,{ kind:'videos',query:'徒步',sessionId:second.sessionId })).sessionId,second.sessionId);
  });
});

test('搜索结果报告已读取的累计作品数和保留数，不泄露被过滤的内容', async () => {
  const f = setup();
  const read = items => {
    f.collector.read = async body => ({ ...body, sessionId:'snapshot', items });
    return f.request('/v1/explore/read', { kind:'videos', query:'露营' });
  };
  assert.deepEqual((await read([])).relevance, { sourceCount:0, keptCount:0 });
  const offTopic = { title:'与关键词无关' };
  const matching = { title:'露营准备清单' };
  const hidden = await read([offTopic]);
  assert.deepEqual(hidden.relevance, { sourceCount:1, keptCount:0 });
  assert.deepEqual(hidden.items, []);
  assert.deepEqual((await read([matching])).relevance, { sourceCount:1, keptCount:1 });
  const mixed = await read([offTopic, matching]);
  assert.deepEqual(mixed.relevance, { sourceCount:2, keptCount:1 });
  assert.deepEqual(mixed.items, [matching]);
});

test('账号授权结束立即撤销活动媒体请求，同时只关闭原工作台持有的搜索会话', async () => {
  const f = setup();
  const cleanup = [];
  f.collector.releaseWorkspaceSessions = async ids => { cleanup.push(...ids); };
  await f.request('/v1/explore/read', { kind:'videos', query:'示例' });
  await f.request('/v1/downloads', { url:'https://www.douyin.com/video/12345', playback:true });
  await f.bridge.media(id, 'stream', new URLSearchParams('key=local'));
  const signal = f.calls.at(-1).options.signal;
  assert.equal(signal.aborted, false);
  f.bridge.reset({ release:true });
  assert.equal(signal.aborted, true);
  assert.deepEqual(cleanup, ['owned']);
  await assert.rejects(f.bridge.media(id, 'stream', new URLSearchParams('key=local')), {code:'explore_resource_expired'});
});

test('归档只能打开本账号已完成下载的原文件，分轨的顺序、当前账号与取消信号保留', async () => {
  const f = setup();
  let status='running';
  const sourceUrl='https://www.douyin.com/video/12345';
  const names=['画面.mp4','音频.m4a'];
  f.collector.workspaceRequest = async(method,route,body) => {
    if (route.includes('/file?index=')) return new Response(route.split('=').at(-1));
    return Response.json({job:{id,sourceUrl,status,mode:'split',fileName:names[0],fileNames:names}});
  };
  await f.request('/v1/downloads',{url:sourceUrl,mode:'split',quality:'720p',keepExplore:true});
  await assert.rejects(f.bridge.provideDownload(id),{code:'explore_download_unavailable'});
  status='complete';
  await f.request('/v1/downloads/'+id,undefined,'GET');
  const archive=await f.bridge.provideDownload(id);
  assert.equal(archive.owner,'account-a');
  assert.equal(archive.sourceUrl,sourceUrl);
  assert.deepEqual(archive.fileNames,names);
  assert.equal(await (await archive.openFile(1)).text(),'1');
  await assert.rejects(archive.openFile(2),{code:'invalid_explore_request'});
  f.setAccount({state:'connected',accountId:'account-b'});
  await assert.rejects(archive.openFile(0),{code:'explore_resource_expired'});
  assert.equal(archive.signal.aborted,true);
  await assert.rejects(f.bridge.provideDownload(id),{code:'explore_resource_expired'});
});
