window.__ModuleLoader__.load({
  id: 'dsh-douyin-pipeline',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    function RadarIcon({ size = 18 } = {}) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, 'aria-hidden': true },
        h('path', { d: 'M12 3a9 9 0 1 0 9 9M12 7a5 5 0 1 0 5 5M12 12 21 3' }),
        h('circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor' }))
    }
    function apply(ctx) {
      const frames = new Set()
      let scheme = null
      let active = true
      const send = frame => { if (active && scheme) frame.contentWindow?.postMessage({ type: 'douyin:scheme', scheme }, location.origin) }
      ctx.effect(() => () => { active = false; frames.clear() })
      ctx.inject(['theme'], c => {
        const update = snap => { scheme = snap.active.colorScheme; frames.forEach(send) }
        update(c.theme.getTheme())
        c.on('theme/change', update)
      })
      function Panel() {
        const ref = React.useRef(null)
        React.useEffect(() => {
          const frame = ref.current
          if (frame) frames.add(frame)
          return () => frames.delete(frame)
        }, [])
        return h('iframe', { ref, src: '/douyin-pipeline/', title: '3COOL 企业自媒体工作台', onLoad: e => send(e.currentTarget),
          sandbox: 'allow-scripts allow-same-origin allow-downloads allow-forms allow-popups allow-popups-to-escape-sandbox',
          style: { width: '100%', height: '100%', border: 0, display: 'block', minHeight: 0 } })
      }
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'douyin', order: 7, label: () => '自媒体工作台' }, RadarIcon))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'douyin' }, Panel))
    }
    return { isPlugin: true, inject: ['slots'], apply }
  },
})
