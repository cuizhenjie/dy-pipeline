import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { CollectorClient, CollectorError, isDesktopCollector } from './collector.mjs';

const execute = promisify(execFile);
const desktopOrigin = 'http://127.0.0.1:47652';
const pending = () => ({ state: 'pending', message: '请在采集助手中打开「设置 → 账号」登录抖音并授权读取视频。若首页显示未连接，先点「连接采集器」，再返回本工作台。' });
const disconnected = () => ({ state: 'disconnected', signedOut: true, message: '已退出本工作台，采集已停用。可直接在当前窗口恢复或重新授权抖音账号。' });

export async function preferAvailableCollector(configuredUrl) {
  if (new URL(configuredUrl).port !== '4765') return configuredUrl;
  if (await isDesktopCollector(configuredUrl)) return configuredUrl;
  return await isDesktopCollector(desktopOrigin) ? desktopOrigin : configuredUrl;
}

async function openPage(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !/^\d+$/.test(parsed.port)) throw new Error('采集助手登录地址无效');
  if (process.platform === 'win32') return execute('rundll32.exe', ['url.dll,FileProtocolHandler', parsed.href]);
  return execute(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [parsed.href]);
}

async function openDesktop() {
  if (process.platform === 'darwin') return execute('/usr/bin/open', ['-b', 'com.zhangyukwiver.contentinsights']);
  if (process.platform === 'win32') {
    for (const root of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles].filter(Boolean)) {
      for (const name of ['DouyinDataReview', 'douyin-content-insights-mobile']) {
        const exe = path.join(root, name, 'DouyinDataReview.exe');
        if (!existsSync(exe)) continue;
        const child = spawn(exe, [], { detached: true, stdio: 'ignore' });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
        child.unref();
        return;
      }
    }
    throw new Error('未找到采集助手桌面应用');
  }
  return execute('gtk-launch', ['DouyinDataReview.desktop']);
}

// Source mode uses DDR's own Web build, static host and interactive account UI.
// Starting a second DDR here would create a different account context or collide with its port.
export class LoginWindow {
  constructor(showPage = openPage) { this.showPage = showPage; }
  async open({ sourceHome, endpoint, signal }) {
    if (!sourceHome || endpoint === desktopOrigin) {
      try { await openDesktop(); return; }
      catch { throw new CollectorError('login_window_unavailable', '请安装或启动采集助手桌面版；使用源码版时请在桌面后端设置中指定采集助手源码目录。', 503); }
    }
    const cli = path.join(sourceHome, 'node_modules', 'expo', 'bin', 'cli');
    const staticHost = path.join(sourceHome, 'staticServer.mjs');
    if (!existsSync(cli) || !existsSync(staticHost)) throw new CollectorError('login_window_unavailable', '请在已配置的采集助手源码目录安装其项目依赖，再打开登录窗口。', 503);
    if (!this.web) {
      const output = await mkdtemp(path.join(tmpdir(), 'douyin-login-'));
      try {
        const env = {};
        for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA', 'APPDATA', 'ELECTRON_RUN_AS_NODE']) {
          if (process.env[key]) env[key] = process.env[key];
        }
        await execute(process.execPath, [cli, 'export', '--platform', 'web', '--max-workers', '2', '--output-dir', output], {
          cwd: sourceHome, signal, timeout: 150_000, maxBuffer: 2 * 1024 * 1024,
          env: { ...env, CI: '1', EXPO_NO_TELEMETRY: '1', EXPO_OFFLINE: '1', EXPO_PUBLIC_COLLECTOR_BASE_URL: endpoint },
        });
        signal.throwIfAborted();
        const { startStaticServer } = await import(pathToFileURL(staticHost));
        this.web = await startStaticServer({ rootDirectory: output, host: '127.0.0.1', port: 0 });
        this.output = output;
      } catch {
        await rm(output, { recursive: true, force: true });
        throw new CollectorError('login_ui_failed', '采集助手登录工作台启动失败，请检查采集助手源码依赖或使用桌面版。', 503);
      }
    }
    signal.throwIfAborted();
    await this.showPage(this.web.url);
  }

  async close() {
    await this.web?.close();
    if (this.output) await rm(this.output, { recursive: true, force: true });
    this.web = null;
    this.output = null;
  }
}

export class DouyinSession {
  constructor({ runner, db, sourceHome, account, window = new LoginWindow() }) {
    this.runner = runner;
    this.db = db;
    this.sourceHome = sourceHome;
    this.account = account ?? (runner?.collector?.cfg ? new CollectorClient({ ...runner.collector.cfg, requestDelayMs: 0 }) : null);
    this.window = window;
    this.attempt = null;
    this.connectController = null;
    this.connectingEndpoint = null;
  }

