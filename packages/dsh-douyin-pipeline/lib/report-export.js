import { readFile } from 'node:fs/promises'
import { escapeHtml } from '../dashboard/report-view.js'

/** Export the same renderer and immutable payload, with no runtime API access. */
export async function buildReportHtml(snapshot) {
  if (!snapshot || snapshot.schemaVersion !== 1 || typeof snapshot.id !== 'string') throw new Error('不支持的报告快照')
  const [css, renderer] = await Promise.all([
    readFile(new URL('../dashboard/report.css', import.meta.url), 'utf8'),
    readFile(new URL('../dashboard/report-view.js', import.meta.url), 'utf8'),
  ])
  const data = JSON.stringify(snapshot).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  const code = renderer.replace(/^export /gm, '').replace(/<\/script/gi, '<\\/script')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"><title>${escapeHtml(snapshot.title)}</title><style>${css}</style></head><body class="report-export"><main id="report" aria-label="内容复盘报告"></main><script>${code}\nconst snapshot=${data};mountReport(document.getElementById('report'),snapshot);</script></body></html>`
}
