import type { OfficialSearchItem } from '../shared/official-douyin-search'

/** Runs in an isolated world of the official page, only when the user chooses Read. Keep it self-contained. */
export function readVisibleOfficialWorks() {
  function visible(element: Element) {
    if (!(element instanceof HTMLElement) || element.closest('[hidden],[inert],[aria-hidden="true"]')) return false
    if (typeof element.checkVisibility === 'function' && !element.checkVisibility({opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true})) return false
    for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.opacity === '0' || style.contentVisibility === 'hidden') return false
    }
    const rect = element.getBoundingClientRect()
    const css = getComputedStyle(element)
    return css.display !== 'none' && css.visibility === 'visible' && Number(css.opacity) > 0 && rect.width > 0 && rect.height > 0 &&
      rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth
  }
  function unobscured(element: Element) {
    if (!visible(element)) return false
    const r = element.getBoundingClientRect()
    const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2
    const y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2
    const hit = document.elementFromPoint(x, y)
    return Boolean(hit && element.contains(hit))
  }
  function visibleLabel(element: HTMLElement) {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
    const parts: string[] = []
    let node: Node | null
    for (let count = 0; count < 120 && (node = walker.nextNode()); count++) {
      const parent = node.parentElement
      if (!parent || !visible(parent) || parent.closest('[data-e2e*="author"],[data-e2e*="comment"],aside')) continue
      const text = node.textContent?.trim()
      if (text) parts.push(text)
    }
    return parts.join(' ').slice(0, 1200)
  }
  const items: OfficialSearchItem[] = []
  const searchInput = Array.from(document.querySelectorAll<HTMLInputElement>('input[role="searchbox"],input[data-e2e*="search"],input[placeholder*="搜索"]')).find(visible)
  const input = searchInput?.value.trim() || null
  const result = (status: 'ok' | 'empty' | 'verification_required' | 'login_required' | 'unavailable') => ({status, items, url: location.href, input})
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>('dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"],[data-e2e*="login-panel"],[data-e2e*="login-modal"],#captcha_container,.captcha-verify-container'))
    .filter(visible)
  const alerts = Array.from(document.querySelectorAll<HTMLElement>('[role="alert"],[data-e2e="access-restriction"]')).filter(el =>
    visible(el) && !el.closest('li,article,[data-e2e="scroll-item"],[data-e2e="search-card"],[data-e2e="search-result-card"],[data-e2e*="comment"]'))
  const notices = [...dialogs, ...alerts]
  const verifyFrame = Array.from(document.querySelectorAll('iframe[src*="/verifycenter/"],iframe[src*="captcha"],#captcha_container,.captcha-verify-container')).some(visible)
  if (verifyFrame || notices.some(el => /请.{0,5}完成.{0,6}验证|安全验证|访问受限|滑动验证|访问过于频繁/u.test(el.innerText))) return result('verification_required')
  if (notices.some(el => /扫码登录|登录后|登录抖音|手机号登录|验证码登录/u.test(el.innerText))) return result('login_required')
  if (dialogs.length) return result('unavailable')
  // Some full-page notices have no ARIA role. Ignore all works and controls while looking for a visible, explicit restriction.
  const noticesOutsideCards = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT, {acceptNode(node) {
    const el = node as Element
    if (el.matches('li,article,nav,aside,a,script,style,input,textarea,form,[contenteditable],[data-e2e="scroll-item"],[data-e2e*="search-card"],[data-e2e="search-result-card"],[data-e2e*="comment"]')) return NodeFilter.FILTER_REJECT
    return NodeFilter.FILTER_ACCEPT
  }})
  for (let i = 0; i < 800; i++) {
    const el = noticesOutsideCards.nextNode() as HTMLElement | null
    if (!el) break
    if (el.childElementCount || !/^(?:请.{0,4}完成.{0,5}(?:安全|滑动)?验证|(?:当前|你的|您的)?访问(?:受限|过于频繁))(?:[。！!，,：:\s]|$)/u.test(el.textContent?.trim() || '')) continue
    if (unobscured(el)) return result('verification_required')
  }

  const scopes = Array.from(document.querySelectorAll<HTMLElement>('#search-result-container,#search-result,[data-e2e="search-result"],[data-e2e="search-result-list"],[data-e2e="search-video-result"],[data-e2e="search-result-container"]')).filter(visible)
  if (!scopes.length) return result('unavailable')
  const seen = new Set<string>()
  for (const scope of scopes) {
    const links = scope.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"],a[href*="/note/"]')
    for (const link of Array.from(links).slice(0, 200)) {
      if (items.length >= 30) break
      if (!unobscured(link) || link.closest('aside,nav,[data-e2e*="recommend"],[data-e2e*="comment"],[aria-label*="推荐"],[aria-label*="评论"]')) continue
      let target: URL
      try {target = new URL(link.href)} catch {continue}
      const match = /^\/(video|note)\/(\d{5,30})\/?$/u.exec(target.pathname)
      const id = match?.[2]
      if (target.origin !== 'https://www.douyin.com' || target.username || target.password || !id || seen.has(id)) continue
      const parent = link.closest('li,article,[data-e2e="scroll-item"],[data-e2e="search-result-card"],[data-e2e="search-card"]')
      if (!parent || !scope.contains(parent)) continue
      const siblings = parent.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"],a[href*="/note/"]')
      const singleWork = siblings && Array.from(siblings).every(a => {
        try { return new URL(a.href).pathname.replace(/\/$/u, '') === target.pathname.replace(/\/$/u, '') } catch { return false }
      })
      const card = singleWork ? parent : link
      const titleSelector = '[data-e2e="video-desc"],[data-e2e="search-card-title"],[data-e2e="search-video-title"],h2,h3'
      const caption = card && scope.contains(card) ? Array.from(card.querySelectorAll<HTMLElement>(titleSelector)).find(unobscured) : undefined
      // A bare author link or counts on the cover cannot attest to a work's title.
      const bareLabel = link.childElementCount === 0 && !link.closest('[data-e2e*="author"],[data-e2e*="user-name"]') ? link.innerText.trim() : ''
      const captionText = caption ? visibleLabel(caption) : bareLabel
      const lines = captionText.split('\n').map(v => v.trim()).filter(Boolean)
      const title = lines.find(v => !/^(?:@|\d[\d:.万w,]*$|图文$|视频$|播放$)/iu.test(v))?.slice(0, 600) ?? ''
      const labels = [captionText]
      if (card && scope.contains(card)) {
        const topicSelector = '[data-e2e="search-card-topic"],[data-e2e="video-topic"],[data-e2e="hashtag"],a[href*="/hashtag/"],a[href*="/challenge/"]'
        for (const tag of Array.from(card.querySelectorAll<HTMLElement>(topicSelector)).slice(0, 40)) {
          if (!tag.closest('[data-e2e*="author"],[data-e2e*="comment"],[data-e2e*="recommend"],aside') && unobscured(tag)) labels.push(visibleLabel(tag))
        }
      }
      const topics = Array.from(new Set((labels.join(' ').match(/#[\p{L}\p{N}_-]+/gu) || []).map(tag => tag.slice(1)))).slice(0, 20)
      if (!title && !topics.length) continue
      seen.add(id)
      items.push({id, title, topics, url: 'https://www.douyin.com' + target.pathname.replace(/\/$/u, '')})
    }
  }
  if (items.length) return result('ok')
  const empty = scopes.some(scope => /没有找到相关(?:视频|作品|结果)|暂无(?:相关)?搜索结果|未找到相关(?:作品|视频|结果)/u.test(scope.innerText))
  return result(empty ? 'empty' : 'unavailable')
}
