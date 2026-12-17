import { homedir } from 'node:os'
import { join } from 'node:path'

/** The pipeline is local infrastructure, never an arbitrary URL supplied by a tool. */
export function pluginConfig() {
  const base = new URL(process.env.PIPELINE_BASE_URL || 'http://127.0.0.1:4770')
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
    || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('PIPELINE_BASE_URL 必须是本机 HTTP 服务地址，例如 http://127.0.0.1:4770')
  }
  return {
    baseUrl: base.origin,
    timeoutMs: positive(process.env.PIPELINE_TIMEOUT_MS, 60_000),
    jobPollMs: positive(process.env.PIPELINE_JOB_POLL_MS, 4_000),
    jobWaitMs: positive(process.env.PIPELINE_DEEP_WAIT_MS, 120_000),
    maxOutputChars: positive(process.env.PIPELINE_MAX_OUTPUT_CHARS, 20_000),
    exportDir: process.env.PIPELINE_EXPORT_DIR || join(homedir(), 'Downloads'),
  }
}

function positive(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export class PipelineError extends Error {
  constructor(message, status = 502, code = 'pipeline_unreachable') {
    super(message)
    this.status = status
    this.code = code
  }
}

let activeLlmBridge = null

export function setActiveLlmBridge(bridge) {
  activeLlmBridge = bridge || null
}

function needsLlmContext(method, path) {
  const pathname = String(path || '').split('?')[0]
  if (pathname === '/settings') return true
  if (method !== 'POST') return false
  return pathname === '/analysis/compare' ||
    /^\/creator\/projects\/[a-f0-9-]{36}\/rewrite$/.test(pathname) ||
    pathname === '/breakdowns' ||
    pathname === '/explore/request' ||
    /^\/studio\/(?:hook-lab|topic-radar|clone-plan|benchmark-compare)$/.test(pathname)
}

/** Shared by tools and the same-origin UI proxy. Caller headers are never forwarded. */
export async function requestPipeline(method, path, body, options = {}) {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new PipelineError('无效管道路径', 400, 'invalid_path')
  const cfg = pluginConfig()
  const target = new URL(path, cfg.baseUrl)
  if (target.origin !== cfg.baseUrl) throw new PipelineError('无效管道来源', 400, 'invalid_origin')
  const bridge = options.llmBridge ?? activeLlmBridge
  const llmHeaders = bridge && needsLlmContext(method, path)
    ? { 'X-Dsh-Llm': Buffer.from(JSON.stringify(await bridge.requestContext()), 'utf8').toString('base64url') }
    : {}
  const timeout = AbortSignal.timeout(options.timeoutMs || cfg.timeoutMs)
  let response
  try {
    response = await fetch(target, {
      method,
      redirect: 'error',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(process.env.PIPELINE_API_TOKEN ? { Authorization: `Bearer ${process.env.PIPELINE_API_TOKEN}` } : {}), ...llmHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new PipelineError(error.name === 'TimeoutError'
      ? '管道响应超时。请检查服务状态，已提交任务可在任务页继续查询。'
      : '无法连接本机采集管道，请确认采集服务已启动后重试。')
  }
  return { status: response.status, contentType: response.headers.get('content-type') || 'application/json', text: await response.text() }
}

/** CSV 导出必须以 UTF-8 BOM 开头：Windows Excel 靠 BOM 识别 UTF-8，缺了就中文乱码。 */
export function ensureCsvBom(bytes) {
  const text = Buffer.from(bytes).toString('utf8')
  return text.startsWith('\ufeff') ? text : '\ufeff' + text
}

// Only time out while waiting for the upstream. A paused local player can stay backpressured.
function readMediaStream(body, deadline, timeoutMs) {
  if (!body) return null
  const reader = body.getReader()
  return new ReadableStream({
    async pull(controller) {
      const timer = setTimeout(() => {
        const error = new DOMException('Media stream stalled', 'TimeoutError')
        deadline.abort(error)
        controller.error(error)
        void reader.cancel(error).catch(() => {})
      }, timeoutMs)
      timer.unref()
      try {
        const chunk = await reader.read()
        if (chunk.done) controller.close()
        else controller.enqueue(chunk.value)
      } catch (error) {
        controller.error(error)
      } finally {
        clearTimeout(timer)
      }
    },
    cancel: reason => reader.cancel(reason),
  })
}

export async function requestPipelineRaw(method, path, options = {}) {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new PipelineError('无效管道路径', 400, 'invalid_path')
  const cfg = pluginConfig()
  const target = new URL(path, cfg.baseUrl)
  if (target.origin !== cfg.baseUrl) throw new PipelineError('无效管道来源', 400, 'invalid_origin')
  const deadline = new AbortController()
  const timeoutMs = options.timeoutMs || Math.max(cfg.timeoutMs, 180_000)
  const timer = setTimeout(() => deadline.abort(new DOMException('timeout', 'TimeoutError')), timeoutMs)
  timer.unref()
  const signal = options.signal ? AbortSignal.any([deadline.signal, options.signal]) : deadline.signal
  try {
    const response = await fetch(target, {
      method, redirect: 'error', signal,
      headers: { ...(options.range ? { Range: options.range } : {}), ...(process.env.PIPELINE_API_TOKEN ? { Authorization: `Bearer ${process.env.PIPELINE_API_TOKEN}` } : {}) },
    })
    return {
      status: response.status,
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      contentDisposition: response.headers.get('content-disposition') || '',
      contentLength: response.headers.get('content-length'),
      contentRange: response.headers.get('content-range'),
      acceptRanges: response.headers.get('accept-ranges'),
      ...(options.stream ? { stream: readMediaStream(response.body, deadline, timeoutMs) } : { bytes: Buffer.from(await response.arrayBuffer()) }),
    }
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new PipelineError(deadline.signal.aborted
      ? '媒体流读取超时，请重试。'
      : '无法连接本机采集管道，请检查采集服务状态后重试。')
  } finally {
    // For streamed media the startup timeout ends at headers. Client cancellation still closes the upstream.
    clearTimeout(timer)
  }
}

export async function api(method, path, body, timeoutMs) {
  const result = await requestPipeline(method, path, body, { timeoutMs })
  let payload
  try { payload = JSON.parse(result.text) } catch { throw new PipelineError('管道返回了无效 JSON', 502, 'invalid_response') }
  if (result.status < 200 || result.status >= 300) throw new PipelineError(payload.message || payload.error || '管道请求失败', result.status, payload.error)
  return payload
}

export async function runJobAndWait(prompt, path, body) {
  const cfg = pluginConfig()
  const queued = await api('POST', path, body)
  if (queued.skipped) return { ok: true, output: queued.skipped }
  const ids = queued.jobs ? queued.jobs.map(job => job.jobId) : [queued.jobId]
  if (ids.some(id => typeof id !== 'string' || !id)) throw new PipelineError('任务返回缺少 jobId', 502, 'invalid_response')
  const deadline = Date.now() + cfg.jobWaitMs
  let jobs = []
  do {
    jobs = await Promise.all(ids.map(id => api('GET', `/jobs/${encodeURIComponent(id)}`)))
    if (jobs.every(job => !['queued', 'running', 'pausing', 'terminating'].includes(job.status))) break
    await new Promise(resolve => setTimeout(resolve, Math.min(cfg.jobPollMs, Math.max(0, deadline - Date.now()))))
  } while (Date.now() < deadline)
  const pending = jobs.filter(job => ['queued', 'running', 'pausing', 'terminating'].includes(job.status))
  return {
    ok: jobs.every(job => !['failed', 'blocked', 'terminated', 'interrupted'].includes(job.status)),
    output: `${prompt}\n${jobs.map(fmtJob).join('\n')}${pending.length ? '\n任务仍在处理，请用 douyin_job 查询上述完整任务 ID。' : ''}${jobs.some(job => job.status === 'paused') ? '\n任务已暂停，尚未完成；需要时用 douyin_job_control resume 恢复。' : ''}`,
  }
}

export function fmtJob(job) {
  return [
    `${job.type}「${job.target || ''}」 ${job.status} (${job.job_id})`,
    `发现作品=${job.works_found ?? '-'} 入库=${job.works_kept ?? '-'} 新评论=${job.comments_collected ?? '-'}`,
    job.error_code && `错误=${job.error_code}`,
    job.incomplete_flags && `不完整=${job.incomplete_flags}`,
    job.notes && `说明=${String(job.notes).slice(0, 300)}`,
  ].filter(Boolean).join(' | ')
}

export function truncate(text, max) {
  const limit = max || pluginConfig().maxOutputChars
  return text.length > limit ? text.slice(0, limit) + `\n…（已截断，共 ${text.length} 字符；请缩小筛选范围或导出）` : text
}
