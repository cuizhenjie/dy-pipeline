import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Button, Input, Tabs } from '@douyinfe/semi-ui'
import { IconArrowRight, IconDelete, IconEdit, IconPlus, IconRefresh, IconSearch } from '@douyinfe/semi-icons'
import { BrandBrief } from './brand.jsx'
import { Trends } from './trends.jsx'
import { Editor, MediaLibrary } from './editor.jsx'
import { brandIdeas, clip, fromWork, outputState } from './ideas.mjs'
import { CREATOR_LIMITS } from './contract.mjs'
import './creator.css'

const sections = [
  { itemKey: 'ideas', tab: '品牌选题' }, { itemKey: 'trends', tab: '热点追踪' },
  { itemKey: 'projects', tab: '创作项目' }, { itemKey: 'media', tab: '素材管理' },
]
const sourceNames = { brand: '品牌选题', manual: '自拟选题', trend: '抖音热榜', work: '本地作品', template: '创作模板', archive: '项目归档' }
const manual = () => ({ title: '', source: { kind: 'manual', label: '自拟选题' } })
const atTop = () => window.scrollTo(0, 0)

function downloadBase64(filename, base64, type = 'application/zip') {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const value = String(reader.result || '')
      const index = value.indexOf(',')
      resolve(index >= 0 ? value.slice(index + 1) : '')
    }
    reader.onerror = () => reject(new Error('读取归档文件失败。'))
    reader.readAsDataURL(file)
  })
}

function Pitch({ idea, setIdea, projects, busy, onOpen, brand, onCreate, onTab, intent }) {
  const resume = projects[0]
  const handoff = intent?.breakdownId ? '按拆解节奏起稿' : '生成分镜'
  return <div className="pitch-grid">
    <div>
      <form className="topic-form" onSubmit={event => { event.preventDefault(); onCreate(idea) }}>
        <label htmlFor="creator-title">这条视频想说什么？</label>
        {idea.source.kind !== 'manual' && <div className="topic-origin">
          <span>{sourceNames[idea.source.kind]} · {clip(idea.source.label, 76)}</span>
          <Button size="small" theme="borderless" type="tertiary" onClick={() => setIdea(manual())}>清除来源</Button>
        </div>}
        <div className="topic-row">
          <Input size="large" maxLength={CREATOR_LIMITS.maxTitleLength} id="creator-title" placeholder="写下一个客户常问的问题，或从下面选题"
            disabled={busy} value={idea.title} onChange={title => setIdea({ ...idea, title })}/>
          <Button size="large" theme="solid" htmlType="submit" disabled={busy || !idea.title.trim()}>{handoff}</Button>
        </div>
      </form>
      <div className="section-top"><h3>推荐切入点</h3><span>依据品牌档案</span></div>
      {brandIdeas(brand).map((row, index) => <article className="pitch-choice" key={row.source.label}>
        <span className="idea-index">0{index + 1}</span>
        <div><span className="idea-kind">{row.source.label}</span><h4>{row.title}</h4></div>
        <div className="button-line">
          <Button theme="borderless" type="tertiary" size="small" disabled={busy}
            onClick={() => { setIdea(row); atTop() }}>改题</Button>
          <Button disabled={busy} onClick={() => onCreate(row)}>{handoff}</Button>
        </div>
      </article>)}
    </div>
    <aside className="pitch-side">
      <div className="section-top"><h3>{resume ? '最近项目' : '参考爆款节奏'}</h3></div>
      {resume ? <>
        <h4>{resume.title}</h4>
        <p>{resume.shots.length} 个分镜 · {outputState(resume)}</p>
        <Button disabled={busy} theme="solid" onClick={() => onOpen(resume)}>继续创作</Button>
        <Button disabled={busy} theme="borderless" onClick={() => onTab('projects')}>全部项目</Button>
      </> : <p>先生成分镜，再选择一条对标视频。保留镜头节奏，用自己的画面和文案重拍。</p>}
      <div className="pitch-shortcuts">
        <Button theme="borderless" icon={<IconArrowRight aria-hidden="true"/>} iconPosition="right" onClick={() => onTab('trends')}>从热点找灵感</Button>
        <Button theme="borderless" icon={<IconArrowRight aria-hidden="true"/>} iconPosition="right" onClick={() => onTab('media')}>导入素材或制作图卡</Button>
      </div>
    </aside>
  </div>
}

