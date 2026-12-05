import { describe, expect, it } from 'vitest'
import {
  harnessShellContentSecurityPolicy,
  withHarnessShellContentSecurityPolicy
} from '../src/main/runtime/harness-runtime'

describe('harness shell content security policy', () => {
  it('keeps inline scripts allowed: the runtime injects per-boot bootstraps no hash can pin', () => {
    const policy = harnessShellContentSecurityPolicy()
    // build 5 打包实测：DSH 运行时每次启动往页面里注入动态内联引导脚本，哈希钉不住；
    // 且 CSP 里只要出现哈希，'unsafe-inline' 就会被浏览器忽略。所以这里必须整体放行内联，
    // 边界是「无 http(s) 脚本源」——远端脚本仍被拦。
    expect(policy).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
    expect(policy).not.toMatch(/script-src[^;]*sha256/)
  })

  it('carries the tightened directives with their documented relaxations', () => {
    const policy = harnessShellContentSecurityPolicy()
    expect(policy).toContain("default-src 'self'")
    // Plugin injections and inline style attributes need inline styles.
    expect(policy).toContain("style-src 'self' 'unsafe-inline'")
    // The plugin __jsExpr engine evaluates through new Function.
    expect(policy).toContain("'unsafe-eval'")
    // The frontend bundle ships an inline woff2 font as a data URL.
    expect(policy).toContain("font-src 'self' data:")
    // Markdown and attachment previews accept data/blob/dsh-app/web URLs.
    expect(policy).toContain("img-src 'self' data: blob: dsh-app: https: http:")
    expect(policy).toContain("media-src 'self' data: blob: dsh-app: https: http:")
    // The harness backend is a variable-port loopback origin (WebSockets bypass protocol.handle).
    expect(policy).toContain('ws://127.0.0.1:*')
    // Chromium rejects `[::1]:*` as an invalid CSP source; loopback stays by name only.
    expect(policy).not.toContain('[::1]')
    // The shell frames desktop-owned pages under dsh-desktop://desktop/.
    expect(policy).toContain("frame-src 'self' dsh-desktop:")
    expect(policy).toContain("object-src 'none'")
    expect(policy).toContain("base-uri 'self'")
  })

  it('stamps the policy onto HTML responses and keeps the rest of the headers', async () => {
    const handler = withHarnessShellContentSecurityPolicy(async () =>
      new Response('<!doctype html><html></html>', {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
      })
    )
    const response = await handler(new Request('dsh-desktop://harness/'))
    expect(response.headers.get('Content-Security-Policy')).toBe(harnessShellContentSecurityPolicy())
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('appends next to an existing policy instead of downgrading it (plugin pages ship their own)', async () => {
    // 插件页自带严格 CSP（script-src 'self'）：多份 CSP 按交集生效，覆盖会把它降级。
    const handler = withHarnessShellContentSecurityPolicy(async () =>
      new Response('<!doctype html><html></html>', {
        headers: { 'content-type': 'text/html', 'content-security-policy': "script-src 'self'" }
      })
    )
    const response = await handler(new Request('dsh-desktop://harness/douyin-pipeline/'))
    const policy = response.headers.get('Content-Security-Policy')
    expect(policy).toContain("script-src 'self'")
    expect(policy).toContain(harnessShellContentSecurityPolicy())
  })

  it('leaves non-HTML responses untouched', async () => {
    const handler = withHarnessShellContentSecurityPolicy(async () =>
      new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })
    )
    const response = await handler(new Request('dsh-desktop://harness/api/desktop/boot'))
    expect(response.headers.get('Content-Security-Policy')).toBeNull()
  })

  it('preserves status and empty bodies when stamping redirects', async () => {
    const handler = withHarnessShellContentSecurityPolicy(async () =>
      new Response(null, { status: 303, headers: { location: 'dsh-desktop://harness/', 'content-type': 'text/html' } })
    )
    const response = await handler(new Request('dsh-desktop://harness/login'))
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('dsh-desktop://harness/')
    expect(response.headers.get('Content-Security-Policy')).toBe(harnessShellContentSecurityPolicy())
  })
})
