// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { departureStatus, isRequestedSearch, officialSearchUrl } from '../src/main/official-douyin-search'
import { readVisibleOfficialWorks } from '../src/main/official-search-page'

vi.mock('electron', () => ({}))
const base = 'https://www.douyin.com/search/'
const query = '露营'
const canonical = base + encodeURIComponent(query) + '?type=video'

describe('official video search', () => {
  it('binds the origin, exact keyword and video tab to the requested search', () => {
    expect(officialSearchUrl('a\uD800')).toBeNull()
    expect(officialSearchUrl(query)).toBe(canonical)
    expect(isRequestedSearch(canonical, query)).toBe(true)
    expect(isRequestedSearch(base + 'A%2FB?type=video', 'A/B')).toBe(true)
    for (const url of [base+'野营?type=video', canonical+'&type=user', canonical.replace('video','user'), canonical.replace('www.', 'u@www.'), canonical.replace('www.douyin.com','www.douyin.com.example')]) expect(isRequestedSearch(url,query)).toBe(false)
    expect(departureStatus('https://www.douyin.com/passport/login')).toBe('login_required')
    expect(departureStatus('https://rmc.bytedance.com/verifycenter/captcha/')).toBe('verification_required')
    expect(departureStatus('https://unknown.example/login')).toBe('unavailable')
  })
})

describe('manual capture of rendered official search results', () => {
  const layout = new Map<Element, number>()
  let hit: (x: number) => Element | undefined
  beforeEach(() => {
    document.head.innerHTML = '<style>*{opacity:1}</style>'
    Object.defineProperty(HTMLElement.prototype,'innerText',{configurable:true,get(){return this.textContent ?? ''}})
    vi.spyOn(Element.prototype,'getBoundingClientRect').mockImplementation(function(this: Element) {
      if (!layout.has(this)) layout.set(this,layout.size * 10 + 10)
      const left = layout.get(this)!
      return {left,right:left+8,top:0,bottom:8,width:8,height:8,x:left,y:0,toJSON(){return {}}}
    })
    hit = (x) => [...layout].find(([,pos])=>pos+4===x)?.[0]
    Object.defineProperty(document,'elementFromPoint',{configurable:true,value:(x:number)=>hit(x) ?? null})
  })
  afterEach(() => {layout.clear();document.body.replaceChildren();vi.restoreAllMocks()})
  function fill(extra='') {
    document.body.innerHTML = `<main id="search-result-container"><ul><li><a href="https://www.douyin.com/video/123456"><h3>山间帐篷</h3></a><a data-e2e="search-card-topic" href="/hashtag/1">#露营</a></li><li><a href="https://www.douyin.com/note/234567">湖边夜晚</a></li><li hidden><a href="https://www.douyin.com/video/345678">隐藏卡</a></li><aside><a href="https://www.douyin.com/video/456789">推荐</a></aside></ul></main>${extra}`
  }
  it('returns visible video and note links with independent work topics', () => {
    fill()
    const {status,items}=readVisibleOfficialWorks()
    expect(status).toBe('ok')
    expect(items).toEqual([{id:'123456',title:'山间帐篷',topics:['露营'],url:'https://www.douyin.com/video/123456'},{id:'234567',title:'湖边夜晚',topics:[],url:'https://www.douyin.com/note/234567'}])
  })
  it('accepts hashtag captions and separate topics while excluding fully transparent ancestors', () => {
    document.body.innerHTML = `<main id="search-result-container"><ul>
      <li><a href="https://www.douyin.com/video/111111"><h3>#露营 #露营装备</h3></a></li>
      <li><a href="https://www.douyin.com/video/222222"><h3>#露营 出发去山顶</h3></a></li>
      <li><a href="https://www.douyin.com/video/333333"><img></a><span data-e2e="search-card-topic">#露营</span></li>
      <div style="opacity:0"><li><a href="https://www.douyin.com/video/444444"><h3>完全透明的卡</h3></a></li></div>
    </ul></main>`
    const { items } = readVisibleOfficialWorks()
    expect(items.map(({id,title,topics}) => ({id,title,topics}))).toEqual([
      {id:'111111',title:'#露营 #露营装备',topics:['露营','露营装备']},
      {id:'222222',title:'#露营 出发去山顶',topics:['露营']},
      {id:'333333',title:'',topics:['露营']}
    ])
  })
  it.each([['<div aria-modal="true">扫码登录</div>','login_required'],['<div role="dialog">请完成安全验证</div>','verification_required'],['<div role="dialog">其他弹窗</div>','unavailable'],['<div role="alert">当前访问过于频繁，请稍后再试</div>','verification_required'],['<p>请完成安全验证</p>','verification_required']])('rejects obscured cards when a dialog is present', (dialog,state) => {
    fill(dialog)
    expect(readVisibleOfficialWorks()).toMatchObject({status:state,items:[]})
  })
  it('excludes nested invisible labels, uncategorized links and comments from work evidence', () => {
    document.body.innerHTML = `<main id="search-result-container"><a href="https://www.douyin.com/video/123455">孤立链接</a>
      <section data-e2e="comment-list"><article><a href="https://www.douyin.com/video/123456">评论内作品</a></article></section>
      <article><a href="https://www.douyin.com/video/223456"><h3>可见标题<span style="opacity:0">#不可见</span></h3></a></article></main>`
    expect(readVisibleOfficialWorks().items).toEqual([{id:'223456',title:'可见标题',topics:[],url:'https://www.douyin.com/video/223456'}])
  })
  it('distinguishes an explicit empty result from an unrecognized page', () => {
    document.body.innerHTML='<main id="search-result-container">暂无搜索结果</main>'
    expect(readVisibleOfficialWorks().status).toBe('empty')
    document.body.innerHTML='<main>广告推荐</main>'
    expect(readVisibleOfficialWorks().status).toBe('unavailable')
  })
})
