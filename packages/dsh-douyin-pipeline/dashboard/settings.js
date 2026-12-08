const markup = `
  <form id="settings-form" class="stack">
    <div class="matrix-columns">
      <section class="card" aria-labelledby="settings-model">
        <div class="card-heading"><h2 id="settings-model">语言模型（LLM）</h2></div>
        <label class="check-label"><input name="enabled" type="checkbox">启用模型润色</label>
        <p class="helper">启用后，选题开场、拆解改写和分镜口播的草稿与相关文案会发送至下方服务。</p>
        <label>API 基础地址<input name="baseUrl" type="url" placeholder="https://api.example.com/v1" maxlength="1024" spellcheck="false"></label>
        <label>模型名称<input name="model" maxlength="200" placeholder="服务商提供的模型 ID" spellcheck="false"></label>
        <label>API Key<input name="apiKey" type="password" maxlength="4096" autocomplete="new-password" aria-describedby="settings-key-status"></label>
        <p id="settings-key-status" class="helper"></p>
        <label class="check-label"><input name="removeKey" type="checkbox">清除已保存的密钥</label>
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
    let saved
    function sync() {
      fields.baseUrl.required = fields.model.required = fields.enabled.checked
      fields.apiKey.disabled = fields.removeKey.checked
      const destinationChanged = fields.baseUrl.value.trim().replace(/\/+$/, '') !== saved.llm.baseUrl
      let hint = '密钥可留空，具体取决于模型服务的要求。'
      if (saved.llm.hasApiKey) hint = destinationChanged ? '更换服务地址后，旧密钥会被清除。' : '已保存密钥。留空可保留，输入新值可替换。'
      panel.querySelector('#settings-key-status').textContent = hint
    }
    function fill(value) {
      saved = value
      fields.enabled.checked = value.llm.enabled
      fields.baseUrl.value = value.llm.baseUrl
      fields.model.value = value.llm.model
      fields.apiKey.value = ''
      fields.removeKey.checked = false
      fields.removeKey.disabled = !value.llm.hasApiKey
      for (const group of [value.collector, value.filters]) {
        for (const [key, number] of Object.entries(group)) fields[key].value = number
      }
      sync()
    }
    fill(initial)
    fields.baseUrl.addEventListener('input', () => { fields.apiKey.value = '' })
    form.addEventListener('input', sync)
    form.addEventListener('submit', event => {
      event.preventDefault()
      const patch = {}
      const candidate = {
        llm: { enabled: fields.enabled.checked, baseUrl: fields.baseUrl.value.trim(), model: fields.model.value.trim() },
        collector: { searchMaxPages: fields.searchMaxPages.valueAsNumber, maxWorksPerKeyword: fields.maxWorksPerKeyword.valueAsNumber },
        filters: { publishedWithinDays: fields.publishedWithinDays.valueAsNumber, minDiggCount: fields.minDiggCount.valueAsNumber },
      }
      for (const [group, values] of Object.entries(candidate)) {
        const diff = Object.entries(values).filter(([key, value]) => saved[group][key] !== value)
        if (diff.length) patch[group] = Object.fromEntries(diff)
      }
      if (fields.removeKey.checked || fields.apiKey.value) {
        patch.llm ??= {}
        patch.llm.baseUrl = candidate.llm.baseUrl
        patch.llm.apiKey = fields.removeKey.checked ? null : fields.apiKey.value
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
