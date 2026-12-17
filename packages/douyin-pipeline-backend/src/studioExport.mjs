import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const MAX_EMBED_FRAMES = 8;
const MAX_FRAME_BYTES = 250 * 1024;

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(value) {
  return value == null || !Number.isFinite(Number(value)) ? '未获取' : Number(value).toLocaleString('zh-CN');
}

function fmtPct(value) {
  return value == null || !Number.isFinite(Number(value)) ? '未获取' : `${(Number(value) * 100).toFixed(1)}%`;
}

async function loadEmbeddedFrame(dataDir, breakdownId, frame, cache, budget) {
  if (!dataDir || !breakdownId || !frame) return '';
  if (!/^[a-f0-9-]{36}$/i.test(String(breakdownId)) || !/^frame-\d{3}\.jpg$/i.test(String(frame))) return '';
  const key = `${breakdownId}/${frame}`;
  if (cache.has(key)) return cache.get(key);
  if (budget.count >= MAX_EMBED_FRAMES) return '';
  const target = path.join(dataDir, 'breakdowns', breakdownId, frame);
  try {
    const st = await stat(target);
    if (!st.isFile() || st.size > MAX_FRAME_BYTES) return '';
    const bytes = await readFile(target);
    const dataUri = `data:image/jpeg;base64,${bytes.toString('base64')}`;
    budget.count += 1;
    cache.set(key, dataUri);
    return dataUri;
  } catch {
    return '';
  }
}

function svgScoreBar(label, value, max = 100) {
  const num = Number.isFinite(Number(value)) ? Math.max(0, Math.min(max, Number(value))) : 0;
  const pct = max > 0 ? Math.round((num / max) * 100) : 0;
  return `<div class="bar-wrap"><span class="bar-label">${esc(label)}</span><svg class="bar-svg" viewBox="0 0 100 6" role="img" aria-label="${esc(label)} ${pct}%"><rect width="100" height="6" rx="3" fill="#e5e5e8"/><rect width="${pct}" height="6" rx="3" fill="#7451f2"/></svg><span class="bar-val">${value == null ? '—' : esc(value)}</span></div>`;
}

function renderComplianceSection(compliance) {
  const c = compliance || {};
  const warn = c.status === 'warning';
  const hits = Array.isArray(c.hits) ? c.hits : [];
  return `<section class="card ${warn ? 'compliance-warn' : 'compliance-ok'}">
    <h2>医疗广告合规核验</h2>
    <p><strong>${warn ? `发现 ${hits.length} 处风险用语（已提供合规替换建议）` : '未命中《医疗广告管理办法》常见高风险违禁词'}</strong></p>
    ${hits.length ? `<ul>${hits.map(h => `<li><code>${esc(h.term)}</code>（${esc(h.category)}） → 建议替换为「${esc(h.replacement)}」</li>`).join('')}</ul>` : ''}
    <p class="muted">${esc(c.disclaimer || '以上为本地辅助自检，发布前仍须结合机构执业资质与广告审核规范。')}</p>
  </section>`;
}

