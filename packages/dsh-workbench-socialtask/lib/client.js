/**
 * 社交任务工作台 · 客户端入口。
 *
 * 整页承载 SocialTask（https://gwjs8n2vzk.coze.site）。该站点返回
 * `X-Frame-Options: DENY`，普通 iframe 会被浏览器拒绝。
 *
 * DSH Desktop 主窗口启用了 webviewTag，但只为“浏览器租约”放行 guest：
 * 直接给 <webview> 设置 https 地址会被 will-attach-webview 拒绝，表现为
 * 永久停留在载入中。因此优先通过 window.dshDesktop.browser 申请租约，
 * 先加载 about:blank#<lease> 完成挂载，再用 loadURL 导航到业务站点。
 * 没有租约桥的宿主退回直接加载，并在不可用时给出明确提示。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workbench-socialtask',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const PAGE_URL = 'https://gwjs8n2vzk.coze.site'
    const TITLE = '社交任务工作台'
    const WORKSPACE = 'socialtask-workbench'
    const RESERVATION_PREFIX = 'about:blank#'

    const styles = {
      root: {
        display: 'flex', flexDirection: 'column', width: '100%', height: '100%',
        minWidth: 0, minHeight: 0, boxSizing: 'border-box',
        background: '#0f1115', color: '#e6e8eb'
      },
      toolbar: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        flexWrap: 'wrap', gap: '8px 12px', flex: '0 0 auto', minHeight: 44,
        padding: '6px 12px', boxSizing: 'border-box', position: 'relative', zIndex: 2,
        borderBottom: '1px solid rgba(128, 132, 140, 0.28)',
        background: 'rgba(15, 17, 21, 0.96)'
      },
      brand: { display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0, flex: '1 1 200px' },
      title: {
        fontSize: 13, fontWeight: 600, lineHeight: 1.4, minWidth: 0,
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
      },
      status: { fontSize: 11, whiteSpace: 'nowrap', color: 'rgba(230, 232, 235, 0.55)' },
      actions: { display: 'flex', alignItems: 'center', gap: 8, flex: '0 0 auto' },
      button: {
        appearance: 'none', fontFamily: 'inherit', fontSize: 12, lineHeight: '18px',
        padding: '5px 10px', borderRadius: 7, cursor: 'pointer',
        color: '#e6e8eb', background: 'rgba(255, 255, 255, 0.06)',
        border: '1px solid rgba(128, 132, 140, 0.36)'
      },
      link: {
        display: 'inline-flex', alignItems: 'center', fontFamily: 'inherit',
        fontSize: 12, lineHeight: '18px', padding: '5px 10px', borderRadius: 7,
        cursor: 'pointer', color: 'rgba(230, 232, 235, 0.86)', textDecoration: 'none',
        border: '1px solid rgba(128, 132, 140, 0.28)'
      },
      stage: {
        position: 'relative', display: 'flex', flex: '1 1 auto',
        minWidth: 0, minHeight: 0
      },
      host: { display: 'flex', flex: '1 1 auto', minWidth: 0, minHeight: 0 },
      loadingPill: {
        position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)',
        padding: '4px 10px', borderRadius: 999, fontSize: 11, pointerEvents: 'none',
        color: 'rgba(230, 232, 235, 0.8)', background: 'rgba(15, 17, 21, 0.82)',
        border: '1px solid rgba(128, 132, 140, 0.28)'
      },
      overlay: {
        position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
        justifyContent: 'center', padding: 24, background: 'rgba(8, 10, 13, 0.65)'
      },
      card: {
        display: 'flex', flexDirection: 'column', gap: 10, width: '100%',
        maxWidth: 420, padding: '18px 20px', borderRadius: 12, boxSizing: 'border-box',
        background: '#171a20', border: '1px solid rgba(128, 132, 140, 0.32)',
        boxShadow: '0 18px 40px rgba(0, 0, 0, 0.35)'
      },
      cardTitle: { fontSize: 14, fontWeight: 600 },
      cardText: { margin: 0, fontSize: 12, lineHeight: 1.6, color: 'rgba(230, 232, 235, 0.72)' },
      cardActions: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 2 }
    }

    const STATUS = {
      loading: '载入中',
      ready: '已连接',
      error: '载入失败',
      unsupported: '不可内嵌'
    }

    function ExternalLink({ style }) {
      return h('a', {
        href: PAGE_URL, target: '_blank', rel: 'noreferrer', style: style || styles.link,
        title: '在系统浏览器中打开 SocialTask'
      }, '在浏览器打开')
    }

    function BusinessPanel() {
      const [phase, setPhase] = React.useState('loading')
      const [failure, setFailure] = React.useState('')
      const [attempt, setAttempt] = React.useState(0)
      const stageRef = React.useRef(null)

      React.useEffect(() => {
        const stage = stageRef.current
        if (!stage) return undefined
        setPhase('loading')
        setFailure('')
        let disposed = false

        const failed = (event) => {
          if (event && event.isMainFrame === false) return
          if (event && event.errorCode === -3) return
          if (disposed) return
          setFailure((event && event.errorDescription) || '网络或服务暂时不可用')
          setPhase('error')
        }

        const bridge = typeof globalThis === 'object' && globalThis.dshDesktop ? globalThis.dshDesktop.browser : undefined
        if (bridge && typeof bridge.acquire === 'function') {
          let lease = ''
          let navigated = false
          const guest = document.createElement('webview')
          guest.style.cssText = 'display:flex;width:100%;height:100%;min-width:0;min-height:0;border:0;background:#ffffff'
          guest.addEventListener('dom-ready', () => {
            if (disposed || navigated) return
            navigated = true
            guest.loadURL(PAGE_URL).catch((error) => {
              if (disposed) return
              setFailure(String((error && error.message) || error))
              setPhase('error')
            })
          })
          guest.addEventListener('did-finish-load', () => {
            if (disposed || !navigated) return
            try {
              if (String(guest.getURL()).indexOf('http') !== 0) return
            } catch (error) {
              return
            }
            setPhase('ready')
          })
          guest.addEventListener('did-fail-load', failed)
          bridge.acquire(WORKSPACE).then((reservation) => {
            if (disposed) {
              void bridge.release(reservation.lease).catch(() => undefined)
              return
            }
            lease = reservation.lease
            guest.setAttribute('partition', reservation.partition)
            guest.setAttribute('src', RESERVATION_PREFIX + reservation.lease)
            stage.appendChild(guest)
          }).catch((error) => {
            if (disposed) return
            setFailure('无法申请内嵌浏览器租约：' + String((error && error.message) || error))
            setPhase('error')
          })
          return () => {
            disposed = true
            guest.remove()
            if (lease) void bridge.release(lease).catch(() => undefined)
          }
        }

        // 没有租约桥的宿主：只有放开了 webviewTag 的版本才会成功。
        const legacy = document.createElement('webview')
        if (typeof legacy.loadURL !== 'function') {
          setPhase('unsupported')
          return undefined
        }
        legacy.style.cssText = 'display:flex;width:100%;height:100%;min-width:0;min-height:0;border:0;background:#ffffff'
        legacy.addEventListener('dom-ready', () => { if (!disposed) setPhase('ready') })
        legacy.addEventListener('did-finish-load', () => { if (!disposed) setPhase('ready') })
        legacy.addEventListener('did-fail-load', failed)
        stage.appendChild(legacy)
        legacy.setAttribute('src', PAGE_URL)

        return () => {
          disposed = true
          legacy.remove()
        }
      }, [attempt])

      const reload = React.useCallback(() => setAttempt((value) => value + 1), [])

      return h('div', { style: styles.root },
        h('header', { 'data-dsh-workbench-toolbar': '', style: styles.toolbar },
          h('div', { style: styles.brand },
            h('span', { style: styles.title, title: TITLE }, TITLE),
            h('span', { style: styles.status }, STATUS[phase] || '')
          ),
          h('div', { style: styles.actions },
            h('button', {
              type: 'button', onClick: reload, style: styles.button,
              title: '重新载入 SocialTask 页面'
            }, '重新加载'),
            h(ExternalLink, null)
          )
        ),
        h('div', { style: styles.stage },
          h('div', { ref: stageRef, style: styles.host }),
          phase === 'loading'
            ? h('div', { style: styles.loadingPill }, '正在载入 SocialTask…')
            : null,
          phase === 'error'
            ? h('div', { style: styles.overlay },
              h('div', { style: styles.card },
                h('span', { style: styles.cardTitle }, 'SocialTask 页面载入失败'),
                h('p', { style: styles.cardText }, failure),
                h('div', { style: styles.cardActions },
                  h('button', { type: 'button', onClick: reload, style: styles.button }, '重试'),
                  h(ExternalLink, null)
                )
              )
            )
            : null,
          phase === 'unsupported'
            ? h('div', { style: styles.overlay },
              h('div', { style: styles.card },
                h('span', { style: styles.cardTitle }, '当前 DSH Desktop 未启用内嵌浏览器'),
                h('p', { style: styles.cardText },
                  '这个版本没有启用内嵌页面所需的 webview，无法在工作台内整页打开 SocialTask。'),
                h('div', { style: styles.cardActions }, h(ExternalLink, null))
              )
            )
            : null
        )
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.desktopWorkbenches.register({
        title: TITLE,
        description: '在 DSH 内整页使用 SocialTask：登录、人员、内容、批次、工单、SLA、报表都在同一页面完成。',
        panelTitle: TITLE,
        customFrame: true,
        headerLayout: 'compact'
      }, BusinessPanel))
    }

    return { apply, inject: ['desktopWorkbenches'] }
  }
})
