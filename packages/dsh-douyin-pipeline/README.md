# 抖音采集与内容复盘 · DSH 插件 0.5.0

面向内部运营的本机工作台：作品搜索与采集、矩阵链接导入、任务追踪、作品/评论查询与 CSV、不可变内容复盘快照、离线交互 HTML。

沿用标准 DSH 插件形态（bundle patch、模型工具、技能 provider、sidebar/main slots 与同源 iframe），结构参考用户指定的 [dsh-guizang-design](https://github.com/op7418/dsh-guizang-design)。本版本独立实现业务与展示，没有复制该 AGPL 项目的源码或素材，也没有依赖 Desktop 专属工作台服务。

## 前置与支持范围

- DSH Harness 提供 `tools`、`webServer`、`skills.registerProvider`，客户端提供 `slots`、React 和 `window.__ModuleLoader__`。
- 插件通过本机 HTTP 请求独立 `douyin-pipeline` 服务（默认 `127.0.0.1:4770`）。管道使用 Node >= 24，负责 SQLite、采集任务、定时更新及可选飞书同步；本包不包含管道数据库、凭据或 DouyinDataReview 二进制。
- DouyinDataReview 由用户按授权范围登录并保持可用；遇登录、验证码和平台限制需人工处理。
- 首版仅接受**loopback HTTP 的 DSH Web 来源**（localhost / 127.0.0.1 / ::1），不声称兼容远程或 HTTPS 部署。Desktop 自定义协议的代理是否保留预期 Origin，必须在实际安装版本验证；不为通过校验而放宽任意来源。
- 不安装、重启或配置真实 DSH / DouyinDataReview；这属于部署阶段。工具自测、包生成均不等同于真实采集验收。

## 页面与工具

页面地址是 `#<页面>` 片段，支持前进 / 后退和直接打开；关键词不再单独成页，旧的 `#keywords` 书签会落到作品搜索。

| 分组 | 页面 | 能力 |
|---|---|---|
| — | 概览 | 唯一作品数、内外来源数、启用词、最近任务、服务状态；推荐操作顺序与创作入口 |
| 采集 | 作品搜索 | 输入关键词先查本地作品库，需要新数据时用同一个词发起抖音搜索采集；关键词的新增、启停、删除和「采集全部启用词」都在这一页；来源、排序、文案、账号、链接、首次采集时间筛选与分页；作品详情里可导出该作品的本地评论 CSV |
| 采集 | 作品导入 | 批量作品链接 / 分享口令导入；按来源或指定 ID 刷新互动量与评论 |
| 采集 | 采集任务 | queued/running/success/partial/blocked/failed、失败原因、作品级明细；暂停、恢复、终止、删除记录 |
| 洞察 | 博主列表 | 本地作品发布者查询，已知粉丝和本地互动汇总 |
| 洞察 | 评论列表 | 跨作品查询、分页、线程与实际回复对象、筛选结果 CSV |
| 洞察 | 报告库 | 创建固定快照，六章节互动复盘、键盘切换、数字动画、减少动态效果、离线单 HTML 导出 |
| 创作 | AI 选题与拆解 | 按本地作品库互动排序的医美选题雷达（库不足时说明原因）、Hook-Lab 钩子拆解与合规克隆分镜、医疗广告违禁词自检、无水印素材下载 |
| 创作 | 医美百科词库 | 解析新氧项目 / 产品图谱，裂变抖音搜索词，入库或直接搜索 |
| 数据 | 数据导入 | 多维表格 URL、数据表选择、字段映射；Excel .xlsx 预览、源行校验、按唯一作品提交采集、解析结果回填 |

### 界面约定

界面是随包的原生 HTML / CSS / ES 模块：没有运行时框架，没有构建步骤，也不依赖任何 CDN。设计令牌全部定义在 `dashboard/styles.css` 的 `:root`，由 `test/design-tokens.test.mjs` 守护。

- **每页只有一个实心主按钮**，即页面级主动作，使用强调色；步骤卡片里的提交、表格行内重复出现的操作一律用描边按钮，破坏性操作用红色描边。改页面时先确认实心主按钮没有变成两个。
- **列多的数据表用固定布局**（`table-fixed` + 列类定宽）。表格比卡片宽时在卡片内横向滚动，操作列吸附在右缘（容器查询，阈值取各表最小宽度减 1）；容器窄于 560px 时取消吸附，操作列随表格滚动。
- **纯数字列加 `.num`**：右对齐 + 等宽数字，上下可比。行内复选框套一层 `label.check-hit`，点击区域扩到 24px，并提供可访问名称。
- **导航**：页面宽于 1260px 时侧栏常驻，否则改为抽屉（遮罩、焦点移入抽屉、关闭后焦点还给按钮、Tab 在抽屉内循环）；不宽于 1020px 时收紧页面留白。桌面端页面以 iframe 填满主区域，1440 宽的窗口里页面约 1200px，所以这种窗口下就是抽屉。
- **令牌**：`--text-body` 是字号令牌（16px），正文文字颜色用 `--text-regular`。暗色主题覆盖的是原型令牌，`--danger` 这类别名必须在暗色块里重新声明，否则仍取亮色值。等宽字体不小于 12px；间距一律取 4px 网格上的令牌。
- **图标**只用内联 SVG 雪碧图（Lucide），不用 emoji；图标一律 `aria-hidden="true"`，纯图标按钮必须有 `aria-label`。
- **新增脚本、样式或字体**要先登记 `lib/index.js` 的静态白名单，否则 404；模块之间只用相对路径导入，测试会检查导入图里的每个文件都在白名单内。

23 个工具：`douyin_job_control`、`douyin_comment_delete`、`douyin_bitable_schema`、`douyin_import_batch`、`douyin_accounts`、`douyin_comment_list`、`douyin_writeback`、`douyin_status`、`douyin_keywords`、`douyin_keyword_add`、`douyin_keyword_update`、`douyin_keyword_remove`、`douyin_search`、`douyin_import_links`、`douyin_refresh`、`douyin_resume`、`douyin_job`、`douyin_works`、`douyin_comments`、`douyin_bitable_sync`、`douyin_report_create`、`douyin_reports`、`douyin_report`。

工具清单的单一来源是 `lib/tool-manifest.js`；新增或删除工具必须同步它，否则 `npm run verify` 门禁与插件测试会同时失败，而不是悄悄漂移。

## 删除本地评论

`douyin_comment_delete` 与工作台的评论删除按钮调用同一组管道接口：`DELETE /comments/:cid` 删单条评论（子回复一并删除），`DELETE /works/:id/comments` 清空某作品的全部本地评论。只影响本机 SQLite 库，**不删除抖音平台上的评论**；下次采集会重新采回被删的评论。工具要求显式 `confirm: true`，删除不可恢复。

飞书管理的关键词目前通过 upsert 同步新增和启停，远端改名或删除不会自动镜像删除本地旧词。改名应先禁用旧词并同步，再新增新词；删除前先禁用并同步。本地模式的改名/删除功能不受这一同步限制。

`douyin-collect` 与 `douyin-interaction-review` 随包自动注册，不必再复制到用户全局 skill 目录。旧的 `scripts/install-skill.sh` 已停止使用，避免全局高优先级旧说明覆盖随包版本。

## 统计与需求边界

- 按近 15 天、点赞 ≥ 50 发现外部作品；具体采集预算与规则由管道配置控制。页面不谎称能采集全部公开内容。
- source=internal 是内部素人矩阵，external 是外部关键词发现；同一作品可以双重归属，汇总去重。
- 日期筛选是**作品首次采集时间**。YYYY-MM-DD 按 Asia/Shanghai 的一天解释；互动指标为入选作品最新累计值，不是期间新增量。
- 快照固定 metrics、works、quality 与 limitations；展示和导出不重新采集、不读取实时数据覆盖快照。
- 缺失显示“未获取”，不当零；本地评论量不等于平台评论量；没有历史基线不计算增长，不把短期数据包装成完整年度报告。
- 不做客户咨询、钩子、负面情绪、真实性等 AI 判断，不自动回复或发送消息。

## 配置

配置仅由插件宿主进程环境传入，前端不读取凭据。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PIPELINE_BASE_URL` | `http://127.0.0.1:4770` | 必须是本机 HTTP origin，不允许凭据、路径和任意外部主机 |
| `PIPELINE_API_TOKEN` | 未设置 | 可选管道鉴权令牌，仅 Host 转发为 Bearer，须与管道一致 |
| `PIPELINE_TIMEOUT_MS` | `60000` | 单请求超时 |
| `PIPELINE_JOB_POLL_MS` | `4000` | 工具等待任务时轮询间隔 |
| `PIPELINE_DEEP_WAIT_MS` | `120000` | 工具最长等待，仍在运行则返回完整任务 ID |
| `PIPELINE_MAX_OUTPUT_CHARS` | `20000` | 对话输出截断上限 |
| `PIPELINE_EXPORT_DIR` | 当前用户 Downloads | 工具导出目录；文件名含唯一标识，不覆盖已有导出 |

HTTP 代理只开放固定路径、方法和查询参数；写请求要求同源 Origin、`X-Douyin-Request: workbench`、JSON，最大 64 KiB；不转发调用者认证头或任意 URL。静态资源采用显式白名单，内容安全策略不放行任何内联脚本或样式（`script-src 'self'; style-src 'self'`，没有 nonce、`unsafe-inline` 或 `unsafe-eval`）。报告深链 `#report/<id>` 只表示「打开一份报告」的意图：页面先读取报告清单，拿服务端返回的 id 组成的标准地址与当前地址做精确匹配，命中后才请求快照，地址栏本身从不提供 id；清单里没有的地址在页面内说明，不弹错误提示。HTML 导出使用独立原生渲染器（同一快照口径），脚本/样式内嵌，`connect-src 'none'`，无数据网络请求；原作品链接由用户点击后打开。

## 交付与内部验证

界面是随包的原生 ES 模块，没有构建步骤，也没有 npm 运行时依赖（侧栏入口用的 React 由 DSH 客户端在运行时提供）。源码维护需 Node >= 24：

```sh
cd dsh-douyin-pipeline
npm test        # 路由、安全头、组件、设计令牌与工具契约
npm run verify  # 工具注册与参数契约
npm pack --ignore-scripts
# 检查包内只有 files 声明的运行文件，无配置、数据库、凭据或个人绝对路径
# tar -tzf dsh-douyin-pipeline-0.5.0.tgz
```

将 `.tgz` 通过目标 DSH 版本实际支持的插件管理器安装，包的 `dsh.bundle.patch` 自动加入 `douyin` 插件层；安装后不需要编译或 CDN。开发联调可使用目标 Profile 支持的 file 依赖；不能把开发机绝对路径写进交付配置。部署时分别验证依赖安装、bundle 激活、客户端模块加载、侧栏“抖音工作台”、iframe 请求和实际业务操作。不要仅凭安装成功或服务日志判定 UI 已可用。

首版包含标准侧栏插件入口，没有注册 `desktopWorkbenches` 专属市场身份。需要适配该入口时应追加薄适配层及真实版本验证，而非同时注册两个有状态工作台。

推荐交付包同时提供：本插件 tgz、版本配套管道源码与启动说明、配置模板、数据库备份/迁移说明、DDR 版本与独立安装指引、验收表。插件卸载不删除管道数据；禁用前先处理后台任务，插件生命周期与独立管道服务不同。

## 验证边界

`npm test` 使用临时本机 HTTP 服务和合成快照，覆盖路由白名单、同源写保护、请求上限、内容安全策略、报告地址匹配、HTML 注入、不可变离线导出与工具输入/鉴权；不读取真实 config/data、不请求抖音或飞书。

`npm run verify` 为工具注册与参数的快速契约检查。实际 DSH 安装/重载/卸载、实际登录采集、飞书同步、Windows/macOS 安装包及用户数据迁移必须独立验收，不由这些测试替代。

自有代码为 MIT；随包的第三方资源遵守各自许可（DM Sans、Lustria、Martian Mono 字体为 SIL OFL 1.1，Lucide 图标为 ISC），全文见 `licenses/`，不将整包笼统标作纯 MIT。DouyinDataReview 为独立上游组件，其原有许可和版权声明保持不变。

## 0.4 导入与回传

数据导入页先读取多维表格字段和数据表，列映射使用稳定 field_id；分享链接列（可能名为 SourceID）应映射到“分享链接 / 作品链接”，不能把列名当作已解析作品 ID。Excel 仅接受不超过 2 MiB 的 .xlsx，后端解析，支持选择工作表及表头行。预览解析短链并展示标准网页 URL，保留无效和重复源行；提交才触发采集。提交批次的作品退出旧自动回传，后续通过显式回传更新。

“回填解析结果”从持久化导入批次绑定原目标和源记录，可在采集前回填 ID 与网页链接。先在原表准备独立文本“作品ID”和文本/超链接“网页链接”列；原分享列不可覆盖。插件不自动建行、建列。

回传只针对明确指定的作品 ID（一次最多 1000 个）：读取目标表字段后选择回传指标，生成逐行预览。先核对匹配作品数、影响行数、重复 ID、旧值与新值，再确认写入。未知指标和未匹配行跳过；执行前核对远端变化，发生冲突、失败或不确定结果后先只读刷新，不自动重放写入。前端不保存应用凭据或默认真实表链接。

Host 对 Excel preview 单独放宽到 3 MiB JSON，其他写请求仍 64 KiB，全部保持同源和自定义请求头检查。Excel 上传仅在页面提供；模型工具不读取任意本地文件路径。新批次工具的 mapping 和回传工具的 fields 使用严格校验的 JSON 字符串，不接受未知字段或嵌套值。

## 单任务暂停、恢复与终止

任务列表和详情按实时状态提供控制。暂停适用于排队/运行；恢复适用于已暂停/已中断/采集受阻，沿用同一任务 ID，继续未完成部分。暂停和终止采用协作检查点，可能先显示“正在暂停/正在终止”，当前请求结束后才落为最终状态。暂停、恢复点击即提交；终止、删除弹出包含具体任务 ID 与目标的确认框。

终止后不能恢复。删除仅适用于已完成、部分采集、失败、已终止的任务，只删任务记录和明细，保留作品、评论与报告。已暂停任务需要先终止再删除。请求中的任务在列表重绘或详情同时打开时仍锁定，防止重复操作。

单任务恢复与全局平台暂停不同。若服务返回 global_collection_paused，应先在采集器人工完成登录/验证，再解除全局暂停，最后恢复指定任务；插件不绕过验证或自动解除。Host 新增 POST `/jobs/:id/pause|resume|terminate` 和 DELETE `/jobs/:id`，均为 JSON `{}`。`douyin_job_control` 的 action 为 pause/resume/terminate/delete，严格校验完整任务 ID，并如实报告过渡状态。
