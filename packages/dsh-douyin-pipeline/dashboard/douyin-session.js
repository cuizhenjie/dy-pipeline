import { Modal, setDisabled } from './components.js'
import { escapeHtml as esc } from './report-view.js'

const QR_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/

export function createDouyinSession({ request, withBusy, announce, onChange = () => {}, onAuthorized = () => {} }) {
  const get = id => document.getElementById(id)
  const trigger = get('douyin-account')
  const action = get('douyin-session-action')
  const refreshBtn = get('douyin-session-refresh')
  const stage = get('douyin-session-stage')
  const errorEl = get('douyin-session-error')
  const noticeEl = get('douyin-session-notice')
  const dialog = Modal(get('douyin-session-dialog'))

  let state = 'loading'
  let sessionInfo = { state: 'loading' }
  let revision = 0
  let changing = false
  let checking = null
  let sources = []
  let accounts = []
  let activeAccountId = null
  let selectedSource = ''
  let phase = 'idle'
  let connectController = null
  let candidate = null
  let readPermissions = { videos: true, chat: false }
  let adopt = true
  let qrcode = null
  let verifying = false
  let sms = null
  let smsCode = ''
  let qrTimer = null
  let verifyTimer = null

  function setError(message) {
    if (!errorEl) return
    errorEl.textContent = message || ''
    errorEl.hidden = !message
    if (message) errorEl.scrollIntoView?.({ block: 'nearest' })
  }

  function setNotice(message) {
    if (!noticeEl) return
    noticeEl.textContent = message || ''
    noticeEl.hidden = !message
    if (message) noticeEl.scrollIntoView?.({ block: 'nearest' })
  }

  function stopPolling() {
    if (qrTimer) { clearInterval(qrTimer); qrTimer = null }
    if (verifyTimer) { clearInterval(verifyTimer); verifyTimer = null }
  }

  function pickDefaultSource(list) {
    if (selectedSource && list.some(item => item.id === selectedSource && item.available)) return selectedSource
    return list.find(item => item.id === 'app' && item.available)?.id
      || list.find(item => item.id === 'desktop' && item.available && item.debugging)?.id
      || list.find(item => item.debugging && item.available)?.id
      || list.find(item => item.available)?.id
      || list[0]?.id
      || ''
  }

  function sourceMeta(item) {
    if (!item.available) return '未找到'
    if (item.id === 'app') return '推荐 · 工作台内扫码'
    if (item.id === 'desktop') return item.debugging ? '可读取登录态' : '需先登录客户端'
    return item.debugging ? '可连接' : '需开启调试'
  }

  function sourceHint(item) {
    if (!item) return '请先启动采集助手后刷新状态。'
    if (item.id === 'app') return '点击下方按钮在当前弹窗生成抖音二维码，用抖音 App 扫码确认即可自动同步到采集助手。'
    if (item.id === 'desktop') return '直接读取本机抖音桌面客户端的已登录账号，完成后自动同步到采集助手。'
    if (item.debugging) return `将连接本机 ${item.label} 并读取抖音登录态，完成后自动同步到采集助手。`
    return `请先在 ${item.label} 打开 ${item.inspectUrl || '远程调试设置'} 并允许远程调试，再点开始授权。`
  }

  function syncFooter() {
    const connected = state === 'connected'
    const pendingLegacy = state === 'pending'
    const busyPhase = phase !== 'idle'
    action.hidden = busyPhase
    if (!busyPhase) {
      action.textContent = connected
        ? '退出工作台账号'
        : pendingLegacy
          ? '取消登录'
          : sessionInfo.signedOut && !sources.length
            ? '使用采集助手当前账号登录'
            : sessionInfo.signedOut
              ? '恢复采集助手当前账号'
              : '开始授权'
      action.className = connected ? 'button' : 'button primary'
    }
    setDisabled(action, changing || state === 'loading' || busyPhase || (!connected && !pendingLegacy && !sessionInfo.signedOut && (!selectedSource || !sources.some(item => item.id === selectedSource && item.available))))
  }

  function renderStage() {
    if (!stage) return
    syncFooter()
    if (phase === 'connecting') {
      const currentSource = sources.find(item => item.id === selectedSource)
      const safeQr = qrcode?.image && QR_DATA_URL.test(qrcode.image) ? qrcode.image : ''
      const verifyNeeded = verifying && !(qrcode?.verify)
      let body = ''
      if (selectedSource === 'app') {
        if (verifyNeeded && sms) {
          body = `
            <p class="douyin-session-label">抖音要求短信安全验证</p>
            <p class="helper">${esc(sms.stage === 'choose' ? '请点击下方按钮选择短信验证码验证，或打开验证窗口处理。' : `验证码将发送至 ${sms.phone || '绑定手机'}，输入后直接提交同步。`)}</p>
            ${sms.stage === 'choose'
              ? '<div class="card-actions"><button type="button" class="button primary" data-dy-sms="choose">使用短信验证码</button></div>'
              : `<div class="douyin-sms-row">
                  <input type="text" inputmode="numeric" maxlength="8" placeholder="输入 4-8 位短信验证码" value="${esc(smsCode)}" data-dy-sms-input>
                  <button type="button" class="button" data-dy-sms="send" ${sms.canSend ? '' : 'disabled'}>${esc(sms.sendLabel || '获取验证码')}</button>
                  <button type="button" class="button primary" data-dy-sms="submit" ${/^\d{4,8}$/.test(smsCode) ? '' : 'disabled'}>提交验证码</button>
                </div>`}
            ${sms.error ? `<p class="inline-alert" role="alert">${esc(sms.error)}</p>` : ''}`
        } else if (verifyNeeded) {
          body = `
            <p class="douyin-session-label">抖音要求完成身份验证</p>
            <p class="helper">请在登录窗口完成本次身份验证，完成后将自动回到工作台确认并同步账号。</p>
            <div class="card-actions"><button type="button" class="button primary" data-dy-reveal>打开验证窗口</button></div>`
        } else {
          body = `
            <p class="douyin-session-label">${qrcode?.verify ? '请使用原设备抖音扫码验证' : '请使用抖音 App 扫码授权'}</p>
            <div class="douyin-qr-box">${safeQr ? `<img class="douyin-qr-img" src="${safeQr}" alt="抖音登录二维码">` : '<span class="helper">正在生成二维码…</span>'}</div>
            <p class="helper">${esc(qrcode?.hint || '打开抖音 App 扫一扫，手机确认后将在当前弹窗核对账号。')}</p>`
        }
      } else {
        const label = currentSource?.label || '浏览器'
        body = `<p class="douyin-session-label">正在从「${esc(label)}」读取授权</p>
          <p class="helper">${selectedSource === 'desktop' ? '正在读取本机抖音桌面端的登录凭据，请稍候…' : `正在检测并连接本机 ${esc(label)} 远程调试端口，请稍候；连接后请在浏览器中确认授权并保持抖音已登录。`}</p>`
      }
      stage.innerHTML = `<div class="douyin-qr-panel">
        ${body}
        <div class="card-actions">
          ${selectedSource === 'app' ? '<button type="button" class="button" data-dy-reveal>在窗口里登录</button>' : ''}
          <button type="button" class="button" data-dy-cancel-connect>取消授权</button>
        </div>
      </div>`
      return
    }

    if (phase === 'candidate' || phase === 'confirming') {
      const busy = phase === 'confirming'
      const label = candidate?.browser === 'app' ? '扫码' : candidate?.browser === 'desktop' ? '抖音桌面端' : '浏览器'
      stage.innerHTML = `<div class="douyin-candidate-card">
        <strong>已识别${label}账号：「${esc(candidate?.nickname || '抖音账号')}」</strong>
        <p class="helper">${candidate?.adoptable && adopt ? '当前已有采集记录未绑定账号，确认后将归并到该账号下并同步至采集助手。' : candidate?.newAccount ? '确认后将新增并激活该账号，授权凭据同步保存至采集助手。' : '确认后将更新并激活该账号的授权凭据，立即同步至采集助手。'}</p>
        ${candidate?.adoptable ? `<label class="check-label"><input type="checkbox" data-dy-adopt ${adopt ? 'checked' : ''} ${busy ? 'disabled' : ''}>已有未归属记录归入此账号</label>` : ''}
        <div class="douyin-perm-list">
          <label class="check-label"><input type="checkbox" data-dy-perm="videos" ${readPermissions.videos ? 'checked' : ''} ${busy ? 'disabled' : ''}>同步视频读取权限（作品搜索、下载与记录同步必需）</label>
          <label class="check-label"><input type="checkbox" data-dy-perm="chat" ${readPermissions.chat ? 'checked' : ''} ${busy ? 'disabled' : ''}>同步私信读取权限（可选）</label>
        </div>
        ${!readPermissions.videos && !readPermissions.chat ? '<p class="inline-alert" role="alert">请至少勾选一项权限。</p>' : ''}
        <div class="card-actions">
          <button type="button" class="button primary" data-dy-confirm ${busy || (!readPermissions.videos && !readPermissions.chat) ? 'disabled' : ''}>${busy ? '正在同步到采集助手…' : '确认并同步到采集助手'}</button>
          <button type="button" class="button" data-dy-cancel-candidate ${busy ? 'disabled' : ''}>取消</button>
          ${candidate?.browser === 'app' ? `<button type="button" class="button" data-dy-switch-qr ${busy ? 'disabled' : ''}>换个号扫码</button>` : ''}
        </div>
      </div>`
      return
    }

    const parts = []
    if (accounts.length > 0) {
      parts.push(`<div class="douyin-session-section">
        <span class="douyin-session-label">采集助手已保存账号（点击可切换并同步）</span>
        <div class="douyin-account-list">
          ${accounts.map(item => {
            const active = item.id === activeAccountId
            return `<button type="button" class="douyin-account-chip${active ? ' is-active' : ''}" data-dy-activate="${esc(item.id)}" ${active && state === 'connected' ? 'aria-pressed="true"' : ''}>${esc(item.nickname || item.id)}${active ? '（当前）' : ''}</button>`
          }).join('')}
        </div>
      </div>`)
    }
    if (sources.length > 0) {
      const currentSource = sources.find(item => item.id === selectedSource)
      parts.push(`<div class="douyin-session-section">
        <span class="douyin-session-label">${state === 'connected' ? '更换或重新授权账号' : '在当前工作台完成抖音授权并同步到采集助手'}</span>
        <div class="douyin-source-grid" role="radiogroup" aria-label="抖音授权方式">
          ${sources.map(item => `<button type="button" role="radio" aria-checked="${item.id === selectedSource}" class="douyin-source-option${item.id === selectedSource ? ' is-selected' : ''}" data-dy-source="${esc(item.id)}" ${item.available ? '' : 'disabled'}>
            <span>${esc(item.id === 'app' ? '工作台扫码登录' : item.label)}</span>
            <span class="douyin-source-meta">${esc(sourceMeta(item))}</span>
          </button>`).join('')}
        </div>
        <p class="helper">${esc(sourceHint(currentSource))}</p>
        ${state === 'connected' || sessionInfo.signedOut ? `<div class="card-actions"><button type="button" class="button" data-dy-start-auth ${!currentSource?.available ? 'disabled' : ''}>${state === 'connected' ? '重新授权 / 换号登录' : '扫码或选择来源重新授权'}</button></div>` : ''}
      </div>`)
    } else if (state === 'unavailable') {
      parts.push('<p class="helper">采集器尚未连接，请等待采集器就绪或先启动采集器后点击「刷新状态」。</p>')
    }
    stage.innerHTML = parts.join('')
  }

  function render(session) {
    sessionInfo = session || { state: 'unavailable' }
    onChange(sessionInfo)
    state = sessionInfo.state
    const connected = state === 'connected'
    const pending = state === 'pending'
    const labels = { connected: '抖音已登录', disconnected: '抖音未登录', pending: '等待抖音登录', unavailable: '采集器未连接' }
    trigger.textContent = connected ? '抖音账号' : pending ? '登录进度' : '抖音登录'
    trigger.title = [labels[state], sessionInfo.name].filter(Boolean).join(' · ')
    get('douyin-session-status').textContent = trigger.title || '正在读取登录状态…'
    get('douyin-session-message').textContent = sessionInfo.message || (pending ? '请在当前工作台完成授权。' : '')
    renderStage()
  }

  async function loadDialogState() {
    if (changing) return
    const token = ++revision
    checking = request('/douyin/session/sources').then(
      result => {
        if (revision !== token) return
        if (Array.isArray(result?.sources)) {
          sources = result.sources
          accounts = Array.isArray(result.accounts) ? result.accounts : []
          activeAccountId = result.activeAccountId ?? result.collectorStatus?.account?.id ?? null
          selectedSource = pickDefaultSource(sources)
          setError('')
          render(result.session || { state: 'unavailable' })
        } else {
          sources = []
          accounts = []
          activeAccountId = result?.accountId ?? null
          render(result)
        }
      },
      async error => {
        if (revision !== token) return
        if (error.status === 404) return refresh()
        sources = []
        accounts = []
        render({ state: 'unavailable', message: error.message })
      },
    ).finally(() => { if (revision === token) checking = null })
    return checking
  }

  function refresh() {
    if (changing || checking) return checking
    const token = ++revision
    checking = request('/douyin/session').then(
      result => { if (revision === token) render(result) },
      error => { if (revision === token) render({ state: 'unavailable', message: error.message }) },
    ).finally(() => { if (revision === token) checking = null })
    return checking
  }

  function startAppPolling() {
    stopPolling()
    if (selectedSource !== 'app') return
    const pollQr = () => request('/douyin/session/qrcode').then(
      res => {
        if (phase !== 'connecting') return
        qrcode = res?.qrcode ?? null
        renderStage()
      },
      () => {},
    )
    const pollVerify = () => request('/douyin/session/verification').then(
      res => {
        if (phase !== 'connecting') return
        const nextVerifying = res?.verifying === true
        const nextSms = res?.sms ?? null
        if (nextVerifying !== verifying || JSON.stringify(nextSms) !== JSON.stringify(sms)) {
          verifying = nextVerifying
          sms = nextSms
          renderStage()
        }
      },
      () => {},
    )
    void pollQr()
    void pollVerify()
    qrTimer = setInterval(pollQr, 1500)
    verifyTimer = setInterval(pollVerify, 1500)
  }

  async function startConnect({ fresh = false } = {}) {
    if (!selectedSource) return
    setError('')
    setNotice('')
    connectController?.abort()
    const controller = new AbortController()
    connectController = controller
    phase = 'connecting'
    candidate = null
    qrcode = null
    verifying = false
    sms = null
    smsCode = ''
    renderStage()
    startAppPolling()
    try {
      const result = await request('/douyin/session/connect', {
        method: 'POST',
        body: { browser: selectedSource, fresh, ...(activeAccountId ? { accountId: activeAccountId } : {}) },
        signal: controller.signal,
      })
      if (connectController !== controller || controller.signal.aborted) return
      stopPolling()
      candidate = result.candidate
      readPermissions = candidate?.readPermissions ? { videos: Boolean(candidate.readPermissions.videos), chat: Boolean(candidate.readPermissions.chat) } : { videos: true, chat: false }
      adopt = true
      phase = 'candidate'
      renderStage()
    } catch (error) {
      stopPolling()
      if (controller.signal.aborted) {
        if (phase === 'connecting') { phase = 'idle'; renderStage() }
        return
      }
      phase = 'idle'
      if (error.code === 'browser_debugging_required') setNotice(error.message)
      else setError(error.message || '抖音授权未完成，请重试。')
      renderStage()
    } finally {
      if (connectController === controller) connectController = null
    }
  }

  async function cancelAuthorization({ silent = false } = {}) {
    stopPolling()
    connectController?.abort()
    connectController = null
    const pendingId = candidate?.id
    candidate = null
    phase = 'idle'
    qrcode = null
    verifying = false
    sms = null
    smsCode = ''
    renderStage()
    if (pendingId) {
      await request('/douyin/session/cancel', { method: 'POST', body: { id: pendingId } }).catch(() => {})
    }
    if (!silent) setNotice('已取消本次抖音授权。')
  }

  async function confirmAuthorization() {
    if (!candidate || (!readPermissions.videos && !readPermissions.chat)) return
    setError('')
    setNotice('')
    phase = 'confirming'
    renderStage()
    const pendingCandidate = candidate
    try {
      const result = await request('/douyin/session/confirm', {
        method: 'POST',
        body: {
          id: pendingCandidate.id,
          readPermissions,
          adopt: Boolean(pendingCandidate.adoptable && adopt),
          ...(activeAccountId ? { accountId: activeAccountId } : {}),
        },
      })
      candidate = null
      phase = 'idle'
      if (Array.isArray(result.accounts)) accounts = result.accounts
      if (result.activeAccountId) activeAccountId = result.activeAccountId
      render(result)
      announce('已完成抖音授权，并同步到采集助手。')
      setNotice('已授权并同步至采集助手，可直接开始采集与搜索。')
      onAuthorized(result)
    } catch (error) {
      candidate = null
      phase = 'idle'
      setError(error.message || '同步授权到采集助手失败，请重试。')
      renderStage()
    }
  }

  stage?.addEventListener('click', event => {
    const sourceBtn = event.target.closest('[data-dy-source]')
    if (sourceBtn) {
      selectedSource = sourceBtn.dataset.dySource
      setError('')
      setNotice('')
      renderStage()
      return
    }
    const activateBtn = event.target.closest('[data-dy-activate]')
    if (activateBtn) {
      const accountId = activateBtn.dataset.dyActivate
      void withBusy(activateBtn, async () => {
        setError('')
        setNotice('')
        const result = await request('/douyin/session/activate', { method: 'POST', body: { accountId } })
        if (Array.isArray(result.accounts)) accounts = result.accounts
        activeAccountId = result.activeAccountId ?? accountId
        render(result)
        announce('已切换采集助手账号并同步到工作台。')
        onAuthorized(result)
      }).catch(error => setError(error.message))
      return
    }
    if (event.target.closest('[data-dy-start-auth]')) {
      void startConnect({ fresh: state === 'connected' && selectedSource === 'app' })
      return
    }
    if (event.target.closest('[data-dy-reveal]')) {
      const btn = event.target.closest('[data-dy-reveal]')
      void withBusy(btn, () => request('/douyin/session/login-window', { method: 'POST', body: {} })).catch(error => setError(error.message))
      return
    }
    const smsBtn = event.target.closest('[data-dy-sms]')
    if (smsBtn) {
      const smsAction = smsBtn.dataset.dySms
      void withBusy(smsBtn, async () => {
        setError('')
        const res = await request('/douyin/session/verification', { method: 'POST', body: { action: smsAction, code: smsCode } })
        if (!res?.ok) setError('当前验证页面未识别对应操作，请点击「在窗口里登录」完成。')
      }).catch(error => setError(error.message))
      return
    }
    if (event.target.closest('[data-dy-cancel-connect]')) {
      void cancelAuthorization()
      return
    }
    if (event.target.closest('[data-dy-confirm]')) {
      void confirmAuthorization()
      return
    }
    if (event.target.closest('[data-dy-cancel-candidate]')) {
      void cancelAuthorization()
      return
    }
    if (event.target.closest('[data-dy-switch-qr]')) {
      void startConnect({ fresh: true })
    }
  })

  stage?.addEventListener('change', event => {
    const perm = event.target.closest('[data-dy-perm]')
    if (perm) {
      readPermissions = { ...readPermissions, [perm.dataset.dyPerm]: perm.checked }
      renderStage()
      return
    }
    const adoptBox = event.target.closest('[data-dy-adopt]')
    if (adoptBox) {
      adopt = adoptBox.checked
      renderStage()
    }
  })

  stage?.addEventListener('input', event => {
    const input = event.target.closest('[data-dy-sms-input]')
    if (!input) return
    smsCode = input.value.replace(/\D/g, '').slice(0, 8)
    if (input.value !== smsCode) input.value = smsCode
    const submitBtn = stage.querySelector('[data-dy-sms="submit"]')
    if (submitBtn) submitBtn.disabled = !/^\d{4,8}$/.test(smsCode)
  })

  get('douyin-session-dialog')?.addEventListener('close', () => {
    if (phase !== 'idle' || candidate) void cancelAuthorization({ silent: true })
  })

  trigger.addEventListener('click', () => {
    setError('')
    setNotice('')
    dialog.show()
    void loadDialogState()
  })
  get('douyin-session-close').addEventListener('click', () => dialog.close())
  refreshBtn.addEventListener('click', event => withBusy(event.currentTarget, loadDialogState))
  action.addEventListener('click', () => withBusy(action, async () => {
    if (changing) return
    setError('')
    setNotice('')
    if (state !== 'connected' && state !== 'pending' && !sessionInfo.signedOut && sources.length > 0) {
      await startConnect({ fresh: false })
      return
    }
    changing = true
    checking = null
    revision++
    const cancel = state === 'pending'
    const logout = state === 'connected' || cancel
    try {
      const result = await request(`/douyin/session/${logout ? 'logout' : 'login'}`, { method: 'POST', body: {} })
      changing = false
      render(result)
      if (result.state === 'disconnected' && logout) announce(cancel ? '已取消登录。' : '已退出工作台的抖音账号。')
      else if (result.state === 'connected' && !logout) {
        announce('已恢复采集助手当前抖音账号。')
        onAuthorized(result)
      }
      if (sources.length > 0) void loadDialogState()
    } catch (error) {
      changing = false
      await refresh()
      setError(error.message)
      throw error
    }
  }))

  return {
    refresh,
    isPending: () => state === 'pending' || phase === 'connecting' || phase === 'candidate' || phase === 'confirming',
    dispose: () => {
      revision++
      stopPolling()
      connectController?.abort()
      dialog.dispose()
    },
  }
}
