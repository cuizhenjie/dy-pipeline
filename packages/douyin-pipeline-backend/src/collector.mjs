// Read-only adapter for DDR's local collector. Pagination results always carry
// their stop reason; an exhausted budget is never reported as a complete crawl.
// DDR can surface a direct API error or its browser-import wrapper. All of these
// require explicit operator action/cooldown; continuing another job is unsafe.
// session_expired is deliberately excluded: it refers to an explore pagination
// session, not necessarily the account login. collector_busy is also transient.
export const BLOCKING_CODES = new Set([
  "verification_required", "login_required", "not_paired",
  "session_rejected", "rate_limited", "browser_reconnect_required", "browser_import_failed",
  "direct_session_missing", "account_mismatch", "videos_read_disabled", "douyin_signed_out",
]);

export class CollectorError extends Error {
  constructor(code, message, status) { super(message ?? code); this.code = code; this.status = status; }
}

const offline = () => new CollectorError("collector_unavailable", "无法连接本机采集助手，请启动采集器并核对地址后重试。", 503);
async function contact(url, init) {
  try { return await fetch(url, { ...init, redirect: "error" }); }
  catch (error) {
    if (error.name === "TimeoutError") throw new CollectorError("collector_timeout", "采集器响应超时，请稍后重试。", 504);
    throw offline();
  }
}

export const isDdrHealth = body => body?.ok === true && body.version === 1;

// Only adopt the standard desktop port when both parts of the local DDR protocol match.
export async function isDesktopCollector(baseUrl) {
  try {
    const get = route => fetch(new URL(route, baseUrl), { redirect: "error", signal: AbortSignal.timeout(1500) });
    const health = await get("/v1/health");
    const json = await health.json();
    if (!health.ok || !isDdrHealth(json)) return false;
    const status = await get("/v1/status");
    return status.status === 401 && (await status.json())?.error === "not_paired";
  } catch { return false; }
}

export class CollectorClient {
  constructor(cfg) {
    this.cfg = cfg;
    this.queue = Promise.resolve();
    this.lastCallAt = 0;
    this.pairToken = null;
    this.readGuard = null;
    this.endpointOverride = null;
  }

  setReadGuard(guard) { this.readGuard = guard; }
  get selectedUrl() { return this.endpointOverride ?? this.cfg.baseUrl; }
  selectEndpoint(url) {
    if (this.selectedUrl === url) return;
    this.endpointOverride = url === this.cfg.baseUrl ? null : url;
    this.pairToken = null;
  }
  #checkRead(options) { this.readGuard?.(options); }