function Projects({ projects, templates, busy, onOpen, onDelete, onTab, refresh, onUseTemplate, onDeleteTemplate, onExportArchive, onImportArchive }) {
  const [term, setTerm] = useState('')
  const [remove, setRemove] = useState(null)
  const [removeTpl, setRemoveTpl] = useState(null)
  const rows = projects.filter(item => [item.title, item.source.label, item.brand.name].join(' ').toLowerCase().includes(term.toLowerCase().trim()))
  return <div className="project-list">
    <div className="section-top">
      <div className="project-search"><Input prefix={<IconSearch aria-hidden="true"/>} value={term} showClear onChange={setTerm}
        aria-label="查找项目" placeholder="按标题、来源或品牌查找"/></div>
      <div className="button-line">
        <label className="project-import">导入归档
          <input type="file" hidden accept=".zip,application/zip" disabled={busy} onChange={async event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) await onImportArchive(file)
          }}/>
        </label>
        <Button icon={<IconRefresh aria-hidden="true"/>} theme="borderless" type="tertiary" onClick={() => { setRemove(null); refresh() }} disabled={busy}>刷新</Button>
        <Button icon={<IconPlus aria-hidden="true"/>} theme="solid" onClick={() => onTab('ideas')}>新建项目</Button>
      </div>
    </div>
    {templates.length > 0 && <section className="template-block">
      <div className="section-top"><h3>可复用模板</h3><span>{templates.length} 个</span></div>
      {templates.map(template => <article key={template.id} className="template-line">
        <div>
          <h4>{template.name}</h4>
          <p>{template.shotCount} 镜 · {template.totalSeconds} 秒 · 来自{template.source.kind === 'breakdown' ? '拆解节奏' : '创作项目'} · 已用 {template.uses} 次{template.description ? ' · ' + template.description : ''}</p>
          {template.tags.length > 0 && <p className="template-tags">{template.tags.map(tag => <span key={tag}>{tag}</span>)}</p>}
        </div>
        {removeTpl === template.id ? <div className="button-line">
          <span>删除模板？不影响已创建的项目。</span>
          <Button disabled={busy} type="danger" onClick={async () => { await onDeleteTemplate(template.id); setRemoveTpl(null) }}>确认删除</Button>
          <Button disabled={busy} type="tertiary" onClick={() => setRemoveTpl(null)}>取消</Button>
        </div> : <div className="button-line">
          <Button disabled={busy} onClick={() => onUseTemplate(template)}>用此模板</Button>
          <Button disabled={busy} type="tertiary" theme="borderless" icon={<IconDelete aria-hidden="true"/>}
            aria-label={'删除模板 ' + template.name} title="删除模板" onClick={() => setRemoveTpl(template.id)}/>
        </div>}
      </article>)}
    </section>}
    {!rows.length && <p className="source-empty">{term ? '未找到匹配的项目。' : '还没有项目。从品牌选题或热点生成分镜后，会自动保存在这里。'}</p>}
    {rows.map(project => <article key={project.id} className="project-line">
      <div>
        <h4>{project.title}</h4>
        <p>{project.brand.name} · {sourceNames[project.source.kind] || project.source.kind} · {project.shots.length} 镜 · {new Date(project.updatedAt).toLocaleString('zh-CN')}</p>
      </div>
      {remove?.id === project.id && remove.revision === project.revision ? <div className="button-line">
        <span>删除项目？素材和成片会保留。</span>
        <Button disabled={busy} type="danger" onClick={() => { onDelete(remove); setRemove(null) }}>确认删除</Button>
        <Button disabled={busy} type="tertiary" onClick={() => setRemove(null)}>取消</Button>
      </div> : <div className="button-line">
        <span className="project-status">{outputState(project)}</span>
        <Button disabled={busy} theme="borderless" type="tertiary" onClick={() => onExportArchive(project)}>导出归档</Button>
        <Button disabled={busy} onClick={() => onOpen(project)}>打开项目</Button>
        <Button disabled={busy} type="tertiary" theme="borderless" icon={<IconDelete aria-hidden="true"/>}
          aria-label={'删除项目 ' + project.title} title="删除项目" onClick={() => setRemove({ id: project.id, revision: project.revision })}/>
      </div>}
    </article>)}
  </div>
}

