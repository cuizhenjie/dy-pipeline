import { BrowserWindow, dialog, ipcMain, session, WebContentsView, type IpcMainInvokeEvent } from 'electron'
import { officialSearchIpc, type OfficialSearchResult } from '../shared/official-douyin-search'
import { readVisibleOfficialWorks } from './official-search-page'

const origin = 'https://www.douyin.com'
const toolbarHeight = 52
const world = 1739
const script = `(${readVisibleOfficialWorks.toString()})()`
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i

export function isRequestedSearch(href: string, query: string): boolean {
  try {
    const url = new URL(href)
    return url.origin === origin && !url.username && !url.password && url.pathname.startsWith('/search/') &&
      decodeURIComponent(url.pathname.slice('/search/'.length)) === query && url.searchParams.getAll('type').join(',') === 'video'
  } catch { return false }
}

export function departureStatus(href: string): 'unavailable' | 'login_required' | 'verification_required' {
  try {
    const url = new URL(href)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return 'unavailable'
    if ((url.hostname === 'www.douyin.com' || url.hostname === 'rmc.bytedance.com') && /\/(?:verifycenter|captcha|verify)(?:\/|$)/iu.test(url.pathname)) return 'verification_required'
    if (url.hostname === 'www.douyin.com' && /\/(?:passport|login)(?:\/|$)/iu.test(url.pathname)) return 'login_required'
  } catch { /* An unrelated destination carries no search evidence. */ }
  return 'unavailable'
}

export function officialSearchUrl(query: string): string | null {
  try { return origin + '/search/' + encodeURIComponent(query) + '?type=video' } catch { return null }
}

function controls(zh: boolean) {
  const copy = zh ? ['在下方核对抖音官方视频搜索结果', '读取当前页作品', '取消'] : ['Review the official Douyin video results below', 'Read visible works', 'Cancel']
  return `<!doctype html><html lang="${zh ? 'zh-CN' : 'en'}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'"><style>*{box-sizing:border-box}body{margin:0;font:14px system-ui;color:#20242c;background:#f7f8fa}header{height:${toolbarHeight}px;display:flex;align-items:center;gap:.75rem;padding:0 1rem}span{margin-right:auto}a{padding:7px 11px;border-radius:6px;color:inherit;text-decoration:none;border:1px solid #b4b8c2}a:first-of-type{background:#214fd0;color:white;border-color:transparent}</style><header><span>${copy[0]}</span><a href="https://dsh-search-control.invalid/read">${copy[1]}</a><a href="https://dsh-search-control.invalid/cancel">${copy[2]}</a></header></html>`
}