  async #serial(task) {
    const run = this.queue.catch(() => {}).then(async () => {
      const gap = (this.cfg.requestDelayMs ?? 800) - (Date.now() - this.lastCallAt);
      if (gap > 0) await new Promise((resolve) => setTimeout(resolve, gap));
      this.lastCallAt = Date.now();
      return task();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async #ensurePair() {
    if (this.pairToken) return;
    this.#checkRead();
    const response = await contact(new URL("/v1/pairing-code", this.selectedUrl), { signal: AbortSignal.timeout(10_000) });
    const challenge = await response.json();
    if (!response.ok || !challenge.code) throw new CollectorError(challenge.error ?? "pair_failed", "本地采集器配对失败", response.status);
    this.#checkRead();
    const paired = await contact(new URL("/v1/pair", this.selectedUrl), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: challenge.code }), signal: AbortSignal.timeout(10_000),
    });
    const payload = await paired.json();
    if (!paired.ok || !payload.token) throw new CollectorError(payload.error ?? "pair_failed", "本地采集器配对失败", paired.status);
    this.pairToken = payload.token;
  }

  // The collector keeps pairing sessions in memory only, so a collector
  // restart invalidates every token the client still holds. Re-pairing is a
  // local operation that needs no operator, so a rejected token is recoverable
  // here instead of failing the job and pausing the whole queue.
  async #recoverPairing() {
    this.pairToken = null;
    try { await this.#ensurePair(); }
    catch (error) {
      if (error.jobControl || error.blocking) throw error;
      // A collector that answers but refuses to pair is the operator's case.
      // A collector that is simply unreachable keeps its own failure shape.
      if (error instanceof CollectorError && error.status < 500) throw new CollectorError("not_paired", "采集器需要重新配对", error.status ?? 401);
      throw error;
    }
  }

  async #decode(response) {
    try { return await response.json(); }
    catch { throw new CollectorError("schema_changed", "采集器未返回有效 JSON", response.status); }
  }

  async #authed(method, route, body, timeoutMs, { range, signal } = {}) {
    this.#checkRead();
    await this.#ensurePair();
    this.#checkRead();
    return contact(new URL(route, this.selectedUrl), {
      method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.pairToken}`, ...(range ? { Range: range } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  }

  // The server validates the finite set of ExploreWorkspace operations before calling here.
  async workspaceRequest(method, route, body, options) {
    if (!/^\/v1\/(?:explore\/(?:react|seen|interact)|creator\/read|video-analysis\/\d{5,30}(?:\?account=[\w-]+)?|downloads(?:\/[a-f0-9-]{36}(?:\/(?:stream|file)(?:\?[A-Za-z0-9_=%&.-]+)?)?)?)$/.test(route))
      throw new CollectorError("invalid_explore_request", "作品搜索接口无效。", 400);
    let response = await this.#authed(method, route, body, 180_000, options);
    if (response.status === 401 && (await response.clone().json().catch(() => null))?.error === "not_paired") {
      await response.body?.cancel();
      await this.#recoverPairing();
      response = await this.#authed(method, route, body, 180_000, options);
    }
    return response;
  }

  async read(body) {
    return this.#serial(async () => {
      let response = await this.#authed("POST", "/v1/explore/read", body, 120_000);
      let payload = await this.#decode(response);
      if (payload?.error === "not_paired") {
        // A rejected token is recoverable: re-pair once and replay the very
        // same read. Only a second rejection means pairing is genuinely broken
        // and the operator has to look at the collector.
        await this.#recoverPairing();
        response = await this.#authed("POST", "/v1/explore/read", body, 120_000);
        payload = await this.#decode(response);
        if (payload?.error === "not_paired") this.pairToken = null;
      }
      if (!response.ok || payload?.error) {
        throw new CollectorError(payload?.error ?? "explore_failed", payload?.message ?? `HTTP ${response.status}`, response.status);
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new CollectorError("schema_changed", "采集器响应结构异常");
      return payload;
    });
  }

  async releaseWorkspaceSessions(ids) {
    // Logout revokes the token immediately. Issue only this cleanup request before it does.
    if (!this.pairToken || !ids.length) return;
    this.#checkRead({ cleanup: true });
    const response = await contact(new URL('/v1/explore/close', this.selectedUrl), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.pairToken },
      body: JSON.stringify({ sessionIds: ids }), signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
  }

  async closeSession(sessionIds) {
    if (!sessionIds?.length || !this.pairToken) return;
    return this.#serial(async () => {
      // Cleanup must never initiate pairing after not_paired, or resume a paused
      // collector. The provider will expire any session we cannot safely close.
      if (!this.pairToken) return;
      try { this.#checkRead({ cleanup: true }); } catch { return { deferred: true }; }
      const response = await contact(new URL("/v1/explore/close", this.selectedUrl), {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.pairToken}` },
        body: JSON.stringify({ sessionIds }), signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new CollectorError("session_cleanup_failed", "采集会话关闭失败", response.status);
    });
  }

  async health() {
    const response = await contact(new URL("/v1/health", this.selectedUrl), { signal: AbortSignal.timeout(3000) });
    const result = await response.json().catch(() => null);
    if (!response.ok || !isDdrHealth(result)) throw new CollectorError("collector_wrong_service", "配置的地址未返回采集助手健康状态，请检查采集器端口。", 503);
    return result;
  }

  async accountStatus() {
    return this.#serial(async () => {
      let response = await this.#authed("GET", "/v1/status", undefined, 5000);
      let payload = await this.#decode(response);
      if (response.status === 401 && payload?.error === "not_paired") {
        await this.#recoverPairing();
        response = await this.#authed("GET", "/v1/status", undefined, 5000);
        payload = await this.#decode(response);
      }
      if (!response.ok) throw new CollectorError(payload?.error ?? "collector_status_failed", "采集器账号状态读取失败。", response.status);
      if (typeof payload?.browserSource?.credentials !== "string") throw new CollectorError("collector_status_invalid", "请升级到支持账号状态的采集助手。", 502);
      const active = payload.browserSource.credentials === "ready";
      if (!active) return { state: "disconnected", message: "请在采集助手中登录抖音。" };
      if (payload.readPermissions?.videos === false) return { state: "disconnected", message: "请在采集助手的账号设置中授权读取视频。" };
      const id = payload.account?.id;
      return { state: "connected", name: String(payload.account?.nickname || "").slice(0, 100), ...(typeof id === "string" && /^[\w-]{1,128}$/.test(id) ? { accountId: id } : {}) };
    });
  }

  async #authedJson(method, route, body, timeoutMs, fallbackError, fallbackMessage, signal) {
    let response = await this.#authed(method, route, body, timeoutMs, { signal });
    let payload = await this.#decode(response);
    if (response.status === 401 && payload?.error === "not_paired") {
      await this.#recoverPairing();
      response = await this.#authed(method, route, body, timeoutMs, { signal });
      payload = await this.#decode(response);
    }
    if (!response.ok || payload?.error) {
      throw new CollectorError(payload?.error ?? fallbackError, payload?.message ?? fallbackMessage, response.status);
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new CollectorError("schema_changed", "采集器响应结构异常", 502);
    }
    return payload;
  }

  async readLivingSnapshot({ signal } = {}) {
    const status = await this.#authedJson("GET", "/v1/status", undefined, 10_000, "collector_status_failed", "采集器账号状态读取失败。", signal);
    const snapshot = await this.#authedJson("GET", "/v1/records", undefined, 120_000, "living_report_failed", "采集器记录读取失败。", signal);
    return { status, snapshot };
  }

  async syncLivingRecords({ mode = "direct", types, signal } = {}) {
    const routes = { direct: "/v1/experimental/records-direct", full: "/v1/sync", stop: "/v1/sync/stop" };
    const route = routes[mode];
    if (!route) throw new CollectorError("invalid_sync_mode", "不支持的读取模式。", 400);
    let payloadBody;
    if (mode !== "stop" && types !== undefined) {
      const allowed = new Set(["watch_history", "liked_videos", "favorite_videos"]);
      if (!Array.isArray(types) || !types.length || types.some((item) => !allowed.has(item))) {
        throw new CollectorError("invalid_sync_types", "读取分类无效。", 400);
      }
      payloadBody = { types: [...new Set(types)] };
    }
    return this.#authedJson("POST", route, payloadBody, 30_000, "living_sync_failed", "触发采集器读取失败。", signal);
  }

  static #checkAccountId(accountId) {
    if (accountId === undefined || accountId === null || accountId === "") return null;
    const text = String(accountId);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(text)) throw new CollectorError("invalid_account_id", "账号编号无效。", 400);
    return text;
  }

  static #checkCandidateId(id) {
    const text = String(id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(text)) throw new CollectorError("browser_candidate_invalid", "授权确认编号无效，请重新授权。", 400);
    return text;
  }

  async browserSources({ signal } = {}) {
    return this.#authedJson("GET", "/v1/browser/sources", undefined, 10_000, "browser_sources_failed", "读取采集助手登录方式失败。", signal);
  }

  async listAccounts({ signal } = {}) {
    return this.#authedJson("GET", "/v1/accounts", undefined, 10_000, "accounts_list_failed", "读取采集助手账号列表失败。", signal);
  }

  async activateAccount(accountId, { signal } = {}) {
    const id = CollectorClient.#checkAccountId(accountId);
    if (!id) throw new CollectorError("invalid_account_id", "请选择有效的采集助手账号。", 400);
    return this.#authedJson("POST", `/v1/accounts/${encodeURIComponent(id)}/activate`, {}, 60_000, "account_activate_failed", "切换采集助手账号失败。", signal);
  }

  async connectBrowserLogin({ browser, fresh = false, accountId, signal } = {}) {
    const source = String(browser ?? "").trim();
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(source)) throw new CollectorError("browser_unsupported", "请选择有效的抖音登录方式。", 400);
    const id = CollectorClient.#checkAccountId(accountId);
    const route = id ? `/v1/browser/connect?account=${encodeURIComponent(id)}` : "/v1/browser/connect";
    return this.#authedJson("POST", route, { browser: source, ...(fresh ? { fresh: true } : {}) }, 420_000, "browser_connection_failed", "抖音登录连接未完成，请重试。", signal);
  }

  async loginQrCode({ signal } = {}) {
    return this.#authedJson("GET", "/v1/browser/login-qrcode", undefined, 5_000, "qrcode_read_failed", "读取抖音登录二维码失败。", signal);
  }

  async browserVerification({ signal } = {}) {
    return this.#authedJson("GET", "/v1/browser/verification", undefined, 5_000, "verification_read_failed", "读取抖音验证状态失败。", signal);
  }

  async submitBrowserVerification({ action, code = "" }, { signal } = {}) {
    if (!["choose", "send", "submit"].includes(action)) throw new CollectorError("verification_invalid", "验证操作无效。", 400);
    const digits = String(code ?? "");
    if (action === "submit" && !/^\d{4,8}$/.test(digits)) throw new CollectorError("verification_invalid", "验证码要填 4 到 8 位数字。", 400);
    return this.#authedJson("POST", "/v1/browser/verification", { action, code: digits }, 10_000, "verification_submit_failed", "提交验证码失败。", signal);
  }

  async showLoginWindow({ signal } = {}) {
    return this.#authedJson("POST", "/v1/browser/login-window", {}, 5_000, "login_window_unavailable", "无法打开抖音验证窗口。", signal);
  }

  async confirmBrowserLogin({ id, readPermissions, adopt = false, accountId }, { signal } = {}) {
    const candidateId = CollectorClient.#checkCandidateId(id);
    const perms = { videos: Boolean(readPermissions?.videos), chat: Boolean(readPermissions?.chat) };
    if (!perms.videos && !perms.chat) throw new CollectorError("invalid_read_permissions", "请至少选择一项读取权限。", 400);
    const targetAccount = CollectorClient.#checkAccountId(accountId);
    const route = targetAccount ? `/v1/browser/confirm?account=${encodeURIComponent(targetAccount)}` : "/v1/browser/confirm";
    return this.#authedJson("POST", route, { id: candidateId, readPermissions: perms, ...(adopt ? { adopt: true } : {}) }, 300_000, "browser_confirm_failed", "保存授权凭据到采集助手失败。", signal);
  }

  async cancelBrowserPending(id, { signal } = {}) {
    const candidateId = CollectorClient.#checkCandidateId(id);
    return this.#authedJson("DELETE", "/v1/browser/pending", { id: candidateId }, 10_000, "browser_cancel_failed", "取消授权失败。", signal);
  }

  static pureId(id) {
    const text = String(id ?? "");
    const result = text.startsWith("explore:") ? text.slice(8) : text;
    if (!/^\d{5,30}$/u.test(result)) throw new CollectorError("invalid_work_id", "作品 ID 格式不正确", 400);
    return result;
  }

  async #pages(request, maxPages, kind, initialSessionId = null) {
    if (!Number.isInteger(maxPages) || maxPages < 1) throw new CollectorError("invalid_budget", "分页上限必须是正整数", 400);
    const seen = new Map(); const flags = new Set();
    let sessionId = initialSessionId, pages = 0, complete = false, blocked = null, errorCode = null, control = null;
    for (let page = 0; page < maxPages; page += 1) {
      let result;
      try {
        this.#checkRead();
        result = await this.read({ ...request, ...(sessionId ? { sessionId } : {}) });
      } catch (error) {
        if (error.jobControl) { control = error.code; break; }
        errorCode = error.code ?? "request_failed";
        if (BLOCKING_CODES.has(errorCode) || error.blocking === true || (pages && errorCode === "collector_unavailable")) blocked = errorCode;
        if (!pages && !blocked) throw error;
        flags.add(`${kind}_${errorCode}`);
        break;
      }
      sessionId = result.sessionId ?? sessionId;
      if (!Array.isArray(result.items)) {
        errorCode = "schema_changed"; flags.add(`${kind}_schema_changed`); break;
      }
      pages += 1;
      for (const item of result.items) {
        if (!item || typeof item !== "object") { flags.add(`${kind}_invalid_item`); continue; }
        // Keep ID-less comments for the storage adapter to assign a marked local identity.
        const key = item.id ? String(item.id) : `missing:${JSON.stringify(item)}`;
        if (!item.id) flags.add(`${kind}_missing_id`);
        seen.set(key, item);
      }
      try { this.#checkRead(); }
      catch (error) {
        if (error.jobControl) { control = error.code; break; }
        errorCode = error.code ?? "collection_paused";
        blocked = errorCode; flags.add(`${kind}_${errorCode}`); break;
      }
      if (result.limited === true) flags.add(`${kind}_upstream_limited`);
      if (result.offTopic === true) { flags.add("search_off_topic_stop"); break; }
      if (result.hasMore === false) { complete = true; break; }
      if (result.hasMore !== true) { flags.add(`${kind}_pagination_unknown`); break; }
      if (page === maxPages - 1) flags.add(`${kind}_page_budget_exhausted`);
    }
    return { items: [...seen.values()], sessionId, pages, complete: complete && !flags.size && !control,
      flags: [...flags], truncated: flags.size > 0 || Boolean(control), blocked, errorCode, control };
  }

  async searchVideos(keyword, { maxPages = this.cfg.searchMaxPages } = {}) {
    const result = await this.#pages({ kind: "videos", query: keyword }, maxPages, "search");
    try { if (!result.blocked) await this.closeSession(result.sessionId ? [result.sessionId] : []); }
    catch { result.flags.push("search_session_cleanup_failed"); result.truncated = true; result.complete = false; }
    return { ...result, offTopic: result.flags.includes("search_off_topic_stop") };
  }

  async getDetail(id) {
    const result = await this.read({ kind: "detail", id: CollectorClient.pureId(id) });
    try {
      if (!result.video) throw new CollectorError("detail_empty", "作品已删除、不可见或未返回详情");
      return result.video;
    } finally {
      try { await this.closeSession(result.sessionId ? [result.sessionId] : []); }
      catch (error) { if (result.video) result.video.collectionFlags = ["detail_session_cleanup_failed"]; }
    }
  }

  async collectComments(id, { maxPages = this.cfg.commentsMaxPages } = {}) {
    const result = await this.#pages({ kind: "comments", id: CollectorClient.pureId(id) }, maxPages, "comments");
    // Caller keeps the session alive until all reply threads have been read.
    return { ...result, comments: result.items };
  }

  async collectReplies(sessionId, id, commentId, { maxPages = this.cfg.repliesMaxPagesPerComment } = {}) {
    if (!sessionId) throw new CollectorError("session_expired", "回复采集缺少有效评论会话");
    const result = await this.#pages({ kind: "replies", id: CollectorClient.pureId(id), commentId: String(commentId) }, maxPages, "replies", sessionId);
    return { ...result, replies: result.items };
  }
}