function Workbench({ host, arrival }) {
  const [state, setState] = useState(null)
  const [templates, setTemplates] = useState([])
  const [editing, setEditing] = useState(false)
  const [tab, setTab] = useState('ideas')
  const [project, setProject] = useState(null)
  const [idea, setIdea] = useState(manual)
  const [pending, setPending] = useState(null)
  const [editorIntent, setEditorIntent] = useState(null)
  const [mediaIntent, setMediaIntent] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const guard = useRef(false)
  const brand = state?.brand

  async function run(action) {
    if (guard.current) return
    guard.current = true
    setError('')
    setBusy(true)
    try { await action() }
    catch (cause) { if (cause.name !== 'AbortError') setError(cause.message || '操作失败，请重试。') }
    finally { guard.current = false; setBusy(false) }
  }
  function refresh() {
    return run(async () => {
      const [snapshot, templateResult] = await Promise.all([
        host.request('/creator'), host.request('/creator/templates'),
      ])
      setState(snapshot)
      setTemplates(templateResult.templates || [])
    })
  }
  useEffect(() => {
    if (!editing && !project && (!state || state.brand)) refresh()
    if (arrival.intent) setPending(arrival.intent)
    // Navigate once on arrival. The source stays attached while the user
    // browses other tabs or refreshes the project list.
    if (arrival.intent?.breakdownId && !project) setTab('ideas')
  }, [arrival])

  // A return from a legacy page may carry a new source while the user still has
  // an open editor. Keep that editor mounted until its own close guard allows exit.
  useEffect(() => {
    if (!pending || !state || editing || busy) return
    if (project) {
      if (pending.materialId || pending.breakdownId) {
        setEditorIntent(pending)
        setPending(null)
      }
      return
    }
    if (pending.tab === 'media') {
      setMediaIntent(pending)
      setTab('media')
      setPending(null)
    } else if (!brand) setTab('ideas')
    else if (pending.workId) {
      setIdea(fromWork(pending.workId, pending.title, brand))
      setPending(null)
      setTab('ideas')
    }
  }, [pending, state, project, editing, busy])

  function changeTab(next) {
    setError('')
    setTab(next)
  }
  function selectSource(intent) {
    setMediaIntent(null)
    setPending(intent)
    changeTab(state.projects.length ? 'projects' : 'ideas')
    atTop()
  }
  function saveBrand(body) {
    run(async () => {
      const result = await host.request('/creator/brand', { method: 'POST', body })
      setState(old => ({ ...old, brand: result.brand }))
      setEditing(false)
      if (!brand || editing) atTop()
    })
  }
  function updateProject(updated) {
    setState(old => ({ ...old, projects: [updated, ...old.projects.filter(item => item.id !== updated.id)] }))
    setProject(updated)
  }
  function showProject(item, intent) {
    setEditorIntent(intent)
    setPending(null)
    updateProject(item)
    atTop()
  }
  function open(item) {
    run(async () => {
      const result = await host.request('/creator/projects/' + item.id)
      showProject(result.project, pending)
    })
  }
  function create(row) {
    run(async () => {
      const body = { ...row, ...(pending?.breakdownId ? { breakdownId: pending.breakdownId } : {}) }
      const result = await host.request('/creator/projects', { method: 'POST', body })
      setIdea(manual())
      showProject(result.project, pending?.materialId ? pending : null)
    })
  }
  function remove({ id, revision }) {
    run(async () => {
      try {
        await host.request('/creator/projects/' + id + '?revision=' + revision, { method: 'DELETE' })
      } catch (error) {
        if (error.code === 'revision_conflict') throw Error('该项目已在其他窗口更新，未删除。请刷新项目列表，核对新版后再操作。')
        throw error
      }
      setState(old => ({ ...old, projects: old.projects.filter(item => item.id !== id) }))
    })
  }
  function useTemplate(template) {
    run(async () => {
      const result = await host.request('/creator/templates/' + template.id + '/use', { method: 'POST', body: {} })
      setTemplates(old => old.map(item => item.id === template.id ? { ...item, uses: (item.uses || 0) + 1 } : item))
      showProject(result.project, null)
      host.announce('已用模板新建项目，可按当前品牌重新调整分镜。')
    })
  }
  function removeTemplate(id) {
    return run(async () => {
      await host.request('/creator/templates/' + id, { method: 'DELETE' })
      setTemplates(old => old.filter(item => item.id !== id))
    })
  }
  function exportArchive(project) {
    run(async () => {
      try {
        const result = await host.request('/creator/projects/' + project.id + '/archive?assets=1')
        downloadBase64(result.filename, result.base64)
        host.announce(result.assetsIncluded ? '已导出含素材的项目归档。' : '已导出不含素材的项目归档。')
      } catch (error) {
        if (error.code !== 'archive_too_large') throw error
        const result = await host.request('/creator/projects/' + project.id + '/archive?assets=0')
        downloadBase64(result.filename, result.base64)
        host.announce('素材超过体积限制，已改为导出不含素材的归档。')
      }
    })
  }
  function importArchive(file) {
    return run(async () => {
      const base64 = await readBase64(file)
      if (!base64) throw Error('归档文件为空或无法读取。')
      const result = await host.request('/creator/archives/import', { method: 'POST', body: { base64, name: file.name } })
      setState(old => ({ ...old, projects: [result.project, ...old.projects.filter(item => item.id !== result.project.id)] }))
      showProject(result.project, null)
      host.announce('已导入项目归档。' + (result.project.shots.some(shot => !shot.materialId) ? '未随归档带来的素材位置已重置为图卡。' : ''))
    })
  }
  function closeEditor() {
    setEditorIntent(null)
    setProject(null)
    changeTab('projects')
    atTop()
    refresh()
  }
  const sourceNote = pending?.materialId ? '已带入素材，打开项目或新建分镜后选择使用位置。'
    : pending?.breakdownId ? '已带入参考视频的拆解结果。可按它的节奏新建分镜，或打开已有项目进行改编。'
      : pending?.workId ? '已带入参考作品。' : ''
  if (!state) return <div className="action-note" role="status">{error || '正在读取品牌与创作项目…'}
    {error && <Button onClick={refresh} disabled={busy}>重新读取</Button>}</div>
  if (project) return <>
    {pending && <p className="action-note">{sourceNote}请先保存并退出当前项目，再继续处理新请求。</p>}
    <Editor key={project.id} project={project} host={host} onProject={updateProject} onClose={closeEditor} intent={editorIntent}/>
  </>
  const note = <>
    {error && <div className="action-note creator-error" role="alert">{error}<Button size="small" type="tertiary" onClick={() => setError('')}>关闭</Button></div>}
    {sourceNote && <div className="action-note">{sourceNote}{!brand && '请先保存品牌档案。'}
      <div className="button-line">
        {brand && !editing && tab !== 'ideas' && <Button size="small" onClick={() => changeTab('ideas')}>新建分镜</Button>}
        {brand && !editing && state.projects.length > 0 && tab !== 'projects' && <Button size="small" onClick={() => changeTab('projects')}>选择已有项目</Button>}
        <Button size="small" type="tertiary" onClick={() => setPending(null)}>取消带入</Button>
      </div>
    </div>}
  </>
  if (editing || (!brand && tab !== 'media')) return <>{note}<BrandBrief brand={brand} saving={busy}
    onClose={() => { setError(''); setEditing(false) }} onSave={saveBrand}/></>
  const media = <MediaLibrary key={mediaIntent?.materialId || 'media'} host={host} brand={brand} onUse={item => selectSource({ materialId: item.download_id })} intent={mediaIntent}/>
  if (!brand) return <>{note}<Button onClick={() => changeTab('ideas')}>返回品牌建档</Button>{media}</>
  return <>
    <header className="creator-head">
      <div><h2>{brand.name}</h2><p>{brand.product} · {brand.audience}</p></div>
      <Button type="tertiary" theme="outline" icon={<IconEdit aria-hidden="true"/>} disabled={busy} onClick={() => { setError(''); setEditing(true) }}>品牌档案</Button>
    </header>
    {note}
    <Tabs activeKey={tab} onChange={changeTab} tabList={sections}>
      {tab === 'ideas' && <Pitch idea={idea} setIdea={setIdea} projects={state.projects} busy={busy}
        onOpen={open} brand={brand} onCreate={create} onTab={changeTab} intent={pending}/>}
      {tab === 'trends' && <Trends brand={brand} host={host} onSave={saveBrand} busy={busy}
        onChoose={row => { setIdea(row); changeTab('ideas'); atTop() }}/>}
      {tab === 'projects' && <Projects projects={state.projects} templates={templates} busy={busy} onOpen={open} onDelete={remove}
        onTab={changeTab} refresh={refresh} onUseTemplate={useTemplate} onDeleteTemplate={removeTemplate}
        onExportArchive={exportArchive} onImportArchive={importArchive}/>}
      {tab === 'media' && media}
    </Tabs>
  </>
}

export function mountCreator(element, host) {
  const shadow = element.shadowRoot || element.attachShadow({ mode: 'open' })
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = '/douyin-pipeline/creator.css'
  const container = document.createElement('div')
  container.className = 'creator'
  shadow.replaceChildren(link, container)
  const root = createRoot(container)
  const syncTheme = () => element.setAttribute('theme-mode', document.body.dataset.theme === 'dark' ? 'dark' : 'light')
  const theme = new MutationObserver(syncTheme)
  syncTheme()
  theme.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] })
  return {
    enter(intent) { root.render(<Workbench host={host} arrival={{ intent }}/>) },
    leave() { /* Host hides the view. Keep edits and in-progress media jobs intact. */ },
    dispose() { theme.disconnect(); root.unmount(); shadow.replaceChildren() },
  }
}
