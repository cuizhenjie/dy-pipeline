import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Input, TextArea, InputNumber } from '@douyinfe/semi-ui'
import { layoutCaption } from './editor-typography.mjs'
import { generationTask } from './editor-handoff.mjs'
import { blockedWords } from '../../lib/creator-words.js'
import { AssetShelf } from './editor-assets.jsx'
import { CREATOR_LIMITS, ACTIVE_JOB_STATUSES, DEFAULT_BRAND_STYLE, DEFAULT_BGM_VOLUME, SUBTITLE_STYLES } from './contract.mjs'
import './editor.css'

const channels = { queued: '等待合成', running: '正在合成', failed: '合成失败', cancelled: '已取消', completed: '已生成' }
const mediaURL = (host, id, file = 'preview') => host.api + '/downloads/' + encodeURIComponent(id) + '/' + file
const duration = shots => Math.round(shots.reduce((sum, shot) => sum + Number(shot.seconds), 0) * 10) / 10
const action = body => ({ method: 'POST', body })
const fields = ({ title, shots, audioId, voiceId, sfxId, bgmVolume, subtitleStyle }) => ({
  title, shots, audioId, voiceId, sfxId, bgmVolume, subtitleStyle,
})
const message = cause => cause?.message || '操作未完成，请重试。'
const num = n => String(n).padStart(2, '0')
const subtitleLabels = { none: '字幕：不单独添加', classic: '字幕：经典白字', vivid: '字幕：醒目黄字' }
const audioTrackLabels = { voiceId: '口播配音', audioId: '背景音乐', sfxId: '音效' }

function useOperation() {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const guard = useRef(false)
  async function run(label, task) {
    if (guard.current) return
    guard.current = true
    setBusy(label)
    setError('')
    try { await task() }
    catch (e) { if (e.name !== 'AbortError') setError(message(e)) }
    finally { guard.current = false; setBusy('') }
  }
  return { busy, error, run, setError }
}

export function Editor(props) { return <Storyboard {...props}/> }
export function MediaLibrary(props) { return <AssetShelf {...props}/> }

function lines(ctx, text, width) {
  const result = []
  let buffer = ''
  for (const unit of String(text).trim().replace(/\s+/gu, ' ')) {
    if (buffer && ctx.measureText(buffer + unit).width > width) { result.push(buffer); buffer = '' }
    buffer += unit
  }
  if (buffer) result.push(buffer)
  return result
}

const STYLE_PALETTES = {
  editorial: [
    ['#241d42', '#fffaf1', '#d5ff6a'], ['#e0dbff', '#241d42', '#6141cd'],
    ['#edeee9', '#132f2b', '#117257'], ['#173f38', '#fffef3', '#deff81'],
  ],
  trust: [
    ['#0f2e2a', '#f4fffb', '#7ee0c2'], ['#e6f1ee', '#12332e', '#1c7a63'],
    ['#12333b', '#f1fbff', '#8fd6ff'], ['#f3f5f2', '#1b2b2a', '#3b7f6f'],
  ],
  warm: [
    ['#3a241c', '#fff4e6', '#ffb86b'], ['#f6e7d7', '#3a241c', '#c26a3a'],
    ['#2e2226', '#fff3ee', '#ff9e8a'], ['#f2ece2', '#2d2620', '#b07d4f'],
  ],
}

function drawLayer(canvas, shot, title, index, count, full = !shot.materialId, options = {}) {
  const { styleId = DEFAULT_BRAND_STYLE, includeCopy = true } = options
  canvas.width = 720
  canvas.height = 1280
  const ctx = canvas.getContext('2d')
  const family = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif'
  const palettes = STYLE_PALETTES[styleId] || STYLE_PALETTES.editorial
  const [bg, ink, accent] = palettes[index % palettes.length]
  if (full) {
    ctx.fillStyle = bg
    ctx.fillRect(0, 0, 720, 1280)
    ctx.fillStyle = accent
    ctx.fillRect(56, 104, 76, 10)
    ctx.font = '600 30px ' + family
    const header = lines(ctx, title || '', 530)
    ctx.fillStyle = ink
    ctx.fillText((header[0] || '') + (header.length > 1 ? '…' : ''), 56, 175)
    ctx.font = '600 27px ' + family
    ctx.fillStyle = accent
    ctx.fillText(num(index + 1) + '  /  ' + num(count), 56, 1096)
    const gap = 8
    const w = (606 - (count - 1) * gap) / count
    for (let n = 0; n < count; n++) {
      ctx.globalAlpha = n <= index ? 1 : 0.25
      ctx.fillRect(56 + n * (gap + w), 1134, w, 7)
    }
    ctx.globalAlpha = 1
  }
  if (!includeCopy) return
  const { rows, leading, width } = layoutCaption(ctx, shot.copy, family, full)
  const height = rows.length * leading
  const y = full ? 608 - height / 2 : 1050 - height
  if (!full) {
    ctx.fillStyle = 'rgba(10,10,19,.75)'
    ctx.fillRect(48, y - 18, 624, height + 38)
  }
  ctx.fillStyle = full ? ink : '#fff'
  ctx.textBaseline = 'middle'
  ctx.textAlign = full ? 'left' : 'center'
  rows.forEach((row, i) => ctx.fillText(row, full ? 56 : 360, y + (i + 0.5) * leading, width))
}

export function makeLayer(shot, title, index, count, full, options) {
  const canvas = document.createElement('canvas')
  drawLayer(canvas, shot, title, index, count, full, options)
  return canvas.toDataURL('image/png').split(',')[1]
}

function wrapSubtitle(ctx, text, width) {
  const result = []
  let buffer = ''
  for (const unit of String(text).trim().replace(/\s+/gu, ' ')) {
    if (buffer && ctx.measureText(buffer + unit).width > width) { result.push(buffer); buffer = '' }
    buffer += unit
  }
  if (buffer) result.push(buffer)
  return result
}

