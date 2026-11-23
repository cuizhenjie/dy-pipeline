// 验证 Stitch 远程 MCP 连通性与 API Key 权限。
// 用法：STITCH_API_KEY=<key> node scripts/verify-stitch-mcp.mjs
// 密钥只从环境变量读取，不写入任何文件。
const MCP_URL = 'https://stitch.googleapis.com/mcp'
const apiKey = process.env.STITCH_API_KEY

if (!apiKey) {
  console.error('缺少 STITCH_API_KEY 环境变量')
  process.exit(1)
}

let sessionId = null

async function rpc(payload) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'X-Goog-Api-Key': apiKey,
  }
  if (sessionId) headers['Mcp-Session-Id'] = sessionId
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  })
  sessionId = res.headers.get('mcp-session-id') || sessionId
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 500)}`)
  }
  const text = await res.text()
  if (!text) return null
  // Streamable HTTP 可能返回 SSE，取 data: 载荷
  const dataLines = text.split('\n').filter((line) => line.startsWith('data:'))
  const jsonText = dataLines.length > 0 ? dataLines.map((line) => line.slice(5).trim()).join('\n') : text
  return JSON.parse(jsonText)
}

async function main() {
  console.log('1/4 initialize 握手…')
  const init = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'dsh-stitch-verify', version: '1.0.0' },
    },
  })
  console.log(`   服务端: ${init?.result?.serverInfo?.name ?? '未知'} ${init?.result?.serverInfo?.version ?? ''}`.trim())

  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })

  console.log('2/4 tools/list 获取工具清单…')
  const tools = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  const names = (tools?.result?.tools ?? []).map((tool) => tool.name)
  console.log(`   共 ${names.length} 个工具: ${names.join(', ') || '(空)'}`)

  console.log('3/4 tools/call list_projects 验证密钥权限…')
  const projects = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'list_projects', arguments: {} },
  })
  if (projects?.error) throw new Error(`list_projects 返回错误: ${JSON.stringify(projects.error)}`)
  const content = projects?.result?.content ?? []
  for (const item of content) {
    if (item.type === 'text') console.log(`   ${item.text.slice(0, 800)}`)
  }
  if (projects?.result?.isError) throw new Error('list_projects 执行失败（密钥无效或无权限）')

  console.log('4/4 验证通过：MCP 可达、密钥有效、工具可调用')
}

main().catch((error) => {
  if (error.name === 'TimeoutError' || error.cause?.code === 'ETIMEDOUT') {
    console.error('连接超时：当前网络无法到达 stitch.googleapis.com（网络问题，非密钥问题）')
  } else if (String(error.message).startsWith('HTTP 401') || String(error.message).startsWith('HTTP 403')) {
    console.error(`密钥被拒绝：${error.message}`)
  } else {
    console.error(`验证失败：${error.message}`)
  }
  process.exit(1)
})