export async function exportBlueprintHtml(blueprint, { dataDir } = {}) {
  const bp = blueprint || {};
  const payload = bp.payload || {};
  const cache = new Map();
  const budget = { count: 0 };

  let bodyHtml = '';

  if (bp.kind === 'benchmark_compare') {
    const items = Array.isArray(payload.items) ? payload.items : [];
    const cards = [];
    for (const item of items) {
      const thumb = await loadEmbeddedFrame(dataDir, item.rhythm?.breakdownId, item.rhythm?.coverFrame, cache, budget);
      cards.push(`<article class="bench-card ${item.isRecommended ? 'is-recommended' : ''}">
        <div class="bench-head">
          <div>
            <strong>#${esc(item.aweme_id)} · ${esc(item.author)}</strong>
            <div class="meta-row">
              ${item.isRecommended ? '<span class="badge ok">首选对标母版</span>' : ''}
              <span class="badge ${item.verdictCode === 'avoid' ? 'bad' : item.verdictCode === 'worth' ? 'ok' : 'info'}">${esc(item.verdict)}</span>
              <span class="badge neutral">Hook：${esc(item.hookType)}</span>
            </div>
          </div>
          <div class="score-pill">${esc(item.benchmarkScore)}<span>分</span></div>
        </div>
        ${thumb ? `<img class="thumb" src="${thumb}" alt="标杆作品 #${esc(item.aweme_id)} 首镜关键帧">` : ''}
        <p class="caption">${esc(item.caption)}</p>
        <div class="metrics-grid">
          <div><span>点赞</span><strong>${fmtNum(item.stats?.digg_count)}</strong></div>
          <div><span>藏赞比</span><strong>${fmtPct(item.ratios?.collectRatio)}</strong></div>
          <div><span>评赞比</span><strong>${fmtPct(item.ratios?.commentRatio)}</strong></div>
          <div><span>剪辑节奏</span><strong>${item.rhythm?.avgShotSeconds ? `${item.rhythm.shotCount}镜 · ${item.rhythm.avgShotSeconds}s/镜` : '未抽帧'}</strong></div>
        </div>
        ${svgScoreBar('综合对标分', item.benchmarkScore, 100)}
        ${svgScoreBar('内容爆款率', item.viralRate?.score, 100)}
        <p class="swap-box"><strong>换主角测试：</strong>${item.protagonistSwap?.passed ? '通过' : '未通过'} · ${esc(item.protagonistSwap?.reason || '')}</p>
        <div class="split-cols">
          <div><strong>借用结构</strong><ul>${(item.borrowStructure || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
          <div><strong>必须替换</strong><ul>${(item.replaceContent || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        </div>
      </article>`);
    }

    const dirs = (payload.cloneDirections || []).map(d => `<article class="dir-card">
      <div class="meta-row"><span class="badge info">${esc(d.personaLabel)}</span><span class="badge neutral">${esc(d.targetPacing)}</span></div>
      <h3>${esc(d.title)}</h3>
      <div class="tags">${(d.techniques || []).map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>
      <p><strong>建议开场 Hook：</strong>${esc(d.openingHook)}</p>
      <p><strong>内容切入角：</strong>${esc(d.angle)}</p>
      <p class="muted"><strong>合规提醒：</strong>${esc(d.complianceNote)}</p>
    </article>`).join('');

    bodyHtml = `
      <section class="card">
        <h2>多标杆横向对照结论</h2>
        <p>${esc(payload.comparisonSummary || '')}</p>
      </section>
      <section class="bench-grid">${cards.join('')}</section>
      <section class="card">
        <h2>三大差异化医美克隆方向</h2>
        <div class="dir-grid">${dirs}</div>
      </section>
    `;
  } else if (bp.kind === 'clone_plan') {
    const shots = Array.isArray(payload.shots) ? payload.shots : [];
    const rows = [];
    for (const s of shots) {
      const refThumb = await loadEmbeddedFrame(dataDir, s.originalRef?.breakdownId, s.originalRef?.frame, cache, budget);
      rows.push(`<tr>
        <td class="mono"><strong>${esc(s.timeRange)}</strong><br><small>${esc(s.beatLabel || '')}</small></td>
        <td>
          ${refThumb ? `<img class="shot-thumb" src="${refThumb}" alt="原片参考帧"><br>` : ''}
          <div><strong>原片节奏：</strong>${esc(s.originalRef?.timeRange || s.timeRange)}</div>
          <div class="muted">${esc(s.originalRef?.editingNote || '')}</div>
          <div class="muted">${esc(s.originalRef?.visualSummary || '')}</div>
        </td>
        <td>
          <div><strong>画面拍摄：</strong>${esc(s.visual)}</div>
          <div><strong>合规口播：</strong>${esc(s.voiceover)}</div>
          <div><span class="tag">花字：${esc(s.overlayText)}</span></div>
          ${Array.isArray(s.remixTechniques) && s.remixTechniques.length ? `<div class="tags">${s.remixTechniques.map(t => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
        </td>
      </tr>`);
    }
    const wb = payload.worthBenchmarking || {};
    bodyHtml = `
      <section class="card">
        <h2>克隆策略与人设定位</h2>
        <p><strong>IP 人设：</strong>${esc(payload.persona?.label || '')} · ${esc(payload.persona?.tone || '')}</p>
        <p><strong>对标评估：</strong>${esc(wb.verdict || '')}</p>
        <div class="split-cols">
          <div><strong>借用结构（可复用）</strong><ul>${(wb.borrowStructure || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
          <div><strong>替换内容（严禁搬运）</strong><ul>${(wb.replaceContent || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>
        </div>
      </section>
      <section class="card">
        <h2>原片节奏 vs 我方医美合规克隆 · 双栏可视化分镜表</h2>
        <table>
          <thead><tr><th>时间 / 节拍</th><th>原片参考（仅借节奏）</th><th>我方原创合规分镜</th></tr></thead>
          <tbody>${rows.join('')}</tbody>
        </table>
      </section>
      <section class="card">
        <h2>系列化续集选题</h2>
        <ol>${(payload.followUpTopics || []).map(f => `<li>${esc(f)}</li>`).join('')}</ol>
      </section>
    `;
  } else if (bp.kind === 'hook_lab') {
    const hb = payload.hookBreakdown || {};
    bodyHtml = `
      <section class="card">
        <h2>Hook 模型：${esc(hb.hookType || '待识别')}</h2>
        <p><strong>开头原句：</strong>${esc(hb.openingText || '')}</p>
        <p><strong>心理学机制：</strong>${esc(hb.psychology || '')}</p>
        <p><strong>流量信号：</strong>${esc((hb.viralSignals || []).join('；'))}</p>
      </section>
      <section class="card">
        <h2>四段式叙事结构逆向</h2>
        <table><thead><tr><th>阶段</th><th>目标</th><th>拆解洞察</th></tr></thead>
        <tbody>${(payload.scriptStructure || []).map(s => `<tr><td><strong>${esc(s.phase)}</strong></td><td>${esc(s.goal)}</td><td>${esc(s.detail)}</td></tr>`).join('')}</tbody></table>
      </section>
      <section class="card">
        <h2>5 条医美垂类黄金 3 秒改写钩子</h2>
        <ol>${(payload.rewriteHooks || []).map(h => `<li>${esc(h)}</li>`).join('')}</ol>
      </section>
    `;
  } else {
    const topics = Array.isArray(payload.topics) ? payload.topics : [];
    bodyHtml = `
      <section class="card">
        <h2>医美热点选题列表</h2>
        <table><thead><tr><th>#</th><th>选题标题与项目</th><th>黄金 3 秒 Hook</th><th>合规 CTA</th></tr></thead>
        <tbody>${topics.map(t => `<tr><td>${esc(t.rank)}</td><td><strong>${esc(t.title)}</strong><br><small>${esc(t.category)} · ${esc(t.targetProject)} · 推荐分 ${esc(t.potentialScore)}</small></td><td>${esc(t.hook3s)}</td><td>${esc(t.ctaDesign)}</td></tr>`).join('')}</tbody></table>
      </section>
    `;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>${esc(bp.title || '医美自媒体 SOP 方案')}</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f6f6f6;color:#272727;line-height:1.6}
.shell{max-width:1080px;margin:0 auto;display:grid;gap:16px}
.header{background:#ffffff;border:1px solid #e0e0e0;border-radius:6px;padding:20px}
.header h1{margin:0 0 6px;font-size:22px}
.sop-bar{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.sop-step{padding:4px 10px;border-radius:999px;font-size:12px;border:1px solid #d5d5da;background:#f6f6f6;color:#4f4f4f}
.sop-step.active{background:#7451f2;color:#ffffff;border-color:#7451f2}
.card{background:#ffffff;border:1px solid #e0e0e0;border-radius:6px;padding:18px;display:grid;gap:10px}
.card h2,.card h3{margin:0;font-size:17px}
.bench-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
.bench-card{background:#ffffff;border:1px solid #e0e0e0;border-radius:6px;padding:16px;display:grid;gap:10px;align-content:start}
.bench-card.is-recommended{border-color:#7451f2;box-shadow:0 0 0 1px #7451f2}
.bench-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}
.score-pill{font-size:22px;font-weight:700;color:#7451f2;white-space:nowrap}
.score-pill span{font-size:12px;font-weight:400;margin-left:2px}
.meta-row,.tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
.badge,.tag{display:inline-block;padding:2px 8px;border-radius:4px;font-size:12px;border:1px solid #d5d5da;background:#f6f6f6}
.badge.ok{color:#1d6b45;background:#e6f2ea;border-color:#b7dfc4}
.badge.warn{color:#8a5b24;background:#f8efdc;border-color:#e5cda0}
.badge.bad{color:#b3261e;background:#fbeae8;border-color:#f0c1bd}
.badge.info{color:#0066b1;background:#d6e5ff;border-color:#adc8f5}
.thumb,.shot-thumb{max-width:100%;width:180px;aspect-ratio:16/9;object-fit:cover;border-radius:4px;border:1px solid #e0e0e0}
.caption{font-size:13px;color:#4f4f4f;margin:0}
.metrics-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;padding:8px;background:#f6f6f6;border-radius:4px}
.metrics-grid span{display:block;font-size:11px;color:#6f6f6f}
.metrics-grid strong{font-size:13px}
.bar-wrap{display:grid;grid-template-columns:84px 1fr 36px;align-items:center;gap:8px;font-size:12px}
.bar-svg{width:100%;height:6px;display:block}
.bar-val{text-align:right;font-variant-numeric:tabular-nums}
.swap-box{margin:0;padding:8px 10px;background:#f6f6f6;border-left:3px solid #7451f2;font-size:13px}
.split-cols,.dir-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}
.dir-card{border:1px solid #e0e0e0;border-radius:6px;padding:14px;display:grid;gap:8px;background:#fafafa}
.dir-card p{margin:0;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{border:1px solid #e0e0e0;padding:10px;text-align:left;vertical-align:top}
th{background:#f6f6f6}
.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12px}
.muted{color:#6f6f6f;font-size:12px;margin:0}
.compliance-ok{border-left:4px solid #1d6b45}
.compliance-warn{border-left:4px solid #8a5b24;background:#fffaf0}
ul,ol{margin:0;padding-left:18px}
@media print{body{background:#fff;padding:0}}
</style>
</head>
<body>
<main class="shell">
  <header class="header">
    <div class="meta-row"><span class="badge info">医美自媒体 6 步闭环 SOP 离线交付件</span><span class="mono">${esc(bp.blueprint_id || '')}</span></div>
    <h1>${esc(bp.title || '医美自媒体 SOP 方案')}</h1>
    <p class="muted">生成时间：${esc(bp.created_at || new Date().toISOString())} · 本文件为单文件离线 HTML，已脱敏且无外网依赖</p>
    <div class="sop-bar">
      <span class="sop-step">01 词库定位</span>
      <span class="sop-step">02 热门抓取</span>
      <span class="sop-step">03 视听抽帧</span>
      <span class="sop-step ${bp.kind === 'benchmark_compare' ? 'active' : ''}">04 多标杆对照</span>
      <span class="sop-step ${bp.kind === 'hook_lab' ? 'active' : ''}">05 钩子拆解</span>
      <span class="sop-step ${bp.kind === 'clone_plan' ? 'active' : ''}">06 克隆分镜与合规</span>
    </div>
  </header>
  ${bodyHtml}
  ${renderComplianceSection(payload.compliance)}
</main>
</body>
</html>`;
}
