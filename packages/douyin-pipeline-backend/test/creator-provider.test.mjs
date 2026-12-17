import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProviderGateway } from '../src/creatorProviders.mjs';

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('provider 网关未配置时给出可读原因且不泄露密钥', () => {
  const gateway = createProviderGateway({});
  const info = gateway.info();
  assert.equal(info.available, false);
  assert.match(info.reason, /尚未配置生图模型/);
  assert.equal(JSON.stringify(info).includes('apiKey'), false);
  return assert.rejects(() => gateway.generateImage({ prompt: '桌面' }), { status: 409, code: 'provider_unavailable' });
});

test('provider 网关拒绝非环回的明文 http 与带凭据地址', () => {
  for (const baseUrl of ['http://example.com/v1', 'https://user:pass@api.example.com/v1', 'file:///tmp/x']) {
    const gateway = createProviderGateway({
      creator: { providers: { image: { provider: 'openai-compatible', baseUrl, apiKey: 'k', model: 'm' } } },
    });
    assert.equal(gateway.info().available, false);
    assert.match(gateway.info().reason, /服务地址/);
  }
});

test('OpenAI 兼容生图接口：请求格式正确、解析 b64_json、返回价格估算', async t => {
  const requests = [];
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000080000000808020000004b6d29dc', 'hex');
  const { server, baseUrl } = await listen((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, contentType: req.headers['content-type'], body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    });
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const gateway = createProviderGateway({
    creator: { providers: { image: { provider: 'openai-compatible', baseUrl, apiKey: 'secret-token', model: 'image-pro', pricePerImage: 0.25, currency: 'CNY', size: '1024x1536' } } },
  });
  const info = gateway.info();
  assert.equal(info.available, true);
  assert.equal(info.provider, 'openai-compatible');
  assert.equal(info.model, 'image-pro');
  assert.equal(JSON.stringify(info).includes('secret-token'), false);
  assert.deepEqual(gateway.estimate(3), { known: true, total: 0.75, currency: 'CNY' });
  const result = await gateway.generateImage({ prompt: ' 干净的桌面产品特写 ' });
  assert.equal(result.extension, 'png');
  assert.equal(result.mime, 'image/png');
  assert.equal(result.base64, png.toString('base64'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, '/images/generations');
  assert.equal(requests[0].auth, 'Bearer secret-token');
  assert.equal(requests[0].contentType, 'application/json');
  assert.deepEqual(requests[0].body, { model: 'image-pro', prompt: '干净的桌面产品特写', n: 1, size: '1024x1536' });
});

test('OpenAI 兼容生图接口：支持 url 结果并拒绝非图片与错误响应', async t => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000080000000808020000004b6d29dc', 'hex');
  let mode = 'url';
  const { server, baseUrl } = await listen((req, res) => {
    if (req.url === '/files/ok.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(png);
      return;
    }
    if (req.url === '/files/large.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(30 * 1024 * 1024) });
      res.end();
      return;
    }
    if (req.url === '/files/notimage') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('hello');
      return;
    }
    if (mode === 'error') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'quota exceeded' } }));
      return;
    }
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (mode === 'url') res.end(JSON.stringify({ data: [{ url: `${baseUrl}/files/ok.png` }] }));
      else if (mode === 'large') res.end(JSON.stringify({ data: [{ url: `${baseUrl}/files/large.png` }] }));
      else res.end(JSON.stringify({ data: [{ url: `${baseUrl}/files/notimage` }] }));
    });
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const gateway = createProviderGateway({
    creator: { providers: { image: { provider: 'openai-compatible', baseUrl, apiKey: 'k', model: 'm' } } },
  });
  assert.equal((await gateway.generateImage({ prompt: '桌面' })).base64, png.toString('base64'));
  mode = 'large';
  await assert.rejects(() => gateway.generateImage({ prompt: '桌面' }), { status: 413 });
  mode = 'notimage';
  await assert.rejects(() => gateway.generateImage({ prompt: '桌面' }), { status: 422, code: 'provider_unsupported_image' });
  mode = 'error';
  await assert.rejects(() => gateway.generateImage({ prompt: '桌面' }), { status: 422, code: 'provider_rejected' });
});

test('mock provider 生成合法 PNG 且价格为 0', async () => {
  const gateway = createProviderGateway({ creator: { providers: { image: { provider: 'mock' } } } });
  assert.equal(gateway.info().available, true);
  assert.equal(gateway.info().model, 'mock');
  const result = await gateway.generateImage({ prompt: '任意' });
  assert.equal(result.extension, 'png');
  const bytes = Buffer.from(result.base64, 'base64');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(bytes.readUInt32BE(16), 8);
  assert.equal(bytes.readUInt32BE(20), 8);
});