export function registerOfficialDouyinSearch(trust: (event: IpcMainInvokeEvent) => void, useChinese: () => boolean) {
  let active: { id: string; cancel: () => void } | null = null
  const partition = 'dsh-official-douyin-visible'
  let secured = false
  ipcMain.handle(officialSearchIpc.cancel, (event, id: unknown) => {
    trust(event)
    if (active && active.id === id) active.cancel()
  })
  ipcMain.handle(officialSearchIpc.read, (event, value: unknown, id: unknown): Promise<OfficialSearchResult> | OfficialSearchResult => {
    trust(event)
    const query = typeof value === 'string' ? value.trim() : ''
    const outcome = (status: OfficialSearchResult['status']): OfficialSearchResult => ({status, query, items: []})
    if (!query || query.length > 100 || /[\u0000-\u001f\u007f]/u.test(query) || query === '.' || query === '..' || typeof id !== 'string' || !uuid.test(id)) return outcome('unavailable')
    const target = officialSearchUrl(query)
    if (!target) return outcome('unavailable')
    if (active) return outcome('busy')
    if (!secured) {
      const isolated = session.fromPartition(partition)
      isolated.setPermissionCheckHandler(() => false)
      isolated.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
      isolated.on('will-download', e => e.preventDefault())
      secured = true
    }
    const zh = useChinese()
    const prefs = { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, disableDialogs: true, devTools: false }
    const win = new BrowserWindow({ title: zh ? '抖音官方视频搜索' : 'Official Douyin video search', width: 1120, height: 800, minWidth: 620, minHeight: 350, show: true, webPreferences: { ...prefs, partition: 'dsh-official-search-controls' } })
    const view = new WebContentsView({webPreferences: { ...prefs, partition }})
    const remote = view.webContents
    const owner = event.sender
    win.contentView.addChildView(view)
    const size = () => { const {width,height} = win.getContentBounds(); view.setBounds({x:0,y:toolbarHeight,width,height:Math.max(1,height-toolbarHeight)}) }
    size(); win.on('resize', size)
    return new Promise<OfficialSearchResult>(resolve => {
      let finished = false, reading = false
      const finish = (result: OfficialSearchResult) => {
        if (finished) return
        finished = true
        clearTimeout(expiry)
        owner.removeListener('destroyed', cancel)
        owner.removeListener('did-navigate', cancel)
        active = null
        if (!remote.isDestroyed()) remote.close({waitForBeforeUnload: false})
        if (!win.isDestroyed()) win.destroy()
        resolve(result)
      }
      const cancel = () => finish(outcome('cancelled'))
      const expiry = setTimeout(() => finish(outcome('timeout')), 4 * 60_000)
      active = {id, cancel}
      owner.once('destroyed', cancel)
      owner.once('did-navigate', cancel)
      win.once('closed', cancel)
      remote.once('render-process-gone', () => finish(outcome('unavailable')))
      const popups = () => ({action: 'deny'} as const)
      win.webContents.setWindowOpenHandler(popups)
      remote.setWindowOpenHandler(popups)
      function allowMainNavigation(e: {url: string;isMainFrame: boolean;preventDefault():void}) {
        if (e.isMainFrame && !isRequestedSearch(e.url, query) && departureStatus(e.url) === 'unavailable') {
          e.preventDefault()
          finish(outcome(departureStatus(e.url)))
        }
      }
      remote.on('will-navigate', allowMainNavigation)
      remote.on('will-redirect', allowMainNavigation)
      remote.on('did-navigate-in-page', (_e,url,main) => { if (main && !isRequestedSearch(url,query) && departureStatus(url) === 'unavailable') finish(outcome('unavailable')) })
      const acknowledgeGate = async (status: 'verification_required' | 'login_required') => {
        const login = status === 'login_required'
        const {response} = await dialog.showMessageBox(win, {
          type: 'info',
          message: zh ? (login ? '抖音要求登录。' : '抖音显示验证或访问限制。') : (login ? 'Douyin requires login.' : 'Douyin is showing verification or an access restriction.'),
          detail: zh ? '可留在官方页面按提示处理，再手动读取当前页。' : 'Use the official page to resolve it, then choose Read visible works again.',
          buttons: zh ? ['留在官方页', '返回工作台'] : ['Stay on official page', 'Return to workspace'],
          defaultId: 0, cancelId: 1
        })
        if (finished) return
        if (response === 1) finish(outcome(status))
        else reading = false
      }
      const read = async () => {
        if (reading || finished) return
        reading = true
        try {
          if (!isRequestedSearch(remote.getURL(),query)) {
            const state = departureStatus(remote.getURL())
            if (state === 'unavailable') finish(outcome(state))
            else await acknowledgeGate(state)
            return
          }
          const snapshot: ReturnType<typeof readVisibleOfficialWorks> = await remote.executeJavaScriptInIsolatedWorld(world, [{code: script}])
          if (finished) return
          if (!isRequestedSearch(remote.getURL(),query) || !isRequestedSearch(snapshot.url,query)) finish(outcome('unavailable'))
          else if (snapshot.status === 'login_required' || snapshot.status === 'verification_required') await acknowledgeGate(snapshot.status)
          else if ((snapshot.status === 'ok' || snapshot.status === 'empty') && snapshot.input !== null && snapshot.input !== query) finish(outcome('unavailable'))
          else finish({status:snapshot.status,query,items:snapshot.status === 'ok' ? snapshot.items : []})
        } catch { finish(outcome('unavailable')) }
      }
      win.webContents.on('will-navigate', e => {
        e.preventDefault()
        if (e.url === 'https://dsh-search-control.invalid/read') void read()
        if (e.url === 'https://dsh-search-control.invalid/cancel') cancel()
      })
      void win.loadURL('data:text/html;charset=UTF-8,' + encodeURIComponent(controls(zh))).catch(() => finish(outcome('unavailable')))
      void remote.loadURL(target).catch(() => finish(outcome('unavailable')))
    })
  })
}