function drawSubtitleLayer(canvas, copy, style) {
  canvas.width = 720
  canvas.height = 1280
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, 720, 1280)
  const family = '"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif'
  const vivid = style === 'vivid'
  let chosen = null
  for (const size of [44, 40, 36, 32, 28, 24]) {
    ctx.font = '700 ' + size + 'px ' + family
    const rows = wrapSubtitle(ctx, copy, 620)
    const leading = Math.round(size * 1.36)
    if (rows.length * leading <= 360) { chosen = { size, rows, leading }; break }
  }
  if (!chosen) {
    ctx.font = '700 24px ' + family
    chosen = { size: 24, rows: wrapSubtitle(ctx, copy, 620).slice(0, 8), leading: 33 }
  }
  const { size, rows, leading } = chosen
  ctx.font = '700 ' + size + 'px ' + family
  const height = rows.length * leading
  const y0 = 1190 - height
  if (!vivid) {
    const widest = Math.max(...rows.map(row => ctx.measureText(row).width), 0)
    const boxWidth = Math.min(660, widest + 56)
    ctx.fillStyle = 'rgba(10,10,19,.72)'
    ctx.fillRect((720 - boxWidth) / 2, y0 - 20, boxWidth, height + 38)
  }
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'
  rows.forEach((row, i) => {
    const y = y0 + (i + 0.5) * leading
    if (vivid) {
      ctx.lineWidth = 8
      ctx.lineJoin = 'round'
      ctx.strokeStyle = 'rgba(10,10,19,.92)'
      ctx.strokeText(row, 360, y, 620)
      ctx.fillStyle = '#d5ff6a'
    } else {
      ctx.fillStyle = '#ffffff'
    }
    ctx.fillText(row, 360, y, 620)
  })
}

export function makeSubtitleLayer(copy, style) {
  const canvas = document.createElement('canvas')
  drawSubtitleLayer(canvas, copy, style)
  return canvas.toDataURL('image/png').split(',')[1]
}

function Preview({ shot, title, index, count, host, styleId = DEFAULT_BRAND_STYLE, subtitleStyle = 'none' }) {
  const canvas = useRef(null)
  const caption = subtitleStyle !== 'none'
  useEffect(() => {
    drawLayer(canvas.current, shot, title, index, count, undefined, { styleId, includeCopy: !caption })
  }, [shot, title, index, count, styleId, caption])
  return <div className="ed-preview">
    {shot.materialId && <AssetPreview host={host} id={shot.materialId}/>}
    <canvas ref={canvas} aria-label={'分镜预览 ' + shot.copy}/>
    {caption && <div className={'ed-subtitle ed-subtitle-' + subtitleStyle}><span>{shot.copy}</span></div>}
  </div>
}

function downloadText(filename, text, type = 'application/json') {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type }))
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000)
}

function exportPrompt(project, draft) {
  const data = generationTask(project.brand, draft)
  downloadText('happywan-' + project.id.slice(0, 8) + '.json', JSON.stringify(data, null, 2))
}

function Timeline({ shots, index, total, playhead, playing, disabled, onSelect, onMove, onDuration, onToggle }) {
  const track = useRef(null)
  const drag = useRef(null)
  const [over, setOver] = useState(null)
  function startResize(event, i) {
    if (disabled) return
    event.preventDefault()
    event.stopPropagation()
    const rect = track.current.getBoundingClientRect()
    drag.current = { index: i, startX: event.clientX, seconds: shots[i].seconds, total, width: rect.width, other: total - shots[i].seconds }
    const move = ev => {
      const state = drag.current
      if (!state || !state.width) return
      const deltaTicks = Math.round(((ev.clientX - state.startX) / state.width * (state.total || 1)) * 10)
      const ceiling = Math.min(CREATOR_LIMITS.maxShotSeconds, CREATOR_LIMITS.maxTotalSeconds - state.other)
      const next = Math.min(ceiling, Math.max(CREATOR_LIMITS.minShotSeconds, state.seconds + deltaTicks / 10))
      onDuration(state.index, Math.round(next * 10) / 10)
    }
    const stop = () => {
      drag.current = null
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }
  const ticks = []
  for (let s = 0; s <= Math.floor(total / 5) * 5; s += 5) ticks.push(s)
  const percent = total ? Math.min(100, (playhead / total) * 100) : 0
  return <div className="ed-timeline">
    <div className="ed-timeline-bar">
      <button type="button" className="ed-play" disabled={disabled} onClick={onToggle} aria-label={playing ? '暂停预览' : '播放预览'}>{playing ? '暂停' : '播放'}</button>
      <span className="ed-time">{playhead.toFixed(1)} / {total.toFixed(1)} 秒</span>
    </div>
    <div className="ed-ruler" aria-hidden="true">
      {ticks.map(s => <span key={s} className="ed-tick" style={{ left: (total ? (s / total) * 100 : 0) + '%' }}>{s}s</span>)}
    </div>
    <div className="ed-track" ref={track} role="list" aria-label="分镜时间线">
      {shots.map((s, i) => <div key={i} role="listitem" tabIndex={0}
        className={'ed-block' + (index === i ? ' active' : '') + (over === i ? ' over' : '')}
        style={{ width: (total ? (s.seconds / total) * 100 : 0) + '%' }}
        draggable={!disabled}
        aria-label={'第 ' + (i + 1) + ' 镜 ' + s.role + ' ' + s.seconds + ' 秒'}
        onClick={() => !disabled && onSelect(i)}
        onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (!disabled) onSelect(i) } }}
        onDragStart={event => { event.dataTransfer.setData('text/plain', String(i)); event.dataTransfer.effectAllowed = 'move' }}
        onDragOver={event => { if (!disabled) { event.preventDefault(); setOver(i) } }}
        onDragLeave={() => setOver(old => old === i ? null : old)}
        onDrop={event => {
          event.preventDefault()
          setOver(null)
          const from = Number(event.dataTransfer.getData('text/plain'))
          if (Number.isInteger(from) && from !== i) onMove(from, i)
        }}>
        <span className="ed-block-label">{num(i + 1)} {s.role}</span>
        <span className="ed-block-time">{s.seconds}s</span>
        <button type="button" className="ed-grip" disabled={disabled} aria-label={'调整第 ' + (i + 1) + ' 镜时长'}
          onPointerDown={event => startResize(event, i)} onClick={event => event.stopPropagation()}/>
      </div>)}
      <div className="ed-playhead" style={{ left: percent + '%' }} aria-hidden="true"/>
    </div>
  </div>
}

