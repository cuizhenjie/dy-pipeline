// 生图 Provider 最小抽象：配置来自 config.creator.providers.image 或环境变量。
// 默认兼容 OpenAI 风格 /images/generations（如火山方舟/即梦兼容接口），另提供离线 mock 便于测试。
import { deflateSync } from 'node:zlib';
import { crc32 } from './creatorArchive.mjs';

const MiB = 1024 ** 2;
const MAX_IMAGE_BYTES = 24 * MiB;
const fail = (message, status = 502, code = 'creator_provider_error') => Object.assign(new Error(message), { status, code });

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

// 生成一张合法的 8×8 纯色 PNG（mock provider / 离线测试用）。
function solidPng(size = 8) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    row[0] = 0;
    for (let x = 0; x < size; x++) {
      row[1 + x * 3] = 36 + x * 12;
      row[2 + x * 3] = 70 + y * 16;
      row[3 + x * 3] = 110;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function detect(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { extension: 'png', mime: 'image/png' };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { extension: 'jpg', mime: 'image/jpeg' };
  return null;
}

function settingsOf(config) {
  const source = config?.creator?.providers?.image ?? {};
  const env = process.env;
  const pick = (key, envKey) => source[key] ?? env[envKey];
  const baseUrl = String(pick('baseUrl', 'CREATOR_IMAGE_BASE_URL') ?? '').trim().replace(/\/+$/, '');
  const apiKey = String(pick('apiKey', 'CREATOR_IMAGE_API_KEY') ?? '').trim();
  const model = String(pick('model', 'CREATOR_IMAGE_MODEL') ?? '').trim();
  let provider = String(pick('provider', 'CREATOR_IMAGE_PROVIDER') ?? '').trim().toLowerCase();
  if (!provider && baseUrl && apiKey && model) provider = 'openai-compatible';
  if (!provider) provider = '';
  const priceRaw = pick('pricePerImage', 'CREATOR_IMAGE_PRICE');
  const price = priceRaw == null || priceRaw === '' ? null : Number(priceRaw);
  const currency = String(pick('currency', 'CREATOR_IMAGE_CURRENCY') ?? 'USD').trim().slice(0, 8) || 'USD';
  const size = String(pick('size', 'CREATOR_IMAGE_SIZE') ?? '1024x1536').trim();
  const timeoutMs = Number(pick('timeoutMs', 'CREATOR_IMAGE_TIMEOUT_MS')) || 120_000;
  return { provider, baseUrl, apiKey, model, price: Number.isFinite(price) && price >= 0 ? price : null, currency, size, timeoutMs };
}

function validBaseUrl(baseUrl) {
  try {
    const url = new URL(baseUrl);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function createProviderGateway(config = {}) {
  const settings = settingsOf(config);
  let reason = '';
  if (!settings.provider) reason = '尚未配置生图模型。请在 config.creator.providers.image 或环境变量中设置 provider。';
  else if (!['mock', 'openai-compatible'].includes(settings.provider)) reason = '生图 provider 仅支持 openai-compatible 或 mock。';
  else if (settings.provider === 'openai-compatible') {
    if (!settings.baseUrl || !validBaseUrl(settings.baseUrl)) reason = '生图服务地址必须为 https，或本机环回 http 地址。';
    else if (!settings.apiKey) reason = '缺少生图服务密钥。';
    else if (!settings.model) reason = '缺少生图模型名称。';
  }
  const available = !reason;

  function info() {
    return {
      provider: settings.provider || null,
      model: settings.provider === 'mock' ? 'mock' : settings.model || null,
      available,
      reason,
      pricePerImage: settings.price,
      currency: settings.currency,
      size: settings.size,
    };
  }

  function estimate(count = 1) {
    if (settings.price == null) return { known: false, total: null, currency: settings.currency };
    return { known: true, total: Math.round(settings.price * count * 10000) / 10000, currency: settings.currency };
  }

  async function download(url, signal) {
    let target;
    try { target = new URL(url); } catch { throw fail('生图结果地址无效。'); }
    if (target.username || target.password) throw fail('生图结果地址无效。');
    if (!(target.protocol === 'https:' || (target.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)))) {
      throw fail('生图结果地址不受支持。');
    }
    const response = await fetch(target, { redirect: 'error', signal });
    if (!response.ok) throw fail('下载生成图片失败。');
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > MAX_IMAGE_BYTES) throw fail('生成图片超过 24 MB。', 413);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) throw fail('生成图片超过 24 MB。', 413);
    return bytes;
  }

  async function generateImage({ prompt, signal } = {}) {
    if (!available) throw fail(reason || '生图模型不可用，请检查配置。', 409, 'provider_unavailable');
    if (typeof prompt !== 'string' || !prompt.trim()) throw fail('请填写画面提示词。');
    if (settings.provider === 'mock') {
      const bytes = solidPng();
      return { base64: bytes.toString('base64'), extension: 'png', mime: 'image/png' };
    }
    const timeout = AbortSignal.timeout(settings.timeoutMs);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response;
    try {
      response = await fetch(`${settings.baseUrl}/images/generations`, {
        method: 'POST',
        redirect: 'error',
        signal: combined,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.apiKey}` },
        body: JSON.stringify({ model: settings.model, prompt: prompt.trim(), n: 1, size: settings.size }),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error.name === 'TimeoutError') throw fail('生图请求超时，请稍后重试。', 504, 'provider_timeout');
      throw fail('无法连接生图服务，请检查网络与服务地址。');
    }
    let payload;
    try { payload = await response.json(); } catch { throw fail('生图服务返回了无效响应。'); }
    if (!response.ok) {
      const detail = typeof payload?.error?.message === 'string' ? payload.error.message.slice(0, 160) : '';
      throw fail('生图服务返回错误' + (detail ? '：' + detail : '。'), response.status >= 400 && response.status < 500 ? 422 : 502, 'provider_rejected');
    }
    const item = payload?.data?.[0];
    if (!item) throw fail('生图服务未返回图片。');
    let bytes;
    if (typeof item.b64_json === 'string' && item.b64_json) {
      if (item.b64_json.length > 4 * Math.ceil(MAX_IMAGE_BYTES / 3)) throw fail('生成图片超过 24 MB。', 413);
      bytes = Buffer.from(item.b64_json, 'base64');
      if (bytes.length > MAX_IMAGE_BYTES) throw fail('生成图片超过 24 MB。', 413);
    } else if (typeof item.url === 'string' && item.url) {
      try { bytes = await download(item.url, combined); }
      catch (error) {
        if (error.status) throw error;
        if (signal?.aborted) throw error;
        throw fail('下载生成图片失败，请重试。');
      }
    } else throw fail('生图服务未返回图片。');
    const kind = detect(bytes);
    if (!kind) throw fail('生图服务返回了不支持的图片格式（仅支持 PNG/JPEG）。', 422, 'provider_unsupported_image');
    return { base64: bytes.toString('base64'), ...kind };
  }

  return { info, estimate, generateImage };
}
