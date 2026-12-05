# 社交任务工作台（dsh-workbench-socialtask）

在 DSH Desktop 里整页使用 **SocialTask**（社交任务 SCRM）：登录、人员、内容、批次、工单、SLA 与报表都在同一个页面完成，不需要切到浏览器。

## 使用

安装并重启 Harness 后，展开左侧栏，在左上角「工作台」右侧的当前工作台名称／切换区域选择「社交任务工作台」。

## 实现说明

- 布局：`customFrame: true` + `headerLayout: 'compact'`，业务页面占满主内容区域；需要 AI 协助时再通过宿主的工作台会话入口开始对话。
- 页面地址：`https://gwjs8n2vzk.coze.site`。
- 该站点返回 `X-Frame-Options: DENY`，普通 iframe 会被浏览器拒绝，因此使用 DSH Desktop 主窗口已启用的 `<webview>` guest 承载，并用独立持久分区 `persist:dsh-workbench-socialtask` 隔离第三方 Cookie；登录状态在重启后保留。
- 顶部工具栏提供「重新加载」与「在浏览器打开」；载入失败时可重试。宿主未启用 webview 时显示明确说明，不会静默留下空白页。
- 服务端入口（`dsh/index.js`）不注册本机接口，只用于把本包挂进 Harness 插件树。

## 包内容

```text
package.json          npm 与 DSH 插件声明（dsh.bundle.patch / dsh.client）
cordis.patch.yml      服务端入口插入插件树
dsh/index.js          服务端入口
lib/client.js         已构建的客户端单文件，desktopWorkbenches.register()
```

本包为本地工作台，未填写 `repository`；宿主会从客户端包名派生 `local:dsh-workbench-socialtask` 身份。
