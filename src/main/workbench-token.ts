import { randomBytes } from 'node:crypto'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'

let writeToken: string | null = null

// 每次应用启动生成一次：env 传给插件宿主校验写请求，IPC 下发给页面随写请求携带。
// 静态的工作台标记只是意图标记，防不住会话内其他源的 iframe；随机令牌才是会话凭证。
export function workbenchWriteToken(): string {
  if (!writeToken) {
    writeToken = randomBytes(32).toString('base64url')
    process.env.WORKBENCH_WRITE_TOKEN = writeToken
  }
  return writeToken
}

export function registerWorkbenchWriteTokenIpc(assertSender?: (event: IpcMainInvokeEvent) => void): void {
  ipcMain.handle('workbench:write-token', (event) => {
    assertSender?.(event)
    return workbenchWriteToken()
  })
}
