import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input, TextArea, Radio, RadioGroup } from '@douyinfe/semi-ui'
import { IconRefresh, IconSearch } from '@douyinfe/semi-icons'
import { blockedWords } from '../../lib/creator-words.js'
import { makeLayer } from './editor.jsx'
import './editor-assets.css'

const rightsLabels = { reference: '仅供参考', owned: '自有素材', licensed: '已获授权' }
const types = { all: '全部', image: '图片', video: '视频', audio: '音频', archive: '压缩包', other: '其他' }
const pageSize = 12
const fileUrl = (host, item, action = 'preview') => host.api + '/downloads/' + encodeURIComponent(item.download_id) + '/' + action

function canUse(item, pick, target) {
  if (pick === 'reference') return item.available && item.kind === 'video'
  if (!item.available || !['owned', 'licensed'].includes(item.rights)) return false
  if (pick === 'audio') return item.kind === 'audio'
  if (item.kind === 'audio') return !pick || item.download_id === target
  return ['video', 'image'].includes(item.kind) && !/image\/gif/i.test(item.mime_type || '')
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    if (!file?.size || file.size > 24 * 1024 ** 2) return reject(Error('请选择非空文件，单个文件最大 24 MB。'))
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = reader.onabort = () => reject(Error('文件读取失败，请重新选择。'))
    reader.readAsDataURL(file)
  })
}

function parseTags(text) {
  const tags = Array.from(new Set(text.split(/[,，、;；\n]/u).map(v => v.trim()).filter(Boolean)))
  if (tags.length > 8 || tags.some(v => v.length > 20)) throw Error('最多 8 个标签，每个不超过 20 个字。')
  return tags
}

function MediaPreview({ item, host }) {
  const src = fileUrl(host, item)
  if (!item.available) return <p>本地文件不可用，请重新导入。</p>
  if (item.kind === 'video') return <video controls playsInline preload="metadata" src={src}/>
  if (item.kind === 'audio') return <audio controls preload="metadata" src={src}/>
  if (item.kind === 'image') return <img src={src} alt={item.title}/>
  return <p>此类型可下载到本地查看。</p>
}

