// 爱猹收（watcha pay）运行时客户端：权益检查 + 额度消耗。
// 接入文档：https://pay.watcha.cn/agent.md（第 4 节 产品服务端接口）。
//
// 安全边界：
//   - 服务端 API Key 只从环境变量 AICHASHOU_API_KEY 读取，不写入源码/配置文件/日志。
//   - BASE_URL 仅允许文档固定的 https://pay.watcha.cn 与 https://watchapay.com，
//     防止配置被改成任意 URL 造成 SSRF 或凭据外送。
//   - 任何失败都失败关闭（不开放付费能力），错误信息可排查但不包含 Key。

const ALLOWED_HOSTS = new Set(['pay.watcha.cn', 'watchapay.com']);

export class PayError extends Error {
  constructor(message, status = 402, code = 'payment_error', extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

export function payConfig(config = {}, env = process.env) {
  const pay = config.pay ?? {};
  const enabled = pay.enabled === true;
  if (!enabled) return { enabled: false };
  const reason = [];
  let origin = 'https://pay.watcha.cn';
  try {
    const base = new URL(pay.baseUrl || origin);
    if (base.protocol !== 'https:' || !ALLOWED_HOSTS.has(base.hostname)) reason.push('pay.baseUrl 仅允许 https://pay.watcha.cn');
    else origin = base.origin;
  } catch { reason.push('pay.baseUrl 无法解析'); }
  if (!env.AICHASHOU_API_KEY) reason.push('缺少环境变量 AICHASHOU_API_KEY（服务端 Key，从控制台创建后注入，不写入文件）');
  if (!pay.entitlementId) reason.push('缺少 pay.entitlementId（商品对应的权益 ID）');
  if (reason.length) return { enabled: true, misconfigured: true, reason: reason.join('；'), baseUrl: origin, entitlementId: String(pay.entitlementId || ''), userId: String(pay.userId || 'owner'), failClosed: pay.failClosed !== false };
  return {
    enabled: true,
    baseUrl: origin,
    apiKey: env.AICHASHOU_API_KEY,
    entitlementId: String(pay.entitlementId),
    userId: String(pay.userId || 'owner'),
    quotaPerJob: Number.isInteger(pay.quotaPerJob) && pay.quotaPerJob > 0 ? pay.quotaPerJob : 1,
    billableTypes: Array.isArray(pay.billableTypes) && pay.billableTypes.length ? pay.billableTypes : ['keyword_search', 'link_import'],
    failClosed: pay.failClosed !== false,
  };
}

async function payRequest(cfg, path, body, idempotencyKey) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` };
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const response = await fetch(new URL(path, cfg.baseUrl), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(process.env.AICHASHOU_TIMEOUT || 20000)),
  });
  let payload = null;
  try { payload = await response.json(); } catch { /* 非 JSON 响应按未知处理 */ }
  if (!response.ok) {
    const err = payload?.error ?? {};
    const error = new Error(err.message || payload?.message || `爱猹收接口失败（HTTP ${response.status}）`);
    error.status = response.status;
    error.code = err.code || 'payment_http_error';
    error.payload = payload;
    throw error;
  }
  return payload;
}

/** 权益检查。返回归一化结果：{ access, type, purchaseUrl, remaining, raw } */
export async function checkAccess(cfg, userId = cfg.userId) {
  const payload = await payRequest(cfg, '/v1/entitlements/access', { entitlement_id: cfg.entitlementId, user_id: userId });
  const access = payload.access;
  const purchase = payload.purchase ?? {};
  return {
    access,
    type: payload.entitlement?.type ?? null,
    purchaseUrl: purchase.url ?? null,
    qrCodeUrl: purchase.qr_code_url ?? null,
    remaining: payload.entitlement?.remaining ?? null,
    reasonCode: payload.reason?.code ?? null,
    raw: payload,
  };
}

/** 额度消耗（仅额度权益）。返回 { consumed, remaining }；不足抛 PayError(code=insufficient_quota)。 */
export async function consumeQuota(cfg, { userId = cfg.userId, amount = 1, idempotencyKey }) {
  if (cfg.misconfigured) throw new PayError(`收费配置不完整：${cfg.reason}`, 402, 'payment_misconfigured');
  if (!Number.isInteger(amount) || amount < 1) throw new PayError('消耗数量必须是正整数', 400, 'invalid_amount');
  const payload = await payRequest(cfg, '/v1/entitlements/consume',
    { entitlement_id: cfg.entitlementId, user_id: userId, amount, idempotency_key: idempotencyKey }, idempotencyKey);
  if (payload.consumed === undefined) throw new PayError('消耗响应缺少 consumed 字段', 502, 'unexpected_response');
  return { consumed: payload.consumed, remaining: payload.entitlement?.remaining ?? null };
}

/**
 * 提交任务前的收费闸门。返回 null=放行；{ status, body }=拒绝（purchase_required /
 * payment_unavailable / misconfigured / fail_closed）。配置不完整时按失败关闭拦截，
 * 避免计费已启用却被免费放行。
 */
export async function submissionGate(cfg, userId = cfg.userId) {
  if (!cfg.enabled) return null;
  if (cfg.misconfigured) return { status: 402, body: { error: 'payment_misconfigured', message: `收费已启用但配置不完整：${cfg.reason}。已失败关闭。` } };
  if (!cfg.failClosed) return null;
  const check = await checkAccess(cfg, userId).catch(error => ({ access: 'unavailable', reasonCode: error.code, error }));
  if (check.access === 'granted') return null;
  if (check.access === 'purchase_required') {
    return { status: 402, body: { error: 'payment_required', message: '当前权益需要购买后使用。', purchase_url: check.purchaseUrl, qr_code_url: check.qrCodeUrl } };
  }
  const reason = check.reasonCode ? `（原因：${check.reasonCode}）` : '';
  return { status: 402, body: { error: 'payment_unavailable', message: `权益暂不可用${reason}，已失败关闭。` } };
}

/**
 * 任务终态结算：采集类任务按实际入库作品数消耗额度（幂等键=job:id，重试不重复扣）。
 * worksKept=0 不消耗。任何异常都转为返回值，不向采集流程抛错。
 */
export async function settleJob(cfg, { jobId, type, worksKept }) {
  if (!cfg.enabled) return { skipped: 'disabled' };
  if (cfg.misconfigured) return { skipped: 'misconfigured' };
  if (!cfg.billableTypes.includes(type)) return { skipped: 'non_billable_type' };
  const amount = Number(worksKept ?? 0);
  if (!Number.isInteger(amount) || amount < 1) return { skipped: 'nothing_kept' };
  try {
    const result = await consumeQuota(cfg, { userId: cfg.userId, amount, idempotencyKey: `job:${jobId}` });
    return { ok: true, consumed: result.consumed, remaining: result.remaining };
  } catch (error) {
    return { ok: false, error: error.code ?? 'payment_error', message: error.message };
  }
}

/** 绑定实例：供 main/server/runner 共用。misconfigured 时按失败关闭处理。 */
export function createPay(config, log = console) {
  const cfg = payConfig(config, process.env)
  if (cfg.enabled && cfg.misconfigured) log.warn(`[pay] 收费已启用但配置不完整，所有提交将失败关闭：${cfg.reason}`)
  return {
    get enabled() { return cfg.enabled },
    get misconfigured() { return cfg.enabled ? Boolean(cfg.misconfigured) : false },
    get userId() { return cfg.userId },
    status() {
      return { enabled: cfg.enabled, misconfigured: cfg.misconfigured ?? false, reason: cfg.reason ?? null,
        userId: cfg.enabled ? cfg.userId : null, configured: cfg.enabled ? Boolean(process.env.AICHASHOU_API_KEY) : false }
    },
    submissionGate: (userId) => submissionGate(cfg, userId),
    async onJobFinished(event) {
      const result = await settleJob(cfg, event)
      if (result.ok) log.log(`[pay] 任务 ${event.jobId} 已结算：消耗 ${result.consumed}，余额 ${result.remaining ?? '-'}`)
      else if (result.error) log.warn(`[pay] 任务 ${event.jobId} 结算失败：${result.error} ${result.message || ''}（幂等键 job:${event.jobId}，可安全重试）`)
      return result
    },
  }
}
