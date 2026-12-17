const markup = `
  <form id="settings-form" class="stack">
    <div class="matrix-columns">
      <section class="card" aria-labelledby="settings-model">
        <div class="card-heading">
          <h2 id="settings-model">语言模型（DSH 全局配置）</h2>
          <span id="settings-llm-badge" class="badge neutral">读取中</span>
        </div>
        <p class="helper">直接使用外层 DSH 的全局模型配置，无需在此重复填写地址、模型或密钥；如需切换或鉴权，请前往 DSH 主界面「设置 → 模型」。</p>
        <p id="settings-llm-model" class="helper"></p>
        <p id="settings-llm-vision" class="helper"></p>
      </section>
      <section class="card" aria-labelledby="settings-collection">
        <div class="card-heading"><h2 id="settings-collection">关键词采集</h2></div>
        <p class="helper">保存后应用于新建的采集任务。</p>
        <label>每个关键词最多搜索页数<input name="searchMaxPages" type="number" min="1" max="10000" required></label>
        <label>每个关键词最多采集作品数<input name="maxWorksPerKeyword" type="number" min="1" max="10000" required></label>
        <label>作品发布天数上限<input name="publishedWithinDays" type="number" min="1" required></label>
        <label>作品最低点赞数<input name="minDiggCount" type="number" min="0" required></label>
      </section>
    </div>
    <div class="card-actions"><button type="submit" class="primary">保存设置</button></div>
  </form>`

export function createSettings({ request, withBusy, announce }) {
  const panel = document.getElementById('settings-panel')
  let version = 0
  async function load() {
    const generation = ++version
    const initial = await request('/settings')
    if (generation !== version) return
    panel.innerHTML = markup
    const form = panel.querySelector('form')
    const fields = form.elements
    const badge = panel.querySelector('#settings-llm-badge')
    const modelEl = panel.querySelector('#settings-llm-model')
    const visionEl = panel.querySelector('#settings-llm-vision')
    let saved
    function fill(value) {
      saved = value
      const llm = value.llm || {}
      badge.className = llm.enabled ? 'badge ok' : 'badge neutral'
      badge.textContent = llm.enabled ? '已连接 DSH 全局模型' : '未配置 DSH 全局模型'
      if (llm.enabled) {
        const providerLabel = llm.providerName || llm.provider || 'DSH 默认提供方'
        const modelLabel = llm.modelName && llm.modelName !== llm.model
          ? `${llm.modelName} (${llm.model})`
          : (llm.model || '未指定模型')
        modelEl.textContent = `当前模型：${providerLabel} / ${modelLabel}`
        visionEl.textContent = llm.supportsVision
          ? '视觉能力：当前全局模型支持图片输入，可用于爆款拆解抽帧解读。'
          : '视觉能力：当前全局模型不支持图片输入，如需抽帧解读请在 DSH 设置 → 模型 中切换支持图片的模型。'
      } else {
        modelEl.textContent = '当前模型：未检测到可用的 DSH 全局模型，AI 润色、视频解析与模型对比将保持离线状态。'
        visionEl.textContent = '请在 DSH 主界面「设置 → 模型」中完成模型配置后刷新本页。'
      }
      for (const group of [value.collector, value.filters]) {
        for (const [key, number] of Object.entries(group)) fields[key].value = number
      }
    }
    fill(initial)
    form.addEventListener('submit', event => {
      event.preventDefault()
      const patch = {}
      const candidate = {
        collector: { searchMaxPages: fields.searchMaxPages.valueAsNumber, maxWorksPerKeyword: fields.maxWorksPerKeyword.valueAsNumber },
        filters: { publishedWithinDays: fields.publishedWithinDays.valueAsNumber, minDiggCount: fields.minDiggCount.valueAsNumber },
      }
      for (const [group, values] of Object.entries(candidate)) {
        const diff = Object.entries(values).filter(([key, value]) => saved[group][key] !== value)
        if (diff.length) patch[group] = Object.fromEntries(diff)
      }
      return withBusy(event.submitter, async () => {
        if (!Object.keys(patch).length) return announce('设置已是最新。')
        const updated = await request('/settings', { method: 'PATCH', body: patch })
        if (generation === version) fill(updated)
        announce('管理设置已保存。')
      })
    })
  }
  return { load }
}