function Storyboard({ project, host, onProject, onClose, intent }) {
  const [draft, setDraft] = useState(() => fields(project))
  const [index, setIndex] = useState(0)
  const [panel, setPanel] = useState(null)
  const [confirm, setConfirm] = useState('')
  const [suggestion, setSuggestion] = useState(null)
  const [pollError, setPollError] = useState('')
  const [retry, setRetry] = useState(0)
  const [view, setView] = useState('list')
  const [playing, setPlaying] = useState(false)
  const [playhead, setPlayhead] = useState(0)
  const [job, setJob] = useState(null)
  const [audioTarget, setAudioTarget] = useState('audioId')
  const [templateName, setTemplateName] = useState('')
  const [templateDescription, setTemplateDescription] = useState('')
  const [templateTags, setTemplateTags] = useState('')
  const [compare, setCompare] = useState(null)
  const [boardOver, setBoardOver] = useState(null)
  const [provider, setProvider] = useState(null)
  const [providerError, setProviderError] = useState('')
  const [genPrompt, setGenPrompt] = useState('')
  const [genConfirmCost, setGenConfirmCost] = useState(false)
  const [genConfirmRights, setGenConfirmRights] = useState(false)
  const [genJob, setGenJob] = useState(null)
  const [genResult, setGenResult] = useState(null)
  const { busy, run, error, setError } = useOperation()
  const { shots, title, audioId, voiceId, sfxId, bgmVolume, subtitleStyle } = draft
  const { output, brand } = project
  const styleId = brand.styleId || DEFAULT_BRAND_STYLE
  const dirty = JSON.stringify(draft) !== JSON.stringify(fields(project))
  const active = ['queued', 'running'].includes(output?.status)
  const frozen = Boolean(busy || active)
  const path = '/creator/projects/' + project.id
  const shot = shots[index]
  const total = duration(shots)
  const forbidden = blockedWords(brand, [brand.name, title, ...shots.flatMap(s => [s.role, s.copy, s.visual])])
  const cardBlocked = blockedWords(brand, [brand.name, shot.copy])
  const cumulative = useMemo(() => {
    let acc = 0
    return shots.map(s => (acc += Number(s.seconds) || 0))
  }, [shots])
  const trackCount = [voiceId, audioId, sfxId].filter(Boolean).length

  useEffect(() => {
    if (intent?.materialId) {
      setDraft(old => ({ ...old, shots: old.shots.map((s, i) => i === 0 ? { ...s, materialId: intent.materialId } : s) }))
      setIndex(0)
    } else if (intent?.breakdownId) setPanel({ kind: 'adapt', breakdownId: intent.breakdownId })
  }, [intent])
  useEffect(() => {
    if (!active) return
    let stopped = false, timer
    setPollError('')
    async function poll() {
      try {
        const { project: next } = await host.request(path)
        if (stopped) return
        if (['queued', 'running'].includes(next.output?.status)) timer = setTimeout(poll, 1350)
        else { setDraft(fields(next)); onProject(next) }
      } catch (e) { if (!stopped) setPollError(message(e)) }
    }
    timer = setTimeout(poll, 1000)
    return () => { stopped = true; clearTimeout(timer) }
  }, [active, output?.id, retry])
  useEffect(() => {
    if (!job && active && output?.jobId) {
      setJob({ id: output.jobId, kind: 'render', status: output.status, progress: 0, stage: '正在合成', error: '' })
    }
  }, [active, output?.jobId, output?.status])
  useEffect(() => {
    if (!job?.id || !ACTIVE_JOB_STATUSES.includes(job.status)) return
    let stopped = false, timer
    async function poll() {
      try {
        const { job: next } = await host.request('/creator/jobs/' + job.id)
        if (stopped) return
        setJob(next)
        if (ACTIVE_JOB_STATUSES.includes(next.status)) timer = setTimeout(poll, 900)
      } catch { if (!stopped) timer = setTimeout(poll, 1800) }
    }
    timer = setTimeout(poll, 700)
    return () => { stopped = true; clearTimeout(timer) }
  }, [job?.id])
  useEffect(() => {
    if (!genJob?.id || !ACTIVE_JOB_STATUSES.includes(genJob.status)) return
    let stopped = false, timer
    async function poll() {
      try {
        const { job: next } = await host.request('/creator/jobs/' + genJob.id)
        if (stopped) return
        setGenJob(next)
        if (next.status === 'completed' && next.result?.materialId) setGenResult(next.result)
        if (ACTIVE_JOB_STATUSES.includes(next.status)) timer = setTimeout(poll, 900)
      } catch { if (!stopped) timer = setTimeout(poll, 1800) }
    }
    timer = setTimeout(poll, 700)
    return () => { stopped = true; clearTimeout(timer) }
  }, [genJob?.id])
  useEffect(() => {
    if (panel?.kind !== 'generate') return
    let ignore = false
    setProviderError('')
    setGenPrompt(shot.visual)
    setGenConfirmCost(false)
    setGenConfirmRights(false)
    if (genJob && ['completed', 'failed', 'cancelled'].includes(genJob.status)) setGenJob(null)
    if (genResult?.shotIndex !== index) setGenResult(null)
    host.request('/creator/providers').then(({ image }) => { if (!ignore) setProvider(image) })
      .catch(e => { if (!ignore) setProviderError(message(e)) })
    return () => { ignore = true }
  }, [panel?.kind, index])
  useEffect(() => {
    if (!dirty) return
    function warn(e) { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  const selectShot = useCallback(i => {
    setIndex(i); setConfirm(''); setCompare(null); setPlaying(false)
    setPlayhead(i === 0 ? 0 : (cumulative[i] - shots[i].seconds))
  }, [cumulative, shots])
  function edit(changes) {
    setDraft(old => ({ ...old, ...changes }))
    setSuggestion(null); setConfirm(''); setError(''); setPlaying(false)
  }
  function update(values) { edit({ shots: shots.map((s, i) => i === index ? { ...s, ...values } : s) }) }
  function move(from, to) {
    if (from === to) return
    const next = [...shots]
    next.splice(to, 0, ...next.splice(from, 1))
    edit({ shots: next }); setIndex(to); setCompare(null)
  }
  function reorder(to) { move(index, to) }
  function changeDuration(i, seconds) {
    const nextTotal = Math.round((total - shots[i].seconds + seconds) * 10) / 10
    if (nextTotal > CREATOR_LIMITS.maxTotalSeconds) return
    edit({ shots: shots.map((s, n) => n === i ? { ...s, seconds } : s) })
    setIndex(i); setPlaying(false)
  }
  function togglePlay() {
    if (frozen) return
    if (playing) { setPlaying(false); return }
    const start = playhead >= total - 0.05 ? 0 : playhead
    const next = cumulative.findIndex(end => start < end - 0.0001)
    setIndex(next < 0 ? 0 : next)
    setPlayhead(start)
    setPlaying(true)
  }
  useEffect(() => {
    if (!playing) return
    const startAt = playhead
    const started = performance.now()
    const timer = setInterval(() => {
      const t = startAt + (performance.now() - started) / 1000
      if (t >= total) {
        setPlayhead(total); setPlaying(false); setIndex(Math.max(0, shots.length - 1))
        return
      }
      setPlayhead(t)
      const next = cumulative.findIndex(end => t < end - 0.0001)
      if (next >= 0) setIndex(next)
    }, 100)
    return () => clearInterval(timer)
  }, [playing])
  useEffect(() => { if (playhead > total) setPlayhead(total) }, [total])

  function validate() {
    if (!title.trim()) throw Error('请填写选题标题。')
    if (total > CREATOR_LIMITS.maxTotalSeconds) throw Error('总时长最多 45 秒，请缩短分镜。')
    const n = shots.findIndex(s => !s.role.trim() || !s.copy.trim() || !s.visual.trim()
      || !(s.seconds >= CREATOR_LIMITS.minShotSeconds && s.seconds <= CREATOR_LIMITS.maxShotSeconds))
    if (n >= 0) { setIndex(n); throw Error('请补齐第 ' + (n + 1) + ' 镜的内容，时长须为 0.5 至 15 秒。') }
  }
  function accept(next) {
    setDraft(fields(next)); onProject(next); setSuggestion(null); setConfirm('')
  }
  async function save() {
    validate()
    if (!dirty) return project
    const { project: saved } = await host.request(path, { method: 'PATCH', body: { ...draft, revision: project.revision } })
    accept(saved)
    return saved
  }
  function render() {
    run('生成', async () => {
      const saved = await save()
      const layers = saved.shots.map((s, i) => makeLayer(s, saved.brand.name, i, saved.shots.length, !s.materialId, {
        styleId: saved.brand.styleId, includeCopy: saved.subtitleStyle === 'none',
      }))
      const subtitleLayers = saved.subtitleStyle === 'none' ? undefined
        : saved.shots.map(s => makeSubtitleLayer(s.copy, saved.subtitleStyle))
      const result = await host.request(path + '/render', action({
        revision: saved.revision, layers, ...(subtitleLayers ? { subtitleLayers } : {}),
      }))
      accept(result.project)
      if (result.job) setJob(result.job)
      setPanel(null)
    })
  }
  function cancelRender() {
    if (!job?.id) return
    run('取消', async () => {
      const { job: next } = await host.request('/creator/jobs/' + job.id + '/cancel', action({}))
      setJob(next)
      const { project: fresh } = await host.request(path)
      accept(fresh)
    })
  }
  function adapt(id) {
    run('改编', async () => {
      const saved = await save()
      const result = await host.request(path + '/adapt', action({ revision: saved.revision, breakdownId: id }))
      accept(result.project); setIndex(0); setPanel(null); setPlayhead(0)
      host.announce('已套用参考节奏，原片画面与音频未带入。')
    })
  }
  function useItem(item) {
    if (frozen) return
    if (item.kind === 'audio') {
      if (panel?.kind === 'audio') edit({ [audioTarget]: item.download_id })
      else edit({ audioId: item.download_id })
    } else update({ materialId: item.download_id })
    setPanel(null)
  }
  function saveTemplate() {
    run('模板', async () => {
      if (!templateName.trim()) throw Error('请填写模板名称。')
      const tags = templateTags.split(/[,，、;；\n]/u).map(value => value.trim()).filter(Boolean)
      const saved = await save()
      await host.request('/creator/templates', action({
        projectId: saved.id, revision: saved.revision, name: templateName.trim(),
        description: templateDescription.trim(), tags,
      }))
      host.announce('已存为模板，可在创作项目页从模板新建。')
      setPanel(null)
    })
  }
  function generateImage() {
    run('生图', async () => {
      if (!genPrompt.trim()) throw Error('请填写画面提示词。')
      if (!genConfirmCost || !genConfirmRights) throw Error('请先勾选成本确认与素材授权确认。')
      const saved = await save()
      const result = await host.request(path + '/generate', action({
        revision: saved.revision, shotIndex: index, prompt: genPrompt.trim(),
        confirm: { cost: genConfirmCost, rights: genConfirmRights },
      }))
      accept(saved)
      setGenJob(result.job)
      setGenResult(null)
    })
  }
  function rewriteSuggestion() {
    run('改写', async () => {
      const saved = await save()
      const result = await host.request(path + '/rewrite', action({ revision: saved.revision }))
      setSuggestion(result.shots)
    })
  }
  function saveTake() {
    if (!shot.copy.trim() || !shot.visual.trim()) { setError('请先填写画面文字和画面描述，再存为对比版本。'); return }
    const alternates = [...(shot.alternates || []), {
      label: 'v' + ((shot.alternates?.length || 0) + 1), copy: shot.copy, visual: shot.visual, materialId: shot.materialId ?? null,
    }]
    update({ alternates })
  }
  function removeTake(n) {
    update({ alternates: (shot.alternates || []).filter((_, i) => i !== n) })
    setCompare(null)
  }
  function applyTake(n) {
    const alt = shot.alternates?.[n]
    if (!alt) return
    update({ copy: alt.copy, visual: alt.visual, materialId: alt.materialId ?? null })
    setCompare(null)
  }
  const pick = kind => setPanel(panel?.kind === kind ? null : { kind })
  const stale = output && (dirty || output.revision !== project.revision)
  const outputUrl = output && mediaURL(host, output.id)
  const compareAlt = compare != null && shot.alternates ? shot.alternates[compare] : null
  const providerPrice = provider?.pricePerImage != null
    ? '预计 ' + provider.currency + ' ' + Number(provider.pricePerImage).toFixed(2) + ' / 张'
    : '价格未配置，请核对服务商账单后确认'
  const subtitleEnabled = subtitleStyle !== 'none'
  const materialCount = new Set(shots.flatMap(s => [s.materialId, ...(s.alternates || []).map(alt => alt.materialId)].filter(Boolean))).size

  return <section className="ed-board">
    <div className="ed-row ed-spread">
      <div className="ed-row"><Button type="tertiary" theme="borderless" disabled={!!busy} onClick={() => dirty ? setConfirm('exit') : onClose()}>← 返回项目</Button>
        <span className="ed-meta">{brand.name} · {project.source.label}</span></div>
      <div className="ed-row"><span className={dirty ? 'ed-warning' : 'ed-meta'}>{dirty ? '有未保存的修改' : '已保存'}</span>
        <Button disabled={frozen || !dirty} onClick={() => run('保存', save)}>保存草稿</Button>
        <Button theme="solid" loading={busy === '生成' || active} disabled={frozen || forbidden.length > 0} onClick={render}>{active ? '正在合成' : '生成 MP4'}</Button></div>
    </div>
    {confirm === 'exit' && <div className="ed-strip ed-row">离开前保存分镜？
      <Button onClick={() => run('保存', async () => { await save(); onClose() })}>保存并返回</Button>
      <Button type="danger" onClick={onClose}>放弃修改</Button><Button type="tertiary" onClick={() => setConfirm('')}>取消</Button></div>}
    <div className="ed-title"><Input size="large" aria-label="选题标题" value={title} maxLength={CREATOR_LIMITS.maxTitleLength} disabled={frozen} onChange={title => edit({ title })}/></div>
    {error && <div role="alert" className="ed-error">{error}</div>}
    {forbidden.length > 0 && <div role="alert" className="ed-error">命中品牌禁用词「{forbidden.join('、')}」，修改后即可生成。</div>}
    {pollError && <div role="alert" className="ed-error">{pollError} <Button onClick={() => setRetry(retry + 1)}>重新查询进度</Button></div>}
    <div className="ed-flow" aria-label="创作流程关系">
      <span>品牌 · {brand.styleId || DEFAULT_BRAND_STYLE}</span><i>→</i>
      <span>{title || '未命名选题'}</span><i>→</i>
      <span>{shots.length} 镜 / {total} 秒</span><i>→</i>
      <span>素材 {materialCount}</span><i>→</i>
      <span>{subtitleLabels[subtitleStyle] || subtitleLabels.none}</span><i>→</i>
      <span>{output ? (channels[output.status] || output.status) : '未合成'}</span>
    </div>
    {active && <div className="ed-strip ed-job">
      <div className="ed-row ed-spread"><strong>{job?.stage || channels[output?.status] || '正在合成'}</strong>
        <span className="ed-meta">{job ? job.progress + '%' : ''}</span></div>
      <div className="ed-progress" aria-hidden="true"><span style={{ width: (job?.progress ?? 5) + '%' }}/></div>
      <div className="ed-row"><span className="ed-meta">长任务可关闭页面，稍后在项目里继续查看。</span>
        <Button size="small" type="danger" loading={busy === '取消'} disabled={!!busy || !job?.id} onClick={cancelRender}>取消合成</Button></div>
    </div>}
    {!active && job && ['failed', 'cancelled'].includes(job.status) && <div className="ed-strip ed-row">{job.error || '合成未完成。'}
      <Button size="small" type="tertiary" onClick={() => setJob(null)}>关闭</Button></div>}
    {output && <div className="ed-strip ed-row ed-spread">
      <span>{stale ? '上一版 · ' : ''}{channels[output.status]} {output.error || ''}{output.status === 'completed' && !output.available && ' · 文件已移走或删除'}</span>
      {output.available && <div className="ed-row"><Button onClick={() => pick('video')}>{panel?.kind === 'video' ? '收起成片' : '播放成片'}</Button>
        <a href={mediaURL(host, output.id, 'file')} download>下载 MP4</a></div>}
    </div>}
    {panel?.kind === 'video' && output?.available && <video className="ed-film" src={outputUrl} playsInline controls/>}
    <div className="ed-row ed-spread">
      <strong>{shots.length} 镜 · {total} 秒 / {CREATOR_LIMITS.maxTotalSeconds} 秒</strong>
      <div className="ed-row">
        <Button size="small" theme={view === 'board' ? 'solid' : 'light'} onClick={() => setView(view === 'board' ? 'list' : 'board')}>
          {view === 'board' ? '返回列表' : '故事板'}
        </Button>
        <Button disabled={frozen} onClick={() => pick('adapt')}>{project.breakdownId ? '查看参考节奏' : '拆解与复刻'}</Button>
        <Button disabled={frozen} onClick={() => pick('audio')}>音轨 · {trackCount}</Button>
        <label className="ed-inline-select" htmlFor="ed-subtitle-style">
          <select id="ed-subtitle-style" className="ed-select" aria-label="字幕样式" disabled={frozen} value={subtitleStyle}
            onChange={event => edit({ subtitleStyle: event.target.value })}>
            {SUBTITLE_STYLES.map(key => <option key={key} value={key}>{subtitleLabels[key]}</option>)}
          </select>
        </label>
        {subtitleEnabled && <Button type="tertiary" disabled={!!busy} onClick={() => run('字幕', async () => {
          const saved = await save()
          const result = await host.request(path + '/subtitles')
          downloadText(result.filename, result.text, 'text/plain;charset=utf-8')
        })}>导出 ASS 字幕</Button>}
        <Button disabled={frozen} onClick={() => pick('ai')}>AI 改写</Button>
        <Button disabled={frozen} onClick={() => { setTemplateName(title.slice(0, 30)); setTemplateDescription(''); setTemplateTags(''); pick('template') }}>存为模板</Button>
        <Button type="tertiary" disabled={!!busy || forbidden.length > 0} onClick={() => run('导出', () => {
          validate(); exportPrompt(project, draft); host.announce('已导出 HappyWan 生成任务 JSON，未上传素材或启动付费任务。')
        })}>导出 HappyWan 任务</Button>
      </div>
    </div>
    <Timeline shots={shots} index={index} total={total} playhead={playhead} playing={playing} disabled={frozen}
      onSelect={selectShot} onMove={move} onDuration={changeDuration} onToggle={togglePlay}/>
    {view === 'board' && <div className="ed-story" tabIndex={0} aria-label="横向故事板"
      onKeyDown={event => {
        if (event.key === 'ArrowLeft') { event.preventDefault(); selectShot(Math.max(0, index - 1)) }
        if (event.key === 'ArrowRight') { event.preventDefault(); selectShot(Math.min(shots.length - 1, index + 1)) }
      }}>
      {shots.map((s, i) => <article key={i} className={'ed-story-card' + (index === i ? ' active' : '') + (boardOver === i ? ' over' : '')}
        draggable={!frozen}
        onDragStart={event => { event.dataTransfer.setData('text/plain', String(i)); event.dataTransfer.effectAllowed = 'move' }}
        onDragOver={event => { if (!frozen) { event.preventDefault(); setBoardOver(i) } }}
        onDragLeave={() => setBoardOver(old => old === i ? null : old)}
        onDrop={event => {
          event.preventDefault(); setBoardOver(null)
          const from = Number(event.dataTransfer.getData('text/plain'))
          if (Number.isInteger(from) && from !== i) move(from, i)
        }}>
        <div className="ed-story-thumb" onClick={() => !frozen && selectShot(i)}>
          <Preview shot={s} title={brand.name} index={i} count={shots.length} host={host} styleId={styleId} subtitleStyle={subtitleStyle}/>
        </div>
        <div className="ed-story-meta"><strong>{num(i + 1)} {s.role}</strong><span>{s.seconds}s</span></div>
        <p className="ed-story-copy">{s.copy || '（未填写文案）'}</p>
      </article>)}
    </div>}
    {panel?.kind === 'ai' && <div className="ed-strip">
      <p>将保存当前草稿，再把品牌资料与分镜文案发给已配置的全局模型。预览建议后自行决定是否采用。</p>
      {!suggestion ? <Button disabled={frozen} loading={busy === '改写'} onClick={rewriteSuggestion}>请求改写建议</Button> : <>
        <ol>{suggestion.map((s, i) => <li key={i}>{s.copy}</li>)}</ol>
        <Button onClick={() => { edit({ shots: suggestion }); setPanel(null) }}>采用建议</Button>
      </>} <Button type="tertiary" disabled={frozen} onClick={() => { setPanel(null); setSuggestion(null) }}>取消</Button>
    </div>}
    {panel?.kind === 'template' && <div className="ed-strip ed-form">
      <div className="ed-row ed-spread"><strong>存为可复用模板</strong><Button type="tertiary" onClick={() => setPanel(null)}>收起</Button></div>
      <label>模板名称<Input maxLength={CREATOR_LIMITS.maxTemplateName} value={templateName} disabled={frozen} onChange={setTemplateName} placeholder="如 三问选购结构 · 5 镜"/></label>
      <label>模板说明<Input maxLength={CREATOR_LIMITS.maxTemplateDescription} value={templateDescription} disabled={frozen} onChange={setTemplateDescription} placeholder="适用场景、节奏特点（选填）"/></label>
      <label>标签<Input maxLength={200} value={templateTags} disabled={frozen} onChange={setTemplateTags} placeholder="用逗号分开，如 选购、避坑、口播"/></label>
      <p className="ed-meta">仅保存镜头结构、时长、文案与画面说明；不保存素材、音频与成片。{project.breakdownId ? '会记录来源为拆解节奏。' : ''}</p>
      <div className="ed-row"><Button theme="solid" loading={busy === '模板'} disabled={frozen} onClick={saveTemplate}>保存模板</Button>
        <Button type="tertiary" disabled={frozen} onClick={() => setPanel(null)}>取消</Button></div>
    </div>}
    {panel?.kind === 'adapt' && <Reference host={host} brand={brand} disabled={frozen} initial={panel.breakdownId || project.breakdownId}
      onApply={adapt} workId={project.source.workId} onClose={() => setPanel(null)}/>}
    {panel?.kind === 'audio' && <div className="ed-strip ed-audio">
      <div className="ed-row ed-spread"><strong>音轨</strong><Button type="tertiary" onClick={() => setPanel(null)}>收起</Button></div>
      <div className="ed-tracks">
        {Object.entries(audioTrackLabels).map(([key, label]) => <div key={key} className={'ed-track-row' + (audioTarget === key ? ' active' : '')}>
          <Button size="small" theme={audioTarget === key ? 'solid' : 'light'} onClick={() => setAudioTarget(key)}>{label}</Button>
          {draft[key] ? <>
            <audio src={mediaURL(host, draft[key])} controls preload="none"/>
            {key === 'audioId' && <label className="ed-volume">音量
              <input type="range" min="0" max="1" step="0.05" value={bgmVolume ?? DEFAULT_BGM_VOLUME} disabled={frozen}
                aria-label="背景音乐音量" onChange={event => edit({ bgmVolume: Number(event.target.value) })}/>
              <span>{Math.round((bgmVolume ?? DEFAULT_BGM_VOLUME) * 100)}%</span></label>}
            <Button size="small" type="tertiary" disabled={frozen} onClick={() => edit({ [key]: null })}>移除</Button>
          </> : <span className="ed-meta">未选择</span>}
        </div>)}
      </div>
      <p className="ed-meta">先点选要写入的音轨，再从下方素材库选用音频。合成时口播与音效满音量、背景音乐按设定音量混合。</p>
      <MediaLibrary brand={brand} key={'audio' + audioTarget} host={host} onUse={useItem} intent={panel} pick="audio" disabled={frozen}/>
    </div>}
    {panel?.kind === 'generate' && <div className="ed-strip ed-generate">
      <div className="ed-row ed-spread"><strong>AI 生成第 {index + 1} 镜画面</strong><Button type="tertiary" onClick={() => setPanel(null)}>收起</Button></div>
      {providerError && <p className="ed-error" role="alert">{providerError}</p>}
      {!provider ? <p role="status">正在读取生图模型配置…</p> : !provider.available ? <p className="ed-error">{provider.reason}</p> : <>
        <p className="ed-meta">模型：{provider.provider} · {provider.model} · {providerPrice}</p>
        <label>画面提示词<TextArea rows={3} maxLength={500} value={genPrompt} disabled={frozen || !!genJob && ACTIVE_JOB_STATUSES.includes(genJob.status)} onChange={setGenPrompt} placeholder="描述要生成的画面，避免品牌禁用词"/></label>
        <label className="ed-check"><input type="checkbox" checked={genConfirmCost} disabled={frozen} onChange={event => setGenConfirmCost(event.target.checked)}/> 我已知晓本次生成预计花费（{providerPrice}），确认提交</label>
        <label className="ed-check"><input type="checkbox" checked={genConfirmRights} disabled={frozen} onChange={event => setGenConfirmRights(event.target.checked)}/> 我确认生成结果将作为自有素材入库，可用于品牌视频并自行承担合规责任</label>
        <div className="ed-row">
          <Button theme="solid" loading={busy === '生图'} disabled={frozen || !genPrompt.trim() || !genConfirmCost || !genConfirmRights} onClick={generateImage}>确认并生成</Button>
          {genJob && <span className="ed-meta">{channels[genJob.status] || genJob.status} · {genJob.progress}% · {genJob.stage}{genJob.error ? ' · ' + genJob.error : ''}</span>}
        </div>
        {genResult && <div className="ed-gen-result">
          <div className="ed-preview"><img src={mediaURL(host, genResult.materialId)} alt="AI 生成画面预览"/></div>
          <div className="ed-row">
            <Button disabled={frozen} onClick={() => { update({ materialId: genResult.materialId }); setPanel(null); host.announce('已采用为当前镜头画面，保存草稿或直接生成 MP4 生效。') }}>采用为第 {index + 1} 镜画面</Button>
            <span className="ed-meta">已存入素材库，标签 AI生成。</span>
          </div>
        </div>}
      </>}
      <p className="ed-meta">未配置模型时可在 config.creator.providers.image 或环境变量设置 openai-compatible 接口。</p>
    </div>}
    <div className="ed-grid">
      <div>
        <Preview shot={shot} title={brand.name} index={index} count={shots.length} host={host} styleId={styleId} subtitleStyle={subtitleStyle}/>
        <p className="ed-meta ed-centered">{shot.materialId ? '素材画面与字幕' : '原创图卡'} · 9:16 · {brand.styleId ? (brand.styleId) : DEFAULT_BRAND_STYLE}</p>
      </div>
      <div className="ed-form">
        <div className="ed-row ed-spread">
          <strong>第 {index + 1} 镜</strong>
          <div className="ed-row">
            <Button type="tertiary" size="small" disabled={frozen || !index} onClick={() => reorder(index - 1)}>前移</Button>
            <Button type="tertiary" size="small" disabled={frozen || index >= shots.length - 1} onClick={() => reorder(index + 1)}>后移</Button>
            {confirm !== 'remove' ? <Button size="small" disabled={frozen || shots.length === 1} type="danger" theme="borderless" onClick={() => setConfirm('remove')}>删除镜头</Button>
              : <><Button size="small" type="danger" disabled={frozen} onClick={() => { edit({ shots: shots.filter((_, i) => i !== index) }); setIndex(Math.min(index, shots.length - 2)) }}>确认删除</Button>
                <Button size="small" type="tertiary" onClick={() => setConfirm('')}>取消</Button></>}
          </div>
        </div>
        <div className="ed-pair">
          <label>镜头作用<Input value={shot.role} maxLength={CREATOR_LIMITS.maxRoleLength} disabled={frozen} onChange={role => update({ role })}/></label>
          <label>时长（秒）<InputNumber min={CREATOR_LIMITS.minShotSeconds} max={CREATOR_LIMITS.maxShotSeconds} precision={1} step={0.1} disabled={frozen}
            value={shot.seconds} onChange={v => update({ seconds: Number(v) })}/></label>
        </div>
        <label>画面描述 · 拍摄或 AI 生成用<TextArea rows={2} maxLength={CREATOR_LIMITS.maxVisualLength} disabled={frozen} value={shot.visual} onChange={visual => update({ visual })}/></label>
        <label>画面文字<TextArea rows={3} maxLength={CREATOR_LIMITS.maxCopyLength} disabled={frozen} value={shot.copy} onChange={copy => update({ copy })}/></label>
        <div className="ed-row">
          <Button disabled={frozen} onClick={() => pick('choose')}>{shot.materialId ? '更换画面' : '选择或导入素材'}</Button>
          {shot.materialId && <Button disabled={frozen} type="tertiary" onClick={() => update({ materialId: null })}>改用图卡</Button>}
          <Button disabled={frozen} onClick={() => pick('generate')}>AI 生成画面</Button>
          <Button type="tertiary" disabled={frozen || !shot.copy.trim() || !!cardBlocked.length} onClick={() => run('图卡', async () => {
            if (cardBlocked.length) throw Error('图卡包含品牌禁用词「' + cardBlocked.join('、') + '」，请先修改。')
            await host.request('/creator/import', action({ name: '分镜-' + num(index + 1) + '.png', rights: 'owned', tags: ['原创图卡'], base64: makeLayer(shot, brand.name, index, shots.length, true, { styleId, includeCopy: true }) }))
            host.announce('原创图卡已存入素材库。')
          })}>图卡存入素材库</Button>
        </div>
        {!!cardBlocked.length && <p className="ed-error">图卡包含品牌禁用词「{cardBlocked.join('、')}」，修改后才能入库。</p>}
        <div className="ed-takes">
          <div className="ed-row ed-spread"><strong>对比版本</strong>
            <Button size="small" disabled={frozen || (shot.alternates?.length || 0) >= CREATOR_LIMITS.maxAlternates || !shot.copy.trim() || !shot.visual.trim()} onClick={saveTake}>存为对比版本</Button></div>
          {(shot.alternates?.length || 0) === 0 ? <p className="ed-meta">保存当前文案、画面描述与素材绑定，便于同镜 A/B 对比与随时采用。</p>
            : <ul className="ed-take-list">{shot.alternates.map((alt, n) => <li key={n}>
              <span className="ed-take-label">{alt.label} · {alt.copy.slice(0, 24)}</span>
              <div className="ed-row">
                <Button size="small" disabled={frozen} onClick={() => setCompare(compare === n ? null : n)}>{compare === n ? '收起对比' : '对比'}</Button>
                <Button size="small" disabled={frozen} onClick={() => applyTake(n)}>采用</Button>
                <Button size="small" type="danger" theme="borderless" disabled={frozen} onClick={() => removeTake(n)}>删除</Button>
              </div>
            </li>)}</ul>}
          {compareAlt && <div className="ed-compare">
            <div><strong>当前版本</strong>
              <Preview shot={shot} title={brand.name} index={index} count={shots.length} host={host} styleId={styleId} subtitleStyle={subtitleStyle}/>
              <p className="ed-meta">{shot.visual}</p></div>
            <div><strong>对比版本 {compareAlt.label}</strong>
              <Preview shot={{ ...shot, copy: compareAlt.copy, visual: compareAlt.visual, materialId: compareAlt.materialId }} title={brand.name} index={index} count={shots.length} host={host} styleId={styleId} subtitleStyle={subtitleStyle}/>
              <p className="ed-meta">{compareAlt.visual}</p></div>
            <div className="ed-row"><Button theme="solid" disabled={frozen} onClick={() => applyTake(compare)}>采用对比版本</Button>
              <Button type="tertiary" onClick={() => setCompare(null)}>关闭对比</Button></div>
          </div>}
        </div>
        <p className="ed-meta">未配画面时自动生成图卡。合成使用画面文字和所选音轨，未加音轨时为静音片。</p>
      </div>
    </div>
    {['choose', 'audio'].includes(panel?.kind) && panel?.kind === 'choose' && <div className="ed-strip">
      <div className="ed-row ed-spread"><strong>为第 {index + 1} 镜选择素材</strong>
        <Button type="tertiary" onClick={() => setPanel(null)}>收起</Button></div>
      <MediaLibrary brand={brand} key={panel.materialId || ''} host={host} onUse={useItem} intent={panel} pick="choose" disabled={frozen}/>
    </div>}
    <div className="ed-rail" aria-label="分镜顺序">{shots.map((s, i) =>
      <Button key={i} className="ed-step" theme={index === i ? 'solid' : 'light'} type={index === i ? 'primary' : 'tertiary'} aria-pressed={index === i}
        disabled={!!busy} onClick={() => selectShot(i)}>{num(i + 1)} {s.role} · {s.seconds}s</Button>)}
      <Button disabled={frozen || shots.length >= CREATOR_LIMITS.maxShots || total > CREATOR_LIMITS.maxTotalSeconds - 0.5} theme="outline" onClick={() => {
        edit({ shots: [...shots, { role: '补充', seconds: Math.min(3, Math.round((CREATOR_LIMITS.maxTotalSeconds - total) * 10) / 10), copy: '', visual: '', materialId: null, alternates: [] }] })
        setIndex(shots.length)
      }}>＋ 添加分镜</Button>
    </div>
  </section>
}

function AssetPreview({ host, id }) {
  const [kind, setKind] = useState(null)
  useEffect(() => {
    let ignore = false
    setKind(null)
    host.request('/materials?q=' + encodeURIComponent(id)).then(({ items }) => {
      const item = items.find(item => item.download_id === id)
      if (!ignore) setKind(item?.available ? item.kind : 'missing')
    }).catch(() => { if (!ignore) setKind('missing') })
    return () => { ignore = true }
  }, [id])
  if (kind === 'video') return <video muted autoPlay playsInline loop src={mediaURL(host, id)}/>
  if (kind === 'image') return <img src={mediaURL(host, id)} alt="分镜素材"/>
  return <span>{kind ? '画面不可用，请更换素材' : '加载中…'}</span>
}

const analysisStates = { queued: '排队中', downloading: '下载中', analyzing: '正在拆解', completed: '已完成', failed: '失败' }
const shotTime = s => Math.round((s.end - s.start) * 10) / 10

function Reference({ host, brand, disabled, initial, workId, onApply, onClose }) {
  const [selected, setSelected] = useState(initial || '')
  const [record, setRecord] = useState(null)
  const [history, setHistory] = useState(null)
  const [offset, setOffset] = useState(0)
  const [url, setUrl] = useState(() => workId ? 'https://www.douyin.com/video/' + workId : '')
  const [choose, setChoose] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [retry, setRetry] = useState(0)
  const { busy, run, error, setError } = useOperation()
  const path = '/breakdowns'
  const loading = disabled || !!busy
  useEffect(() => { setSelected(initial || ''); setChoose(false) }, [initial])
  useEffect(() => {
    let ignore = false, timer
    setConfirm(false)
    setRecord(null)
    setHistory(null)
    setError('')
    async function load() {
      try {
        if (selected) {
          const { breakdown } = await host.request(path + '/' + selected)
          if (ignore) return
          setRecord(breakdown)
          if (['queued', 'downloading', 'analyzing'].includes(breakdown.status)) timer = setTimeout(load, 1500)
        } else {
          const results = await host.request(path + '?type=ai_viral&limit=5&offset=' + offset)
          if (!ignore) setHistory(results)
        }
      } catch (e) { if (!ignore) setError(message(e)) }
    }
    load()
    return () => { ignore = true; clearTimeout(timer) }
  }, [selected, retry, offset])
  function submit(body) {
    run('拆解', async () => {
      const { breakdown } = await host.request(path, action({ ...body, useVision: false }))
      setSelected(breakdown.id)
      setChoose(false)
    })
  }
  const shots = record?.report?.shots || []
  return <section className="ed-strip ed-reference">
    <div className="ed-row ed-spread"><h3>拆解与复刻</h3>
      <div className="ed-row">{selected && <Button disabled={loading} onClick={() => setSelected('')}>更换参考片</Button>}
      <Button type="tertiary" disabled={loading} onClick={onClose}>收起</Button></div>
    </div>
    {error && <div role="alert" className="ed-error">{error} <Button size="small" onClick={() => setRetry(retry + 1)}>刷新</Button></div>}
    {!selected ? <>
      <div className="ed-entry">
        <Input value={url} disabled={loading} showClear placeholder="粘贴参考视频的抖音链接" aria-label="参考视频链接" onChange={setUrl}/>
        <Button disabled={loading || !url.trim()} loading={!!busy} onClick={() => submit({ url: url.trim() })}>拆解链接</Button>
        <Button disabled={loading} onClick={() => setChoose(v => !v)}>{choose ? '收起素材库' : '从素材库拆解'}</Button>
      </div>
      {choose && <MediaLibrary brand={brand} host={host} pick="reference" disabled={loading} onUse={item => submit({ downloadId: item.download_id })}/>}
      <p className="ed-meta">从链接拆解需要登录抖音。也可用已导入的视频做本地拆解，或复用已有记录。</p>
      {history?.items.map(item => <div className="ed-ref-item" key={item.id}>
        <span>{item.title} <small> · {analysisStates[item.status] || item.status}</small></span>
        <Button size="small" type="tertiary" disabled={loading} onClick={() => setSelected(item.id)}>查看拆解</Button>
      </div>)}
      {history?.total > 5 && <div className="ed-row">
        <Button size="small" disabled={!offset} onClick={() => setOffset(offset - 5)}>上一页</Button>
        <Button size="small" disabled={history.total <= offset + 5} onClick={() => setOffset(offset + 5)}>下一页</Button></div>}
    </> : record ? <>
      <strong>{record.title} · {analysisStates[record.status] || '等待结果'}</strong>
      {record.error && <p className="ed-error" role="alert">{record.error}</p>}
      {record.status === 'completed' && shots.length > 0 && <>
        <div className="ed-frames">{shots.slice(0, 12).map((s, i) =>
          <figure key={i}>
            {s.frame && <img loading="lazy" src={host.api + '/breakdowns/' + record.id + '/assets/' + encodeURIComponent(s.frame)} alt={'参考镜头 ' + (i + 1)}/>}
            <figcaption>{num(i + 1)} · {shotTime(s)} 秒</figcaption>
          </figure>)}
        </div>
        <p>{shots.length} 个镜头{shots.length > 12 ? '（仅展示前 12 镜）' : ''}。复刻时仅借用节奏，使用本项目的品牌资料重写分镜。最多 12 镜、45 秒，超限会合并或缩短。</p>
        <div className="ed-row">
          {!confirm ? <Button disabled={loading} onClick={() => setConfirm(true)}>套用参考节奏</Button> : <>
            <span>将替换当前分镜与画面绑定，保留配乐和素材库文件。</span>
            <Button theme="solid" disabled={loading} onClick={() => onApply(record.id)}>确认替换分镜</Button>
            <Button type="tertiary" disabled={loading} onClick={() => setConfirm(false)}>取消</Button>
          </>}
          <a href={host.api + '/breakdowns/' + record.id + '/VIDEO.md'} download>导出拆解报告</a>
        </div>
      </>}
    </> : !error && <p role="status">正在读取拆解…</p>}
  </section>
}
