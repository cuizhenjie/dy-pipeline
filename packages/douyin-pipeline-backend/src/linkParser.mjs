const HOSTS = new Set(["douyin.com", "www.douyin.com", "v.douyin.com", "www.iesdouyin.com", "iesdouyin.com"]);
const ID = /^\d{5,30}$/u;
const MAX_REDIRECTS = 5;

function allowedUrl(value, base) {
  let url;
  try { url = new URL(value, base); } catch { return null; }
  if (!["https:", "http:"].includes(url.protocol) || !HOSTS.has(url.hostname.toLowerCase())) return null;
  if (url.username || url.password || url.port) return null;
  return url;
}

function extractId(url) {
  const pathMatch = url.pathname.match(/^\/(?:video|note|share\/video)\/(\d{5,30})\/?$/u);
  if (pathMatch) return pathMatch[1];
  for (const key of ["modal_id", "aweme_id", "item_id"]) {
    const value = url.searchParams.get(key);
    if (value && ID.test(value)) return value;
  }
  return null;
}

// Identify a pasted share locally, before scheduling a short-link network request.
export function identifyWorkLink(raw) {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) throw new Error('作品链接不能为空且必须为文字');
  if (ID.test(input)) return { id: input, url: 'https://www.douyin.com/video/' + input };
  const match = input.match(/https?:\/\/[^\s<>"']+/u);
  if (!match) throw new Error('未找到可识别的作品链接或 ID');
  const url = allowedUrl(match[0].replace(/[，。；！）)、]+$/u, ''));
  if (!url) throw new Error('仅支持抖音公开作品链接');
  return { id: extractId(url), url: url.href };
}

// Every redirect is checked before the next request, including short-link redirects.
async function resolveLink(entry, fetchImpl, beforeRequest, parentSignal) {
  let url = entry;
  const timeout = AbortSignal.timeout(15_000);
  const signal = parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const direct = extractId(url);
    if (direct) return direct;
    await beforeRequest?.();
    signal.throwIfAborted();
    const response = await fetchImpl(url.href, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      const next = location && allowedUrl(location, url);
      if (!next) throw new Error("短链重定向地址不在允许范围内");
      if (redirects === MAX_REDIRECTS) throw new Error("短链重定向次数超限");
      url = next;
      continue;
    }
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`链接响应 HTTP ${response.status}`);
    // An unavailable landing page can contain recommended works. Those links
    // are not evidence of the requested identity and must never be imported.
    throw new Error("短链未跳转至可确认的作品地址，可能已失效或受限；请提供完整作品链接");
  }
  throw new Error("链接解析失败");
}

export async function parseWorkLinks(inputs, { fetchImpl = fetch, beforeRequest, signal } = {}) {
  if (!Array.isArray(inputs)) throw new TypeError("links 必须为数组");
  const ids = new Map(); const errors = []; const entries = [];
  for (const [index, raw] of inputs.entries()) {
    const input = typeof raw === "string" ? raw.trim() : "";
    try {
      const identified = identifyWorkLink(input);
      const id = identified.id ?? await resolveLink(new URL(identified.url), fetchImpl, beforeRequest, signal);
      const duplicate = ids.has(id);
      if (!duplicate) ids.set(id, input);
      entries.push({ index, input, id, duplicate });
    } catch (error) {
      if (signal?.aborted || error.jobControl) throw error;
      const entry = { index, input, reason: error.message };
      errors.push(entry); entries.push(entry);
    }
  }
  return { ids, errors, entries };
}
