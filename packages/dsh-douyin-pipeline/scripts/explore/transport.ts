const prefix = '/douyin-pipeline/api/explore';
export const workspaceBase = () => prefix;

// Only this packaged document can call the parent dashboard's scoped bridge.
export async function workspaceFetch(input: string, init: RequestInit = {}) {
  const url = new URL(input, location.href);
  if (url.protocol !== location.protocol || url.host !== location.host || !url.pathname.startsWith(prefix + '/v1/')) throw new Error('作品搜索请求地址无效。');
  const host = window.frameElement.exploreHost;
  // Upstream puts the connection handle in this header. Here it is only a view generation.
  const handle = new Headers(init.headers).get('Authorization');
  if (handle !== 'Bearer ' + host.session().workspaceKey) throw new Error('搜索会话已切换，请重新打开作品。');
  const account = url.searchParams.get('account');
  if (account && account !== host.session().accountId) throw new Error('当前抖音账号已切换，请重新打开作品。');
  if (account) url.searchParams.delete('account');
  const route = url.pathname.slice(prefix.length) + url.search;
  if (/^\/v1\/downloads\/[a-f0-9-]{36}\/file(?:\?index=\d+)?$/.test(route))
    return window.fetch(url, { signal: init.signal, credentials: 'same-origin', redirect: 'error' });
  const values = init.body ? JSON.parse(String(init.body)) : undefined;
  if (route.startsWith('/v1/video-analysis/') && values) { delete values.config; delete values.videoConfig; }
  const result = await host.request({ route, method: init.method || 'GET', values }, init.signal);
  return new Response(JSON.stringify(result.data), { status: result.status, headers: { 'Content-Type': 'application/json' } });
}