function AssetForm({ mode, item, host, brand, pick, disabled, onUse, cancel, saved, target }) {
  const card = mode === 'card'
  const [metadataVersion] = useState(() => item?.metadataVersion)
  const [conflict, setConflict] = useState('')
  const [title, setTitle] = useState('')
  const [copy, setCopy] = useState('')
  const [file, setFile] = useState(null)
  const [rights, setRights] = useState(item?.rights || (card ? 'owned' : 'reference'))
  const [tags, setTags] = useState(item?.tags?.join('，') ?? (card ? '原创图卡' : ''))
  const [removing, setRemoving] = useState(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState('')
  const guard = useRef(false)
  const blocked = card ? blockedWords(brand, [title, copy]) : []
  const image = useMemo(() => card && copy.trim() ? makeLayer({ copy }, title.trim(), 0, 1, true) : '', [card, title, copy])
  const accept = pick === 'reference' ? '.mp4' : pick === 'audio' ? '.mp3' : pick === 'choose' ? '.jpg,.jpeg,.png,.mp4' : '.jpg,.jpeg,.png,.mp4,.mp3'
  const dirty = item && (item.tags.join('，') !== tags || item.rights !== rights)
  async function run(fn) {
    if (guard.current || disabled) return
    guard.current = true
    setWorking(true)
    setError('')
    try { await fn() }
    catch (e) { if (e.name !== 'AbortError') setError(e.message || '操作失败，请重试。') }
    finally { guard.current = false; setWorking(false) }
  }
  function save() {
    if (conflict || blocked.length) return
    run(async () => {
      const body = { rights, tags: parseTags(tags) }
      if (item) {
        try {
          await host.request('/creator/media/' + item.download_id, { method: 'PATCH', body: { ...body, metadataVersion } })
        } catch (e) {
          if (e.status !== 409) throw e
          setConflict(e.message || '素材已更新或正在处理中。')
          return
        }
        saved(item.download_id, '标签与使用权限已保存。')
      } else {
        if (card && !image) throw Error('请先填写图卡正文。')
        if (!card && !file) throw Error('请先选择本地文件。')
        if (!card && !accept.split(',').some(ext => file.name.toLowerCase().endsWith(ext))) throw Error('请使用支持的文件格式。')
        body.name = card ? (title.trim() || copy.trim().slice(0, 18)).replace(/[\\/]/g, '_') + '.png' : file.name
        body.base64 = card ? image : await readFile(file)
        const result = await host.request('/creator/import', { method: 'POST', body })
        saved(result.id, '已定位库内素材。重复导入会保留原有权限与标签。')
      }
    })
  }
  const locked = working || disabled || !!conflict
  return <div className="as-form">
    <div className="section-top">
      <h3>{item ? item.title : card ? '制作竖屏图卡' : '导入本地素材'}</h3>
      <Button type="tertiary" theme="borderless" disabled={working} onClick={cancel}>返回列表</Button>
    </div>
    <div className="as-fields">
      {item && <div className="as-preview"><MediaPreview host={host} item={item}/></div>}
      {card && <div className="as-preview">{image ? <img src={'data:image/png;base64,' + image} alt="图卡预览"/> : <p>输入正文，预览 9:16 图卡</p>}</div>}
      <div className="as-controls">
        {card && <>
          <label>图卡标题<Input maxLength={32} value={title} disabled={locked} onChange={setTitle} placeholder="品牌或系列名称"/></label>
          <label>图卡正文<TextArea value={copy} maxLength={100} rows={3} disabled={locked} onChange={setCopy} placeholder="写下一句要传达的话"/></label>
        </>}
        {mode === 'import' && <>
          <label>选择文件<input type="file" accept={accept} disabled={locked} onChange={e => setFile(e.target.files[0])}/></label>
          <p>支持 {accept.replace(/\./g, '').toUpperCase().split(',').join('、')}，单个文件最多 24 MB。</p>
        </>}
        <label>标签<Input value={tags} maxLength={200} disabled={locked} onChange={setTags} placeholder="用逗号分开，如 产品、实拍"/></label>
        {!card && <>
          <strong>使用权限</strong>
          <RadioGroup aria-label="使用权限" value={rights} disabled={locked} onChange={e => setRights(e.target.value)}>
            {Object.entries(rightsLabels).map(([key, name]) => <Radio key={key} value={key}>{name}</Radio>)}
          </RadioGroup>
          <p>{rights === 'reference' ? '仅供参考的素材不能合成。视频仍可用于拆解节奏。' : '请确认你有权在品牌视频中使用该素材。'}</p>
        </>}
        {error && <p className="creator-error" role="alert">{error}</p>}
        {blocked.length > 0 && <p className="creator-error" role="alert">图卡含品牌禁用词「{blocked.join('、')}」，请修改标题或正文后再入库。</p>}
        {conflict ? <div className="button-line">
          <p className="creator-error" role="alert">{conflict} 本次修改未保存。重新加载会放弃当前修改，请先复制需要保留的内容。</p>
          <Button disabled={working} onClick={() => saved(item.download_id, '已重新读取素材，请核对最新标签和权限。')}>重新加载素材</Button>
        </div> : removing ? <div className="button-line">
          <span>确定移除库内文件？此操作无法撤销。</span>
          <Button type="danger" loading={working} disabled={disabled} onClick={() => run(async () => {
            await host.request('/downloads/' + item.download_id, { method: 'DELETE' })
            saved(null, '已从素材库移除。')
          })}>确认删除</Button>
          <Button type="tertiary" disabled={working} onClick={() => setRemoving(false)}>取消</Button>
        </div> : <div className="button-line">
          {item && canUse(item, pick, target) && !dirty && <Button theme="solid" disabled={locked} onClick={() => onUse(item)}>{pick === 'reference' ? '拆解此视频' : pick ? '使用此素材' : '用于创作'}</Button>}
          {(!item || dirty) && <Button theme="solid" disabled={disabled || blocked.length > 0 || (card ? !image : !item && !file)} loading={working} onClick={save}>
            {item ? '保存修改' : card ? '图卡存入素材库' : '导入素材库'}
          </Button>}
          {pick !== 'reference' && item?.available && item.kind === 'video' && <Button disabled={locked || dirty} onClick={() => run(() => host.openMaterial(item))}>拆解视频</Button>}
          {item?.available && <a href={fileUrl(host, item, 'file')} download>下载</a>}
          {item && !pick && <Button type="danger" theme="borderless" disabled={locked} onClick={() => setRemoving(true)}>删除</Button>}
        </div>}
      </div>
    </div>
  </div>
}

export function AssetShelf({ host, brand, onUse, intent, pick, disabled = false }) {
  const target = intent?.materialId
  const [panel, setPanel] = useState(() => target ? { id: target } : null)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState(pick === 'reference' ? 'video' : pick === 'audio' ? 'audio' : 'all')
  const [offset, setOffset] = useState(0)
  const [version, setVersion] = useState(0)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const filters = pick === 'choose' ? ['all', 'video', 'image'] : ['all', 'video', 'image', 'audio']
  function change(next, info = '') {
    setPanel(next)
    setResult(null)
    setError('')
    setNotice(info)
    setVersion(n => n + 1)
  }
  useEffect(() => {
    if (panel?.mode) return
    const controller = new AbortController()
    const id = panel?.id
    setResult(null)
    setError('')
    const params = new URLSearchParams({ status: 'completed', q: id || query.trim(), kind: id ? 'all' : kind, limit: String(pageSize), offset: String(id ? 0 : offset) })
    const timer = setTimeout(async () => {
      try {
        const page = await host.request('/materials?' + params, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (id && !page.items.some(row => row.download_id === id)) throw Error('素材已被移除或尚未完成。')
        if (!id && offset > 0 && !page.items.length) return setOffset(0)
        setResult(page)
      } catch (e) { if (!controller.signal.aborted) setError(e.message) }
    }, !id && query ? 220 : 0)
    return () => { clearTimeout(timer); controller.abort() }
  }, [panel, kind, offset, query, version, host])
  const selected = panel?.id && result?.items.find(item => item.download_id === panel.id)
  const rows = result?.items.filter(row => pick !== 'choose' || ['video', 'image'].includes(row.kind)) || []
  const cancel = () => change(null)
  if (panel?.mode || selected) return <div className="as-shelf">
    {notice && <p role="status">{notice}</p>}
    <AssetForm key={selected?.download_id || panel.mode} item={selected} mode={panel.mode} host={host} brand={brand} disabled={disabled}
      onUse={onUse} pick={pick} target={target} cancel={cancel} saved={(id, info) => change(id ? { id } : null, info)}/>
  </div>
  return <section className="as-shelf">
    {!panel && <>
      <div className="section-top">
        <div className="as-search"><Input value={query} onChange={v => { setQuery(v); setOffset(0) }} aria-label="查找素材" placeholder="搜标题、文件名或标签" prefix={<IconSearch/>} showClear/></div>
        <div className="button-line">
          <Button type="tertiary" theme="borderless" aria-label="刷新素材" icon={<IconRefresh/>} onClick={() => change(null)}/>
          {pick !== 'reference' && pick !== 'audio' && <Button disabled={disabled} onClick={() => change({ mode: 'card' })}>制作图卡</Button>}
          <Button disabled={disabled} theme="solid" onClick={() => change({ mode: 'import' })}>导入本地素材</Button>
        </div>
      </div>
      {pick !== 'reference' && pick !== 'audio' && <div className="button-line">
        {filters.map(key => <Button key={key} size="small" aria-pressed={kind === key} theme={kind === key ? 'light' : 'borderless'}
          type={kind === key ? 'primary' : 'tertiary'} onClick={() => { setKind(key); setOffset(0) }}>{types[key]}</Button>)}
      </div>}
    </>}
    {notice && <p role="status">{notice}</p>}
    {error ? <div className="button-line"><p role="alert" className="creator-error">{error}</p>
      <Button onClick={() => change(panel)}>重试</Button>{panel && <Button onClick={cancel}>返回列表</Button>}</div>
      : !result ? <p role="status">正在读取素材…</p>
      : !rows.length ? <p className="source-empty">{query ? '没有匹配的素材，请更换搜索词。' : '当前页没有适用素材，可导入文件或切换类型。'}</p>
      : <div className="as-grid">
        {rows.map(item => <article key={item.download_id}>
          <div className="as-thumb">{item.available && item.kind === 'image' ? <img src={fileUrl(host, item)} alt="" loading="lazy"/>
            : item.available && item.kind === 'video' ? <video preload="metadata" muted playsInline src={fileUrl(host, item)}/> : <span>{types[item.kind]}</span>}</div>
          <h4 title={item.title}>{item.title}</h4>
          <p className={item.available && item.rights !== 'reference' ? 'as-allowed' : ''}>
            {item.available ? rightsLabels[item.rights] : '文件不可用'} · {types[item.kind]}
          </p>
          {item.tags.length > 0 && <p title={item.tags.join(' · ')}>{item.tags.join(' · ')}</p>}
          <div className="button-line">
            <Button size="small" type="tertiary" disabled={disabled} onClick={() => change({ id: item.download_id })}>查看与编辑</Button>
            {canUse(item, pick, target) && <Button size="small" disabled={disabled} onClick={() => onUse(item)}>{pick === 'reference' ? '拆解此视频' : pick ? '选用' : '用于创作'}</Button>}
          </div>
        </article>)}
      </div>}
    {result?.total > pageSize && <div className="button-line">
      <Button disabled={!offset} onClick={() => setOffset(n => n - pageSize)}>上一页</Button>
      <span>{1 + offset / pageSize} / {Math.ceil(result.total / pageSize)}</span>
      <Button disabled={offset + pageSize >= result.total} onClick={() => setOffset(n => n + pageSize)}>下一页</Button>
    </div>}
  </section>
}
