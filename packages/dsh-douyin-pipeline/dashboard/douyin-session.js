import { Modal, setDisabled } from './components.js'

export function createDouyinSession({ request, withBusy, announce, onChange = () => {} }) {
  const get = id => document.getElementById(id)
  const trigger = get('douyin-account')
  const action = get('douyin-session-action')
  const dialog = Modal(get('douyin-session-dialog'))
  let state = 'loading', revision = 0, changing = false, checking = null

  function render(session) {
    onChange(session)
    state = session.state
    const connected = state === 'connected'
    const pending = state === 'pending'
    const labels = { connected: '抖音已登录', disconnected: '抖音未登录', pending: '等待抖音登录', unavailable: '采集器未连接' }
    trigger.textContent = connected ? '抖音账号' : pending ? '登录进度' : '抖音登录'
    trigger.title = [labels[state], session.name].filter(Boolean).join(' · ')
    get('douyin-session-status').textContent = trigger.title
    get('douyin-session-message').textContent = session.message || (pending ? '请在抖音登录窗口完成验证。' : '')
    action.textContent = connected ? '退出工作台账号' : pending ? '取消登录' : session.signedOut ? '使用采集助手当前账号登录' : '登录抖音'
    setDisabled(action, changing || state === 'loading')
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

  trigger.addEventListener('click', () => { dialog.show(); void refresh() })
  get('douyin-session-close').addEventListener('click', () => dialog.close())
  get('douyin-session-refresh').addEventListener('click', event => withBusy(event.currentTarget, refresh))
  get('douyin-session-manage').addEventListener('click', event => withBusy(event.currentTarget, async () => {
    const result = await request('/douyin/session/open', { method: 'POST', body: {} })
    announce(result.message || '已打开采集助手账号管理。')
  }))
  action.addEventListener('click', () => withBusy(action, async () => {
    if (changing) return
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
    } catch (error) {
      changing = false
      await refresh()
      get('douyin-session-message').textContent = error.message
      throw error
    }
  }))
  return { refresh, isPending: () => state === 'pending', dispose: () => { revision++; dialog.dispose() } }
}