  #hasActiveWork() {
    const download = this.db.db.prepare("SELECT 1 FROM media_downloads WHERE status IN ('queued','running') LIMIT 1").get();
    return Boolean(this.runner.activeJobId || download);
  }

  async #resolveEndpoint(allowDesktop = true) {
    if (!this.account) throw new CollectorError('collector_unsupported', '采集器不支持读取登录状态。', 501);
    let endpoint = this.runner.collector.selectedUrl;
    if (allowDesktop && !this.#hasActiveWork() && new URL(endpoint).port === '4765' && await isDesktopCollector(desktopOrigin)) {
      endpoint = desktopOrigin;
    }
    this.account.selectEndpoint(endpoint);
    return endpoint;
  }

  #adoptAuthorized(endpoint) {
    if (endpoint && endpoint !== this.runner.collector.selectedUrl && !this.#hasActiveWork()) {
      this.runner.collector.selectEndpoint(endpoint);
    }
    this.db.setDouyinSignedOut(false);
    this.attempt = null;
    this.management = null;
  }

  #ensureSessionClient(endpoint = this.connectingEndpoint || this.runner.collector.selectedUrl) {
    if (!this.account) throw new CollectorError('collector_unsupported', '采集器不支持读取登录状态。', 501);
    if (endpoint) this.account.selectEndpoint(endpoint);
    return endpoint;
  }

  async readAccount(allowDesktop = false) {
    if (!this.account) return { state: 'unavailable', message: '采集器不支持读取登录状态。' };
    const collector = this.runner.collector;
    let endpoint = collector.selectedUrl;
    if (allowDesktop && new URL(endpoint).port === '4765' && await isDesktopCollector(desktopOrigin)) endpoint = desktopOrigin;
    this.account.selectEndpoint(endpoint);
    const result = await this.account.accountStatus();
    return { ...result, endpoint };
  }

  async status() {
    const attempt = this.attempt;
    if (this.management) return { ...await this.localState(), message: this.management.error ?? '正在打开采集助手账号管理。' };
    if (!attempt && this.db.isDouyinSignedOut()) return disconnected();
    if (attempt?.error) return { state: 'unavailable', message: attempt.error };
    try {
      const { endpoint, ...account } = await this.readAccount(attempt?.desktop);
      if (attempt !== this.attempt) return this.status();
      if (!attempt && this.db.isDouyinSignedOut()) return disconnected();
      if (account.state === 'connected' && attempt) {
        if (endpoint !== this.runner.collector.selectedUrl) {
          const download = this.db.db.prepare("SELECT 1 FROM media_downloads WHERE status IN ('queued','running') LIMIT 1").get();
          if (this.runner.activeJobId || download) return { state: 'pending', message: '请等待运行中的采集和下载任务结束后再连接新账号。' };
        }
        this.runner.collector.selectEndpoint(endpoint);
        this.db.setDouyinSignedOut(false);
        this.attempt = null;
      }
      if (account.state === 'connected' || !attempt) return account;
    } catch (error) {
      if (!attempt) return { state: 'unavailable', message: error.message };
    }
    if (Date.now() - attempt.startedAt < 8 * 60_000) return pending();
    this.cancel();
    return { state: 'disconnected', message: '等待登录已超时，请重新打开抖音登录。' };
  }

  async login() {
    if (this.management && !this.management.error) return this.status();
    this.management = null;
    if (this.attempt && !this.attempt.error) return this.status();
    this.cancel();
    const attempt = { startedAt: Date.now(), controller: new AbortController() };
    this.attempt = attempt;
    const result = await this.status();
    if (result.state !== 'pending' || this.attempt !== attempt) return result;
    const endpoint = this.runner.collector.selectedUrl;
    const sourceHome = this.sourceHome?.();
    attempt.desktop = !sourceHome || endpoint === desktopOrigin;
    void this.window.open({ sourceHome, endpoint, signal: attempt.controller.signal }).catch(error => {
      if (this.attempt === attempt) attempt.error = error instanceof CollectorError ? error.message : '无法打开采集助手登录窗口，请确认采集助手已安装。';
    });
    return pending();
  }

  async localState() {
    if (this.db.isDouyinSignedOut()) return disconnected();
    try {
      const { endpoint, ...account } = await this.readAccount();
      return account;
    } catch (error) { return { state: 'unavailable', message: error.message }; }
  }

  async open() {
    if (this.management && !this.management.error) return this.status();
    if (this.attempt && !this.attempt.error) return pending();
    this.cancel();
    const management = { controller: new AbortController() };
    this.management = management;
    const endpoint = this.runner.collector.selectedUrl ?? this.runner.collector.cfg?.baseUrl;
    void this.window.open({ sourceHome: this.sourceHome?.(), endpoint, signal: management.controller.signal }).then(() => {
      if (this.management === management) this.management = null;
    }).catch(error => {
      if (this.management === management) management.error = error instanceof CollectorError ? error.message : '无法打开采集助手账号管理，请确认采集助手已安装。';
    });
    return { ...await this.localState(), message: '正在打开采集助手账号管理。' };
  }

  async sources({ signal } = {}) {
    const endpoint = await this.#resolveEndpoint(true);
    const [sourcesRes, accountsRes, session] = await Promise.all([
      this.account.browserSources({ signal }),
      this.account.listAccounts({ signal }).catch(() => null),
      this.status(),
    ]);
    return {
      endpoint,
      session,
      sources: Array.isArray(sourcesRes?.sources) ? sourcesRes.sources : [],
      collectorStatus: sourcesRes?.status ?? null,
      accounts: Array.isArray(accountsRes?.accounts) ? accountsRes.accounts : [],
      activeAccountId: accountsRes?.activeId ?? sourcesRes?.status?.account?.id ?? null,
    };
  }

  async connect({ browser, fresh = false, accountId, signal } = {}) {
    this.attempt?.controller.abort();
    this.management?.controller.abort();
    this.attempt = null;
    this.management = null;
    this.connectController?.abort();
    const endpoint = await this.#resolveEndpoint(true);
    this.connectingEndpoint = endpoint;
    const controller = new AbortController();
    this.connectController = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const result = await this.account.connectBrowserLogin({
        browser,
        fresh: fresh === true,
        accountId,
        signal: combined,
      });
      return { candidate: result.candidate, endpoint };
    } finally {
      if (this.connectController === controller) this.connectController = null;
    }
  }

  async qrcode({ signal } = {}) {
    this.#ensureSessionClient();
    const result = await this.account.loginQrCode({ signal });
    return { qrcode: result?.qrcode ?? null };
  }

  async verification({ signal } = {}) {
    this.#ensureSessionClient();
    const result = await this.account.browserVerification({ signal });
    return { verifying: result?.verifying === true, sms: result?.sms ?? null };
  }

  async submitVerification({ action, code = '' }, { signal } = {}) {
    this.#ensureSessionClient();
    const result = await this.account.submitBrowserVerification({ action, code }, { signal });
    return { ok: result?.ok === true };
  }

  async revealLoginWindow({ signal } = {}) {
    this.#ensureSessionClient();
    await this.account.showLoginWindow({ signal });
    return { ok: true };
  }

  async confirm({ id, readPermissions = { videos: true, chat: false }, adopt = false, accountId }, { signal } = {}) {
    const endpoint = this.connectingEndpoint || await this.#resolveEndpoint(true);
    this.#ensureSessionClient(endpoint);
    const result = await this.account.confirmBrowserLogin({ id, readPermissions, adopt, accountId }, { signal });
    this.#adoptAuthorized(endpoint);
    this.connectingEndpoint = null;
    const session = await this.status();
    return {
      ...session,
      synced: true,
      collectorStatus: result?.status ?? null,
      accounts: Array.isArray(result?.accounts) ? result.accounts : [],
      activeAccountId: result?.activeId ?? null,
    };
  }

  async cancelPending({ id } = {}, { signal } = {}) {
    this.connectController?.abort();
    this.connectController = null;
    const endpoint = this.connectingEndpoint || this.runner.collector.selectedUrl;
    if (id && this.account) {
      this.#ensureSessionClient(endpoint);
      await this.account.cancelBrowserPending(id, { signal }).catch(() => {});
    }
    this.connectingEndpoint = null;
    return this.status();
  }

  async activateAccount({ accountId }, { signal } = {}) {
    const endpoint = await this.#resolveEndpoint(true);
    const result = await this.account.activateAccount(accountId, { signal });
    let session;
    try {
      const { endpoint: currentEndpoint, ...account } = await this.readAccount(false);
      if (account.state === 'connected') {
        this.#adoptAuthorized(currentEndpoint);
      }
      session = account;
    } catch (error) {
      session = { state: 'unavailable', message: error.message };
    }
    return {
      ...session,
      accounts: Array.isArray(result?.accounts) ? result.accounts : [],
      activeAccountId: result?.activeId ?? accountId,
      collectorStatus: result?.status ?? null,
    };
  }

  cancel() {
    this.attempt?.controller.abort();
    this.management?.controller.abort();
    this.connectController?.abort();
    this.attempt = null;
    this.management = null;
    this.connectController = null;
    this.connectingEndpoint = null;
  }
  logout() {
    this.cancel();
    this.db.setDouyinSignedOut(true);
    if (this.account) this.account.pairToken = null;
    if (this.runner.collector) this.runner.collector.pairToken = null;
    return disconnected();
  }
  async close() { this.cancel(); await this.window.close?.(); }
}
