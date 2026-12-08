// 报告地址的唯一出处。不依赖 DOM，便于在 node 里直接测；app.js 只从这里取标准地址和匹配结果。

// 每份报告的标准地址。页内跳转写入地址栏、打开报告时做匹配，用的都是这一个函数。
export const reportHash = id => `#report/${encodeURIComponent(id)}`

// 当前地址对应服务端清单里的哪一份报告：把清单里每份报告的标准地址与当前地址做精确匹配，
// 返回的 id 一定是清单里服务端给的那一份。链接失效（已删除或格式不对）时返回 null。
export function matchReport(hash, reports) {
  for (const report of reports || []) if (reportHash(report.id) === hash) return report
  return null
}
