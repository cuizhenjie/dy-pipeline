import React, { useEffect, useState } from 'react'
import { Button, Input } from '@douyinfe/semi-ui'
import { IconBookmark, IconRefresh, IconSearch, IconTick } from '@douyinfe/semi-icons'
import { clip, fromWork, fromTrend, matchingWords } from './ideas.mjs'

const format = n => n == null ? '未知' : n.toLocaleString('zh-CN')
const time = value => value ? new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''

function SourceList({ title, note, rows, empty, busy, onChoose, onFollow, brand }) {
  const [limit, setLimit] = useState(6)
  return <section className="source-list">
    <header><h3>{title}</h3><p>{note}</p></header>
    {rows.length === 0 && <div className="source-empty">{empty}</div>}
    {rows.slice(0, limit).map(row => {
      const follows = brand.keywords.includes(row.title)
      return <article key={row.id}>
        <h4>{row.title}</h4>
        <p>{row.metrics}</p>
        <div className="source-foot">
          {row.hits.length > 0 && <span className="match">匹配 {row.hits.slice(0, 2).join('、')}</span>}
          <div className="button-line">
            {onFollow && row.title.length <= 30 && <Button theme="borderless" size="small" type="tertiary" disabled={busy}
              icon={follows ? <IconTick aria-hidden="true"/> : <IconBookmark aria-hidden="true"/>} onClick={() => onFollow(row.title)}>
              {follows ? '取消关注' : '关注'}</Button>}
            <Button size="small" disabled={busy} onClick={() => onChoose(row.idea)}>转为选题</Button>
          </div>
        </div>
      </article>
    })}
    {limit < rows.length && <Button theme="borderless" onClick={() => setLimit(limit + 6)}>查看更多（还剩 {rows.length - limit} 条）</Button>}
  </section>
}

export function Trends({ brand, host, onChoose, onSave, busy }) {
  const [trends, setTrends] = useState(null)
  const [works, setWorks] = useState(null)
  const [query, setQuery] = useState('')
  const [confirm, setConfirm] = useState('')
  const [message, setMessage] = useState('')
  const [collecting, setCollecting] = useState(false)
  const [round, setRound] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const get = (path, apply) => host.request(path, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) apply(result) })
      .catch(e => { if (!controller.signal.aborted) apply({ error: e.message }) })
    setWorks(null)
    setTrends(null)
    get('/creator/trends' + (round ? '?refresh=1' : ''), setTrends)
    get('/works?sort=engagement_desc&limit=100', setWorks)
    return () => controller.abort()
  }, [host, round])

  const term = query.trim()
  const match = matchingWords(brand, term)
  const rank = rows => rows.filter(row => !term || row.hits.length > 0)
    .sort((a, b) => b.hits.length - a.hits.length)
  const live = rank((trends?.items || []).map(item => ({
    id: item.name, title: item.name, hits: match([item.name, item.category]),
    metrics: [item.board === 'rocketing' ? '上升榜' : '热点榜', item.rank > 0 && '第 ' + item.rank + ' 位',
      item.trend > 0 ? '排名上升' : item.trend < 0 ? '排名下降' : '', item.index > 0 && '指数 ' + format(item.index)].filter(Boolean).join(' · '),
    idea: fromTrend(item, brand, trends.updatedAt),
  })))
  const local = rank((works?.works || []).map(work => ({
    id: work.aweme_id, title: clip(work.caption, 90) || '作品 ' + work.aweme_id,
    hits: match([work.caption, ...(work.keywords || []), ...(work.topics_list || [])]),
    metrics: [work.author_nickname, '点赞 ' + format(work.digg_count), '评论 ' + format(work.comment_count), time(work.published_at)].filter(Boolean).join(' · '),
    idea: fromWork(work.aweme_id, work.caption, brand),
  })))
  function search(word) {
    setQuery(word)
    setConfirm('')
    setMessage('')
  }
  function follow(word) {
    const keywords = brand.keywords.includes(word) ? brand.keywords.filter(k => k !== word) : [...brand.keywords, word]
    if (keywords.length > 12) return setMessage('最多关注 12 个词。请先取消一个已关注的词。')
    setMessage('')
    onSave({ ...brand, keywords })
  }
  async function collect() {
    setCollecting(true)
    try {
      await host.request('/jobs/keyword-search', { method: 'POST', body: { keyword: confirm } })
      setMessage('已提交「' + confirm + '」的采集任务。完成后刷新查看本地作品。')
      setConfirm('')
    } catch (error) { setMessage(error.message) }
    finally { setCollecting(false) }
  }
  const available = trends?.status === 'ok'
  return <div className="radar">
    <div className="radar-search">
      <Input prefix={<IconSearch aria-hidden="true"/>} value={query} showClear maxLength={30} disabled={collecting}
        aria-label="筛选热点或添加关注词" placeholder="输入词语，筛选热点与本地作品" onChange={search}/>
      <Button type="tertiary" disabled={busy || !term} onClick={() => follow(term)}>{brand.keywords.includes(term) ? '取消关注' : '关注此词'}</Button>
      <Button disabled={!term || collecting} onClick={() => { setConfirm(term); setMessage('') }}>按词采集</Button>
      <Button theme="borderless" icon={<IconRefresh aria-hidden="true"/>} onClick={() => setRound(n => n + 1)}>刷新</Button>
    </div>
    <div className="button-line follow-terms">
      <span>关注词</span>
      {!brand.keywords.length && <span>输入行业词或竞品名，关注后会优先展示相关内容。</span>}
      {brand.keywords.map(word => <Button key={word} size="small" type={term === word ? 'primary' : 'tertiary'}
        disabled={collecting} onClick={() => search(term === word ? '' : word)}>{word}</Button>)}
      {term && <Button size="small" theme="borderless" disabled={collecting} onClick={() => search('')}>清除筛选</Button>}
    </div>
    {confirm && <div className="action-note">
      <span>提交「{confirm}」的作品采集任务？将使用已登录的抖音账号，如已启用计费，可能扣减套餐额度。</span>
      <div className="button-line"><Button theme="solid" loading={collecting} onClick={collect}>确认采集</Button>
        <Button type="tertiary" disabled={collecting} onClick={() => setConfirm('')}>取消</Button></div>
    </div>}
    {message && <div className="action-note" role="status">{message}<Button onClick={() => host.navigate('tasks')}>查看任务</Button></div>}
    <div className="source-columns">
      <SourceList title="抖音热榜" note={available ? [time(trends.updatedAt), '品牌相关优先'].filter(Boolean).join(' · ') : '登录抖音后读取当前榜单'}
        rows={live} brand={brand} busy={busy} onChoose={onChoose} onFollow={follow}
        empty={!trends ? '正在读取榜单…' : available ? '没有匹配的热点，试试其他词。' :
          <><p>{trends.error || '暂时无法读取热榜。可以先用本地作品或品牌选题起稿。'}</p>
            <Button type="tertiary" onClick={host.login}>检查登录状态</Button></>}/>
      <SourceList title="本地高互动作品" note="在库内互动靠前的 100 条作品中优先显示品牌相关内容"
        rows={local} brand={brand} busy={busy} onChoose={onChoose}
        empty={!works ? '正在读取作品…' : <><p>{works.error || (term ? '没有匹配的本地作品。' : '还没有作品。可以搜索作品，或从已有链接导入。')}</p>
          <Button type="tertiary" onClick={() => host.navigate('works')}>搜索作品</Button></>}/>
    </div>
  </div>
}
