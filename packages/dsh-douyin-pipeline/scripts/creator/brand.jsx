import React, { useState } from 'react'
import { Button, Input } from '@douyinfe/semi-ui'
import { IconArrowRight, IconTick } from '@douyinfe/semi-icons'
import { brandIdeas, parseWords } from './ideas.mjs'
import { BRAND_STYLES, DEFAULT_BRAND_STYLE } from './contract.mjs'

const fields = [
  ['name', '品牌名称', '如 山野咖啡', 60],
  ['product', '主推产品或服务', '如 单杯挂耳咖啡', 100],
  ['audience', '你想触达谁', '如 周末露营的咖啡新手', 100],
  ['benefit', '核心卖点', '填写可以实际演示的特点', 160],
  ['goal', '内容目标', '如 引导收藏、到店咨询', 80],
  ['keywords', '关注词', '用逗号分隔，如 露营、手冲', 400],
  ['avoid', '禁用词', '用逗号分隔，如 绝对、第一', 400],
]

export function BrandBrief({ brand, saving, onSave, onClose }) {
  const [values, setValues] = useState(() => ({
    ...Object.fromEntries(fields.map(([key]) => {
      const current = brand?.[key]
      return [key, Array.isArray(current) ? current.join('，') : current ?? '']
    })),
    styleId: BRAND_STYLES[brand?.styleId] ? brand.styleId : DEFAULT_BRAND_STYLE,
    styleNote: brand?.styleNote ?? '',
  }))
  const [error, setError] = useState('')
  const textField = ([key, label, placeholder, max], index) => (
    <div key={key} className="brief-field">
      <label htmlFor={'brief-' + key}>{label}</label>
      <Input id={'brief-' + key} maxLength={max} placeholder={placeholder} value={values[key]}
        required={index < 3} disabled={saving} size="large"
        onChange={value => { setValues(old => ({ ...old, [key]: value })); setError('') }}/>
    </div>
  )
  function submit(event) {
    event.preventDefault()
    try {
      const body = Object.fromEntries(fields.map(([key]) => [key, values[key].trim()]))
      if (!body.name || !body.audience || !body.product) throw Error('请填写品牌名称、主推产品和目标人群。')
      body.keywords = parseWords(body.keywords)
      body.avoid = parseWords(body.avoid)
      body.styleId = values.styleId
      body.styleNote = values.styleNote.trim()
      onSave({ ...body, revision: brand?.revision || 0 })
    } catch (e) { setError(e.message) }
  }
  return <div className="brief-layout">
    <form className="brand-brief" onSubmit={submit}>
      <div className="brand-heading">
        <h2>{brand ? '编辑品牌档案' : '先认识你的品牌'}</h2>
        <p>{brand ? '修改会用于新项目，已保存的分镜和品牌资料保持原样。' : '填写三项信息，先选一个值得拍的题目。没有账号和素材也能开始。'}</p>
      </div>
      {fields.slice(0, 3).map(textField)}
      <details open={brand ? true : undefined}>
        <summary>卖点、目标和关键词（选填）</summary>
        <div className="brief-options">{fields.slice(3).map((field, index) => textField(field, index + 3))}</div>
        <div className="brief-options">
          <div className="brief-field">
            <label htmlFor="brief-styleId">风格锁定 · 视觉预设</label>
            <select id="brief-styleId" className="ed-select" value={values.styleId} disabled={saving}
              onChange={event => { setValues(old => ({ ...old, styleId: event.target.value })); setError('') }}>
              {Object.entries(BRAND_STYLES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </div>
          <div className="brief-field">
            <label htmlFor="brief-styleNote">风格锁定 · 语气与画面约束</label>
            <Input id="brief-styleNote" maxLength={200} placeholder="如 冷静专业、留白构图、不使用夸张感叹句" disabled={saving}
              value={values.styleNote} onChange={value => { setValues(old => ({ ...old, styleNote: value })); setError('') }}/>
          </div>
        </div>
      </details>
      {error && <p className="creator-error" role="alert">{error}</p>}
      <div className="button-line">
        <Button size="large" theme="solid" htmlType="submit" loading={saving} icon={brand ? <IconTick aria-hidden="true"/> : <IconArrowRight aria-hidden="true"/>}
          iconPosition="right">{brand ? '保存品牌档案' : '保存品牌，查看选题'}</Button>
        {brand && <Button type="tertiary" disabled={saving} onClick={onClose}>取消</Button>}
      </div>
    </form>
    <aside className="brief-preview">
      <div className="section-top"><h3>首组选题预览</h3><span>随输入更新</span></div>
      <ol>
        {brandIdeas(values).map(({ source, title }, index) => <li key={source.label}>
          <span className="idea-index">0{index + 1}</span>
          <div><span className="idea-kind">{source.label}</span><h4>{title}</h4></div>
        </li>)}
      </ol>
      <p>选定题目后，可按参考视频的节奏改编分镜，用品牌素材或原创图卡合成竖屏视频。</p>
    </aside>
  </div>
}
