import { appendFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { CollectorClient, CollectorError, BLOCKING_CODES } from "./collector.mjs";
import { parseWorkLinks } from "./linkParser.mjs";
import { passesSearchFilter, detailFilter } from "./filters.mjs";

function resultState(saved = {}) {
  return { version: 1, failures: [], worksFound: 0, worksKept: 0, commentsCollected: 0, targets: null, options: null,
    discoveryIndex: 0, discovered: [], workFlags: {}, replyDone: {}, ...saved,
    flags: new Set(saved.flags), doneIds: new Set(saved.doneIds), keptIds: new Set(saved.keptIds), blocked: null };
}

// A keyword search freezes its discovered targets the first time it reaches
// the collection stage. A search blocked before it discovered anything freezes
// an empty set, which carries no information and is indistinguishable from
// "discovery never ran". A resumed job must search again instead of
// collecting from that empty list.
function staleEmptyTargets(state) {
  return state.targets !== null && state.targets.length === 0;
}
function finalStatus(state) {
  if (state.blocked) return "blocked";
  if (state.failures.length && state.worksKept === 0) return "failed";
  return state.flags.size || state.failures.length ? "partial" : "success";
}
function addFlags(state, values) { for (const flag of values ?? []) state.flags.add(flag); }
const controlError = code => Object.assign(new CollectorError(code, '任务正在安全停止', 409), { jobControl: true });

// A single worker owns collection. A blocked provider pauses the whole queue;
// explicit resume clears the gate, while old jobs remain available for review/retry.
export class Runner {
  constructor({ db, collector, config, bitableSync = null, pay = null, log = console, now = Date.now }) {
    Object.assign(this, { db, collector, config, bitableSync, pay, log, now });
    this.mutex = Promise.resolve();
    this.scheduled = new Set();
    this.activeJobId = null;
    this.failedStates = new WeakSet();
    this.blockedReason = db.getCollectionPause();
    this.collector.setReadGuard?.(options => this.#assertReady(options));
    this.rawRoot = path.join(config.dataDir, "raw");
    mkdirSync(this.rawRoot, { recursive: true });
  }

  status() {
    const reason = this.db.isDouyinSignedOut() ? 'douyin_signed_out' : this.blockedReason;
    return { paused: Boolean(reason), reason };
  }
  #assertReady({ cleanup = false } = {}) {
    if (!cleanup && this.db.isDouyinSignedOut()) throw new CollectorError('douyin_signed_out', '工作台已退出抖音，请重新登录。', 409);
    if (!cleanup && this.activeJobId) {
      const status = this.db.getJob(this.activeJobId)?.status;
      if (status === 'pausing') throw controlError('job_paused');
      if (status === 'terminating') throw controlError('job_terminated');
    }
    if (this.blockedReason === 'shutdown') { if (cleanup) return; throw controlError('process_shutdown'); }
    if (this.blockedReason) throw Object.assign(new CollectorError(this.blockedReason, "采集已暂停，请检查后显式恢复", 409), { blocking: true });
  }
  #checkpoint(jobId, state) {
    if (this.failedStates.has(state)) throw Object.assign(new Error('checkpoint_failed'), { checkpointFailure: true });
    try { this.db.saveJobCheckpoint(jobId, { ...state, blocked: undefined, flags: [...state.flags], doneIds: [...state.doneIds], keptIds: [...state.keptIds] }); }
    catch (cause) { this.failedStates.add(state); cause.checkpointFailure = true; throw cause; }
  }
  #persist(state, mutation) {
    try { return this.db.transaction(mutation); }
    catch (cause) {
      // A successful UPDATE inside the callback is not a successful COMMIT.
      // Do not let finally or another target persist memory from a rolled-back transaction.
      this.failedStates.add(state); cause.checkpointFailure = true; throw cause;
    }
  }
  #initial(jobId) {
    const budgets = Object.fromEntries(['searchMaxPages', 'commentsMaxPages', 'repliesMaxPagesPerComment', 'maxCommentsWithReplies', 'maxWorksPerKeyword']
      .filter(key => this.config.collector[key] !== undefined).map(key => [key, this.config.collector[key]]));
    this.#checkpoint(jobId, resultState({ filters: structuredClone(this.config.filters), budgets }));
  }
  control(id, action) {
    const job = this.db.getJob(id);
    if (!job) throw new CollectorError('job_not_found', '任务不存在', 404);
    if ((action === 'pause' && ['paused', 'pausing'].includes(job.status)) ||
        (action === 'terminate' && ['terminated', 'terminating'].includes(job.status))) return job;
    const allowed = { pause: ['queued', 'running'], resume: ['paused', 'interrupted', 'blocked'],
      terminate: ['queued', 'running', 'pausing', 'paused', 'interrupted', 'blocked'] };
    if (!allowed[action]?.includes(job.status)) throw new CollectorError('invalid_job_state', '当前状态不允许此操作', 409);
    if (action === 'resume') {
      if (this.db.isDouyinSignedOut()) throw new CollectorError('douyin_signed_out', '工作台已退出抖音，请重新登录。', 409);
      if (this.blockedReason) throw new CollectorError('global_collection_paused', '请先处理平台登录或验证问题并解除全局暂停', 409);
      if (job.checkpoint?.version !== 1 || !job.params) throw new CollectorError('checkpoint_unavailable', '旧任务没有可靠恢复进度，请新建任务', 409);
    }
    // A worker can still own the log/sync tail after it has persisted paused or
    // blocked. Those states have no in-flight collection to acknowledge termination.
    const active = this.activeJobId === id && ['running', 'pausing', 'terminating'].includes(job.status);
    const next = action === 'resume' ? 'queued' : action === 'pause' ? (active ? 'pausing' : 'paused') : (active ? 'terminating' : 'terminated');
    this.db.transaction(() => {
      if (!this.db.transitionJob(id, allowed[action], next)) throw new CollectorError('job_state_conflict', '任务状态已变化', 409);
      if (next === 'terminated') {
        this.db.finishJob(id, { status: 'terminated', errorCode: 'job_terminated', worksFound: job.works_found, worksKept: job.works_kept,
          commentsCollected: job.comments_collected, incompleteFlags: job.incomplete_flags, notes: job.notes });
        this.#settleItems(id, 'terminated');
        void this.pay?.onJobFinished?.({ jobId: id, type: job.type, worksKept: job.works_kept });
      }
    });
    if (action === 'resume') this.#enqueue(id);
    return this.db.getJob(id);
  }
  deleteJob(id) {
    if (this.activeJobId === id) throw new CollectorError('job_busy', '任务仍在处理或同步收尾，请稍后删除', 409);
    return this.db.deleteJob(id);
  }
  #settleItems(jobId, status) {
    const job = this.db.getJob(jobId);
    for (const item of job.items) {
      if (!['running', 'pending', 'queued', 'paused', 'interrupted', 'blocked'].includes(item.status)) continue;
      this.db.recordJobItem(jobId, item.item_key, { status, workId: item.work_id, error: status === 'terminated' ? 'job_terminated' : status, flags: item.flags });
      if (item.work_id && this.db.getWork(item.work_id)?.collection_job_id === jobId) this.db.setWorkCollection(item.work_id, { status, flags: item.flags, jobId });
    }
    // work_collection owns a separate quality projection, including in-flight
    // details whose item may not yet carry a work ID.
    for (const row of this.db.db.prepare("SELECT work_id FROM work_collection WHERE job_id=? AND status IN ('running','paused','interrupted','blocked')").all(jobId)) {
      this.db.setWorkCollection(row.work_id, { status, flags: [status === 'terminated' ? 'job_terminated' : 'collection_in_progress'], jobId });
    }
  }
  pause(reason = "manual_pause") {
    this.blockedReason = reason;
    // Shutdown gates only this process. Provider/manual pauses survive a restart.
    if (reason !== "shutdown") this.db.setCollectionPause(reason);
    return this.status();
  }
  resume() {
    if (this.db.isDouyinSignedOut()) throw new CollectorError('douyin_signed_out', '请先登录抖音，再恢复采集。', 409);
    const previousReason = this.blockedReason;
    this.blockedReason = null;
    this.db.setCollectionPause(null);
    return { resumed: true, previousReason, message: "已解除全局暂停；可显式恢复具备进度的受阻任务，旧任务不会自动重放。" };
  }

  async #event(jobId, entry, state) {
    try {
      const file = path.join(this.rawRoot, `${new Date(this.now()).toISOString().slice(0, 10)}.jsonl`);
      await appendFile(file, JSON.stringify({ jobId, at: new Date(this.now()).toISOString(), ...entry }) + "\n");
    } catch (error) {
      state.flags.add("event_log_failed");
      this.log.warn(`[pipeline] 事件日志写入失败：${error.code ?? "write_failed"}`);
    }
  }

  #enqueue(jobId) {
    if (this.scheduled.has(jobId)) return;
    this.scheduled.add(jobId);
    const run = this.mutex.catch(() => {}).then(async () => {
      this.scheduled.delete(jobId);
      const job = this.db.getJob(jobId);
      if (!job || job.status !== 'queued' || !this.db.setJobRunning(jobId)) return;
      this.activeJobId = jobId;
      const state = resultState(job.checkpoint ?? {});
      try {
      if (this.db.isDouyinSignedOut()) {
        state.blocked = 'douyin_signed_out';
      } else if (this.blockedReason) {
        if (this.blockedReason !== 'shutdown') { state.blocked = this.blockedReason; state.flags.add("queue_paused"); }
      } else {
        try {
          if (job.type === 'keyword_search' && staleEmptyTargets(state)) state.targets = null;
          if (state.targets !== null) await this.#targets(jobId, state.targets, state.options, state);
          else if (job.type === 'keyword_search') await this.#search(jobId, job.params.keyword, job.params.referenceTime, state);
          else if (job.type === 'link_import') await this.#import(jobId, job.params.links, state);
          else if (job.type === 'refresh') await this.#refresh(jobId, job.params.scope, job.params.ids, state);
          else throw new CollectorError('invalid_job_type');
        }
        catch (error) {
          if (error.checkpointFailure) throw error;
          if (!error.jobControl) {
          this.#captureError(state, error);
          if (!state.blocked) state.failures.push(error.code ?? error.message ?? "unexpected_failure");
          }
        }
      }
      const liveStatus = this.db.getJob(jobId)?.status;
      const stopStatus = liveStatus === 'terminating' ? 'terminated' : liveStatus === 'pausing' ? 'paused' : this.blockedReason === 'shutdown' ? 'interrupted' : null;
      this.#persist(state, () => {
      this.#checkpoint(jobId, state);
      this.db.finishJob(jobId, {
        status: stopStatus ?? finalStatus(state), errorCode: stopStatus ?? state.blocked ?? (state.failures.length ? "collection_failed" : null),
        incompleteFlags: [...state.flags].sort().join(",") || null,
        worksFound: state.worksFound, worksKept: state.worksKept, commentsCollected: state.commentsCollected,
        notes: state.failures.slice(0, 50).join("; ") || null,
      });
      if (stopStatus) this.#settleItems(jobId, stopStatus);
      });
      const actual = this.db.getJob(jobId);
      await this.#event(jobId, { kind: actual.status === 'paused' ? 'job_paused' : 'job_finished', status: actual.status, worksKept: state.worksKept }, state);
      this.#checkpoint(jobId, state);
      // Synchronization has a separate failure domain; collection status stays intact.
      try { if (!stopStatus && !state.blocked) await this.bitableSync?.afterJob(jobId); }
      catch (error) { this.log.warn(`[pipeline] 任务 ${jobId} 同步失败：${error.code ?? "sync_failed"}`); }
      void this.pay?.onJobFinished?.({ jobId, type: actual.type, worksKept: actual.works_kept });
      } finally { this.activeJobId = null; }
    });
    this.mutex = run.catch((error) => this.log.warn(`[pipeline] 任务持久化失败：${error.code ?? error.message}`));
    return run;
  }

  async idle() { await this.mutex; }

  retry(job) {
    this.#checkSession();
    if (job.status !== 'failed' || !job.params) throw new CollectorError('retry_unavailable', '此任务缺少可重试的失败记录或参数。', 409);
    return this.db.transaction(() => {
      if (!this.db.getJob(job.job_id)) throw new CollectorError('job_not_found', '任务记录已删除。', 404);
      const existing = this.db.retryFor(job.job_id);
      if (existing) return { ...existing, existing: true };
      const next = this.#retryWithParams(job);
      this.db.markRetry(next.jobId, job.job_id);
      return next;
    });
  }

  #retryWithParams(job) {
    if (this.status().paused) throw new CollectorError('global_collection_paused', '请先恢复采集，再重试失败任务。', 409);
    switch (job.type) {
      case 'keyword_search':
        if (typeof job.params.keyword !== 'string' || !job.params.keyword.trim()) break;
        return { jobId: this.startKeywordSearch(job.params.keyword).jobs[0].jobId };
      case 'link_import': return this.startLinkImport(job.params.links);
      case 'refresh': return this.startRefresh(job.params);
    }
    throw new CollectorError('retry_unavailable', '此任务没有可重试的原始参数。', 409);
  }

  startKeywordSearch(keyword) {
    this.#checkSession();
    if (keyword != null && (typeof keyword !== "string" || !keyword.trim() || keyword.length > 200)) {
      throw new CollectorError("invalid_keyword", "关键词须为 1–200 字的文字", 400);
    }
    const words = keyword ? [keyword.trim()] : this.db.listEnabledKeywords().map((row) => row.word);
    if (!words.length) return { skipped: "没有启用的关键词，请先添加关键词。" };
    const jobs = [...new Set(words)].map((word) => {
      const referenceTime = this.now();
      const jobId = this.db.insertJob("keyword_search", word, "queued", { keyword: word, referenceTime });
      this.#initial(jobId); this.#enqueue(jobId);
      return { jobId, word };
    });
    return { queued: true, jobs };
  }

  startLinkImport(links) {
    this.#checkSession();
    if (!Array.isArray(links) || !links.length || links.length > 1000 || links.some((x) => typeof x !== "string" || x.length > 10_000)) {
      throw new CollectorError("invalid_links", "请提供 1–1000 条作品链接，每条不超过 10000 字符", 400);
    }
    const copied = [...links];
    const jobId = this.db.insertJob("link_import", `${links.length} 条链接`, "queued", { links: copied });
    this.#initial(jobId); this.#enqueue(jobId);
    return { queued: true, jobId };
  }

  startRefresh({ scope = "internal", ids = [] } = {}) {
    this.#checkSession();
    if (!["internal", "external", "all"].includes(scope) || !Array.isArray(ids) || ids.length > 10000) {
      throw new CollectorError("invalid_refresh", "刷新范围或作品 ID 列表不正确", 400);
    }
    const normalized = [...new Set(ids.map((id) => CollectorClient.pureId(id)))];
    const jobId = this.db.insertJob("refresh", `${scope}:${normalized.length || "全部"}`, "queued", { scope, ids: normalized });
    this.#initial(jobId); this.#enqueue(jobId);
    return { queued: true, jobId };
  }

  async runKeywordSearch(keyword) {
    const started = this.startKeywordSearch(keyword);
    if (started.skipped) return started;
    await this.idle();
    return { jobs: started.jobs.map(({ jobId }) => this.db.getJob(jobId)) };
  }
  async runLinkImport(links) { const { jobId } = this.startLinkImport(links); await this.idle(); return this.db.getJob(jobId); }
  async runRefresh(options = {}) { const { jobId } = this.startRefresh(options); await this.idle(); return this.db.getJob(jobId); }

  #captureError(state, error) {
    if (error.jobControl) return;
    const code = error.code ?? "request_failed";
    state.flags.add(code);
    if (code === 'douyin_signed_out') { state.blocked = code; return; }
    if (code === 'collector_unavailable' || BLOCKING_CODES.has(code) || error.blocking === true || code === this.blockedReason) { state.blocked = code; this.pause(code); }
  }

  #checkSession() {
    if (this.db.isDouyinSignedOut()) throw new CollectorError('douyin_signed_out', '工作台已退出抖音，请先登录。', 409);
  }

  async #search(jobId, keyword, referenceTime, state) {
    this.#assertReady();
    const search = await this.collector.searchVideos(keyword, { maxPages: state.budgets.searchMaxPages });
    if (search.control && search.pages === 0) throw controlError(search.control);
    search.blocked ??= this.blockedReason;
    const items = search.items ?? [];
    state.worksFound = items.length;
    addFlags(state, search.flags);
    if (search.control || ['pausing', 'terminating'].includes(this.db.getJob(jobId)?.status)) state.flags.add('search_interrupted_by_pause');
    if (search.truncated && !search.flags?.length && !search.control) state.flags.add("search_truncated");
    await this.#event(jobId, { kind: "search_observations", keyword,
      items: items.map((item) => ({ id: item.videoId ?? item.id, publishedAt: item.publishedAt, title: item.title, stats: item.stats })) }, state);
    if (search.blocked) this.#captureError(state, new CollectorError(search.blocked));
    const eligible = [];
    for (const item of items) {
      const decision = passesSearchFilter(item, state.filters, referenceTime);
      const id = item.videoId ?? item.id;
      if (decision.ok) eligible.push({ id, likes: item.stats?.diggCount ?? -1 });
      else this.db.recordJobItem(jobId, String(id), { status: "skipped", error: decision.reason });
    }
    eligible.sort((a, b) => b.likes - a.likes || String(a.id).localeCompare(String(b.id)));
    const limit = state.budgets.maxWorksPerKeyword ?? 30;
    if (eligible.length > limit) state.flags.add("works_budget_exhausted");
    for (const item of eligible.slice(limit)) this.db.recordJobItem(jobId, String(item.id), { status: "pending", error: "works_budget_exhausted" });
    await this.#targets(jobId, eligible.slice(0, limit).map((item) => item.id), { source: "external", keyword, referenceTime, filter: true }, state);
  }

  async #import(jobId, links, state) {
    for (let index = state.discoveryIndex; index < links.length; index++) {
      this.#assertReady();
      const parsed = await parseWorkLinks([links[index]], { beforeRequest: () => this.#assertReady() });
      const entry = parsed.entries[0];
      this.#persist(state, () => {
      if (entry.reason) {
        state.failures.push(`第 ${index + 1} 条：${entry.reason}`); state.flags.add("link_parse_failed");
        this.db.recordJobItem(jobId, `input:${index}`, { status: "failed", error: entry.reason });
      } else if (state.discovered.includes(entry.id)) {
        this.db.recordJobItem(jobId, `input:${index}`, { status: "skipped", workId: entry.id, error: "duplicate_link" });
      } else {
        state.discovered.push(entry.id);
        this.db.recordJobItem(jobId, `input:${index}`, { status: "resolved", workId: entry.id });
      }
      state.discoveryIndex = index + 1; state.worksFound = state.discovered.length;
      this.#checkpoint(jobId, state);
      });
    }
    await this.#targets(jobId, state.discovered, { source: "internal" }, state);
  }

  async #refresh(jobId, scope, explicitIds, state) {
    let ids = explicitIds;
    if (!ids.length) {
      ids = []; const pageSize = 500;
      // Freeze target IDs before any metric update; ordering is the immutable work ID.
      for (let offset = 0; ; offset += pageSize) {
        const page = this.db.listWorks({ source: scope, limit: pageSize, offset });
        ids.push(...page.map((row) => row.aweme_id));
        if (page.length < pageSize) break;
      }
    }
    state.worksFound = ids.length;
    await this.#targets(jobId, ids, { source: null }, state);
  }

  async #targets(jobId, ids, options, state) {
    if (state.targets === null) this.#persist(state, () => {
      state.targets = [...new Set(ids.map(String))]; state.options = options;
      for (const id of state.targets) this.db.recordJobItem(jobId, id, { status: "pending" });
      this.#checkpoint(jobId, state);
    });
    for (const rawId of state.targets) {
      if (state.doneIds.has(rawId)) continue;
      this.#assertReady();
      if (state.blocked || this.blockedReason) {
        state.blocked ??= this.blockedReason;
        state.flags.add("queue_paused");
        break;
      }
      let id;
      try {
        id = CollectorClient.pureId(rawId);
        this.db.recordJobItem(jobId, String(rawId), { status: "running", workId: id });
        if (this.db.getWork(id)) this.db.setWorkCollection(id, { status: "running", flags: ["collection_in_progress"], jobId });
        const outcome = await this.#collectWork(id, { ...options, jobId }, state);
        outcome.blocked ??= this.blockedReason;
        addFlags(state, outcome.flags);
        if (outcome.blocked) this.#captureError(state, new CollectorError(outcome.blocked));
        if (outcome.skipped && this.db.getWork(id)) this.db.setWorkCollection(id, {
          status: outcome.blocked ? "blocked" : "partial", flags: ["external_filter_not_met", outcome.reason], jobId,
        });
        this.#persist(state, () => {
          this.db.recordJobItem(jobId, String(rawId), { workId: id, status: outcome.skipped ? "skipped" : outcome.blocked ? "blocked" : outcome.flags.length ? "partial" : "success",
            error: outcome.reason ?? null, flags: outcome.flags });
          if (!state.blocked) state.doneIds.add(rawId);
          this.#checkpoint(jobId, state);
        });
      } catch (error) {
        if (error.checkpointFailure) throw error;
        if (error.jobControl) {
          const status = error.code === 'job_terminated' ? 'terminated' : error.code === 'process_shutdown' ? 'interrupted' : 'paused';
          this.#persist(state, () => {
            this.db.recordJobItem(jobId, String(rawId), { status, workId: id, error: error.code, flags: state.workFlags[id] ?? [] });
            if (id && this.db.getWork(id)) this.db.setWorkCollection(id, { status, flags: ['collection_in_progress'], jobId });
            this.#checkpoint(jobId, state);
          });
          throw error;
        }
        this.#captureError(state, error);
        if (!state.blocked) state.failures.push(`${rawId}: ${error.code ?? error.message}`);
        const status = state.blocked ? "blocked" : "failed";
        this.#persist(state, () => {
          this.db.recordJobItem(jobId, String(rawId), { status, workId: id, error: error.code ?? error.message, flags: [error.code ?? "request_failed"] });
          if (id && this.db.getWork(id)) this.db.setWorkCollection(id, { status, flags: [error.code ?? "request_failed"], jobId });
          if (!state.blocked) state.doneIds.add(rawId);
          this.#checkpoint(jobId, state);
        });
      }
    }
  }

  async #collectWork(id, { source, keyword = null, filter = false, referenceTime, jobId }, state) {
    this.#assertReady();
    const previous = state.keptIds.has(id);
    const video = previous ? null : await this.collector.getDetail(id);
    if (filter && !previous) {
      const decision = detailFilter(video, state.filters, referenceTime);
      if (!decision.ok) return { kept: false, skipped: true, reason: decision.reason, newComments: 0,
        flags: ["unknown_time", "unknown_likes"].includes(decision.reason) ? [decision.reason] : [] };
    }
    if (!previous) {
    const actualId = CollectorClient.pureId(video.videoId ?? video.id);
    if (actualId !== id) throw new CollectorError("work_identity_mismatch", "详情作品 ID 与请求不一致");
    this.#persist(state, () => {
      this.db.upsertWork(video, { source: source ?? this.db.getWork(id)?.source ?? "internal", keyword });
      state.keptIds.add(id); state.worksKept = state.keptIds.size;
      this.#checkpoint(jobId, state);
    });
    }
    this.db.setWorkCollection(id, { status: "running", flags: ["collection_in_progress"], jobId });
    const flags = new Set(state.workFlags[id] ?? video?.collectionFlags ?? []);
    if (video) {
    if (!video.authorProfile?.id) flags.add("author_id_missing");
    if (!video.authorProfile?.handle) flags.add("author_handle_missing");
    if (!video.authorProfile?.name) flags.add("author_name_missing");
    if (!video.publishedAt) flags.add("published_at_missing");
    if (video.title == null) flags.add("caption_missing");
    if (video.stats?.diggCount == null) flags.add("digg_count_missing");
    if (video.stats?.commentCount == null) flags.add("comment_count_missing");
    if (typeof video.title === "string" && video.title.length >= 500) flags.add("provider_caption_may_be_truncated");
    }
    state.workFlags[id] = [...flags]; this.#checkpoint(jobId, state);
    let newComments = 0, sessionId = null, blocked = null;
    const store = (comments, parentId = null) => {
      let inserted = 0;
      this.#persist(state, () => {
        for (const comment of comments) {
          if (typeof comment.publishedAt !== "string" || !comment.publishedAt.trim()) flags.add("comment_time_missing");
          else if (!Number.isFinite(Date.parse(comment.publishedAt))) flags.add("comment_time_invalid");
          if (typeof comment.text !== "string" || !comment.text.trim()) flags.add("comment_content_missing");
          if (!comment.id) flags.add("comment_id_unavailable");
          if (typeof comment.text === "string" && comment.text.length >= 3000) flags.add("provider_comment_may_be_truncated");
          if (this.db.insertComment({ ...comment, parentId: comment.parentId ?? parentId }, id)) inserted += 1;
        }
        state.commentsCollected += inserted;
        state.workFlags[id] = [...flags];
        this.#checkpoint(jobId, state);
      });
      newComments += inserted;
    };
    try {
      this.#assertReady();
      const result = await this.collector.collectComments(id, { maxPages: state.budgets.commentsMaxPages });
      sessionId = result.sessionId;
      if (result.blocked) { blocked = result.blocked; this.#captureError(state, new CollectorError(blocked)); }
      for (const flag of result.flags ?? []) flags.add(flag);
      store(result.comments ?? []);
      if (result.control) throw controlError(result.control);
      this.#assertReady();
      for (const flag of result.flags ?? []) flags.add(flag);
      if (result.truncated && !result.flags?.length) flags.add("comments_truncated");
      blocked = result.blocked ?? this.blockedReason;
      const eligible = (result.comments ?? []).filter((comment) => (comment.replies ?? 0) > 0);
      eligible.sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0) || String(a.id).localeCompare(String(b.id)));
      const limit = state.budgets.maxCommentsWithReplies ?? 50;
      if (eligible.length > limit) flags.add("reply_targets_budget_exhausted");
      for (const comment of eligible.slice(0, limit)) {
        if (blocked) break;
        if (state.replyDone[id]?.includes(comment.id)) continue;
        if (!comment.id) { flags.add("replies_missing_parent_id"); continue; }
        try {
          this.#assertReady();
          const result = await this.collector.collectReplies(sessionId, id, comment.id, { maxPages: state.budgets.repliesMaxPagesPerComment });
          if (result.blocked) { blocked = result.blocked; this.#captureError(state, new CollectorError(blocked)); }
          for (const flag of result.flags ?? []) flags.add(flag);
          store(result.replies ?? [], comment.id);
          if (result.control) throw controlError(result.control);
          this.#assertReady();
          for (const flag of result.flags ?? []) flags.add(flag);
          if (result.truncated && !result.flags?.length) flags.add("replies_truncated");
          blocked = result.blocked ?? this.blockedReason;
          if (!blocked) { (state.replyDone[id] ??= []).push(comment.id); this.#checkpoint(jobId, state); }
        } catch (error) {
          if (error.jobControl || error.checkpointFailure) throw error;
          const code = error.code ?? "request_failed";
          flags.add(`replies_${code}`);
          if (code === 'collector_unavailable' || BLOCKING_CODES.has(code) || error.blocking === true) blocked = code;
          if (code === "session_expired") break;
        }
      }
    } catch (error) {
      if (error.jobControl || error.checkpointFailure) throw error;
      const code = error.code ?? "request_failed";
      flags.add(`comments_${code}`);
      if (code === 'collector_unavailable' || BLOCKING_CODES.has(code) || error.blocking === true) blocked = code;
    } finally {
      state.workFlags[id] = [...flags];
      if (sessionId && !blocked && (!this.blockedReason || this.blockedReason === 'shutdown')) {
        try { await this.collector.closeSession([sessionId]); }
        catch { flags.add("comments_session_cleanup_failed"); }
      }
      state.workFlags[id] = [...flags]; this.#checkpoint(jobId, state);
    }
    if (blocked) flags.add(`collection_${blocked}`);
    this.db.setWorkCollection(id, { status: blocked ? "blocked" : flags.size ? "partial" : "success", flags: [...flags].sort(), jobId });
    return { kept: true, newComments, flags: [...flags], blocked };
  }
}
