# 抖音采集与内容复盘 · 0.8.2

基于已运行的采集助手，提供关键词发现、内部矩阵链接导入、评论与回复入库、定时刷新、查询导出和固定快照报告。DSH 插件按用户指定的 [dsh-guizang-design](https://github.com/op7418/dsh-guizang-design) 的 Host / Client / tools / Skill / 页面结构独立实现。

这是两个需要配合的交付件：本目录是管道服务；`dsh-douyin-pipeline/` 是 DSH 插件。采集助手是独立前置，不包含在插件 tgz 中。插件不替用户登录，不发布评论或私信，不做客户意向/负面真实性等 AI 判断。

## 运行前置

- Node.js 24 或以上（使用内置 `node:sqlite`）。Excel 解析依赖锁定的 ExcelJS 4.4.0；源码交付先执行 `npm ci --omit=dev --ignore-scripts`。
- 采集助手已启动，用户完成其授权登录。源码版和桌面版的端口可能不同，以实际运行地址为准；示例默认 `127.0.0.1:4765`，已知桌面版通常使用 `47652`，不能把端口猜测当健康验证。
- 本地配置 `config.json`，业务数据默认为本项目的 `data/`。不要打包或提交该文件和数据目录。

```sh
npm ci --omit=dev --ignore-scripts
cp config.example.json config.json
# 编辑collector.baseUrl、dataDir和调度设置后运行；不会自动安装采集助手。
node src/main.mjs
```

若使用单独的管道 `.tgz`，解压后将交付包的 `runtime-package-lock.json` 复制为同目录 `package-lock.json`，再运行上述 `npm ci`。不要把插件 tgz 当作包含采集助手或管道的独立应用。

可用 `PIPELINE_CONFIG` 指定独立配置文件，`PIPELINE_DATA_DIR` 指定数据目录，`PIPELINE_COLLECTOR_URL` 覆盖本机采集助手地址。配置文件中的相对数据目录按配置文件所在目录解析。

可选设置 `PIPELINE_API_TOKEN`；启用时，管道与插件进程必须使用同一个值。不要将令牌写进插件源码、文档或分发包。服务仅绑定本机，拒绝不匹配的Host和跨源请求。

由外层宿主托管（`PIPELINE_SUPERVISED=1`，桌面端或 launchd）时认证默认强制：未注入 `PIPELINE_API_TOKEN`（或 `config.server.apiToken`）的请求除 `/health` 外一律返回 401。独立部署若确实不需要令牌，必须显式设置 `PIPELINE_ALLOW_UNAUTHENTICATED=1`（或在配置中设置 `server.allowUnauthenticated: true`）关闭认证。

## 采集助手托管生命周期

管道进程是采集助手的**唯一生命周期宿主**：常驻（daemon）模式下管道自动探测并托管采集器的启停，桌面端和 launchd 只管理管道本身。一次性任务模式（`--once`）从不托管采集器。

启动方式解析优先级（找到第一个即用，全程 argv 数组、不经 shell）：

1. `config.collector.launch`：`{ "command": "…", "args": ["…"], "cwd": "…/目录" }`（`cwd` 必须是已存在的绝对路径目录）；
2. 环境变量 `PIPELINE_DDR_COMMAND`（+ 可选 `PIPELINE_DDR_ARGS`，JSON 字符串数组；`PIPELINE_DDR_CWD`）；
3. 采集助手源码目录探测：依次检查 `config.collector.ddrHome`、`PIPELINE_DDR_HOME`、`DDR_HOME`，以及项目兄弟目录 `../douyin-data-review-research/DouyinDataReview`、`../DouyinDataReview`（目录内需含 `collector/server.mjs`；按 `baseUrl` 端口启动）。

行为要点：

- 启动时先探活 `GET /v1/health`（1.5 秒超时）：已有健康采集器则进入“外部模式”，管道不重复拉起也不停止它；外部采集器连续 3 次探活失败才降级为“托管模式”由管道自行启动。
- 托管模式下每 5 秒探活：采集器进程退出或连续 3 次探活失败即重启（SIGTERM→3 秒→SIGKILL），退避 2s→4s→…上限 60s，持续健康 60 秒后重置；60 秒内失败 5 次进入 `failed`，停止重试。
- 管道退出（SIGINT/SIGTERM、桌面退出、`--stop`）时会先停下自己拉起的采集器；外部模式下的采集器不受影响。
- 通过 `GET /health` 的 `collectorDetail` 查看托管状态：`mode`（managed/external/starting/not_configured/disabled/failed）、`healthy`、`restarts`、`lastError`、`hint`。

开关与环境变量：

| 项 | 作用 |
|---|---|
| `collector.autoStart: false` 或 `PIPELINE_COLLECTOR_AUTOSTART=0` | 关闭托管（默认开启） |
| `PIPELINE_SUPERVISED=1` | 由外层宿主（launchd KeepAlive / 桌面端）托管时设置：每 60 秒比对 `src/**/*.mjs` 代码指纹，空闲（无 queued/running/pausing/terminating 任务）时自动退出以加载新代码；无此开关完全不重启 |
| `PIPELINE_EXIT_ON_STDIN_EOF=1` | 仅由提供 stdin 管道的父进程（桌面端）设置：父进程死亡（含 SIGKILL）时 stdin EOF 触发优雅关闭。launchd `/dev/null` stdin 场景禁止设置 |

因此：`scripts/ddr-supervisor.sh` 不再直接拉起/停止采集助手，只保证管道在线（由管道托管采集助手）；桌面端通过管道的环境变量传递采集助手配置，不再独立 spawn 采集器。`GET /health` 还提供 `apiVersion`、`startedAt`、`buildId`，`pipelineVersion` 改为读取 `package.json`；未知接口的 404 响应会提示“若管道进程早于当前代码启动，请重启管道服务后重试”。

## 升级已有实例

1. 先保留当前服务和配置，备份业务数据；SQLite运行时备份应使用数据库备份方式，不能只复制活跃WAL库的单个db文件。
2. 在维护窗口停止旧版采集服务，再启动新版，不能让两个版本同时采同一库。新版worker锁防止新版重复启动；旧版没有该锁，不能靠新版锁发现所有旧进程。
3. 首次启动做增量建表/加列，保留作品、评论、关键词和任务。queued/running/pausing 在重启后标记为 interrupted，paused 保留，terminating 收敛为 terminated。显式恢复支持恢复的原任务，或按需提交新任务。不会自动重放旧采集。
4. 数据迁移不可只靠回退源码撤销；需要回退时使用升级前的完整数据备份。不要覆盖用户Cookie、配对或飞书配置。

本轮开发未重启用户现有实例。源码候选版、打包、安装、实际加载和真实采集是不同验收状态。

## 业务规则

- 外部搜索：按任务固定参考时间筛选近15天，点赞≥50；详情再次核对，未知/非法/未来时间不算合格。内部矩阵链接导入不受该门槛限制。
- 作品按ID去重，来源与关键词使用关联表；同一作品可以同时属于外部发现和内部矩阵，跨词命中不会覆盖。
- 一级评论、二级回复保留作品与父级关系；新增计数不包含旧评论更新。没有平台ID时的本地标识会明确区分，不伪装为平台ID。
- 单轮预算、采集助手上限、分页异常、回复数量限制、会话失效和疑似文本截断都记录不完整原因。“success”仅描述本次可访问范围的执行结果，不是平台全量保证。
- 登录/验证受阻后暂停整个队列，暂停状态跨重启保存。完成用户侧登录处理后，显式解除全局暂停，再恢复支持恢复的原任务，或按需提交新任务。
- 调度默认关闭；启用后按配置时区（默认Asia/Shanghai）运行。任务不能互相重叠。原始日志为接口归一化观察及事件，不宣称保存了完整平台原始响应。

## 任务暂停、恢复、终止和删除

任务列表和详情提供按状态可用的操作。暂停排队任务立即生效；运行中的任务先进入“暂停中”，在请求安全边界保存进度、关闭采集会话，再进入“已暂停”。恢复沿用同一任务 ID、冻结的作品目标和搜索参考时间，跳过已完成作品；当前未完成作品可重新读取，评论按数据库身份去重。

搜索接口没有可跨会话恢复的稳定分页游标。搜索途中暂停会保留当时已发现的候选和不完整原因，恢复处理这些候选，不宣称补齐平台搜索全量。尚未发出搜索请求的任务恢复后才开始首次搜索。

终止后不再安排后续采集，保留已经取得的数据；正在进行的请求可能先返回，页面会显示“终止中”。成功、部分完成、失败、已终止任务可删除；其它状态先终止。删除移除任务及明细，不删除作品、评论或报告。已提交导入批次保留来源和“任务已删除”标记，重复提交原批次返回409，避免重新采集；需新任务时重新预览。

单任务恢复不解除登录/验证造成的全局暂停。先由用户解决平台登录问题，再显式解除全局暂停，之后恢复指定任务。queued/running/pausing 任务在重启后为 interrupted，需显式恢复；paused 保留，terminating 收敛为 terminated 并标记远端会话清理未确认。旧任务若没有可靠 checkpoint，恢复返回409，需新建任务；不会自动重放外部请求。

## 分享链接与 Excel 导入

在“数据导入”粘贴飞书 base/wiki 链接，选择数据表和分享链接列，读取源行；或上传 `.xlsx`，选择工作表、表头和字段映射。每次最多 1000 行，文件不超过 2 MiB。旧 `.xls` 请另存为 `.xlsx`。作品 ID 必须保存为文本；Excel 已舍入的数字、公式和 ID/链接冲突不会猜测修复。默认跳过空白工作表和前置空行，识别首个非空行；有标题行时手动指定实际表头。

预览只解析分享链接，不采集或写回。抖音短链解析生成文本作品 ID 和 `https://www.douyin.com/video/<ID>`。有效作品按 ID 去重提交采集，原始行、重复行和校验错误保留。首次可从源批次“回填解析结果”，将 ID 和网页链接写入单独列；原分享列不覆盖。目标列不存在时先在飞书新增文本“作品ID”和超链接“网页链接”，再读取结构。本插件不自动创建来源表的行或列。

采集后在作品列表查看点赞、评论、分享、收藏及完整性；作品下载后视频即归入素材库，同一作品只保留一条素材记录，作品行显示归入状态并可一键跳到素材库定位该条；博主列表汇总当前库中作品和已知互动；评论列表保留作品、评论者、父评论关系，支持筛选与完整 CSV 导出。未知指标保持未知，真实 0 保留。导入中的待采作品不伪装为已采作品，不进入报告。

在作品列表勾选作品，按作品 ID 匹配目标表，映射字段，核对逐行差异后执行回传。重复 ID 的全部匹配行会列入预览；未匹配不新建行，未采到的指标不覆盖原值。预览冻结目标、字段和源记录，执行前重新读取核对；遇到并发修改、权限或表结构变化会停止。飞书没有提供本实现可用的原子比较交换，外部编辑仍可能发生在最后一次核对与写入之间；执行后读回检查并标记不确定结果，不自动重试写入。

未提交导入预览和回传预览有效期均为 30 分钟。已提交批次保留来源，长任务完成后仍可重新生成回传预览；重新读取源表结构与源单元格后才写入。

## API

所有写请求使用 `Content-Type: application/json`；开启令牌时添加 `Authorization: Bearer <token>`。

| 接口 | 用途 |
|---|---|
| GET /health | 本机服务、采集器、关键词来源、暂停状态 |
| GET/POST /keywords | 查询/新增或启停关键词 |
| PATCH/DELETE /keywords/:id | 改名/启停；归档保留历史命中 |
| POST /jobs/keyword-search | `{ "keyword": "面提" }`；空对象使用启用关键词 |
| POST /jobs/link-import | `{ "links": ["作品链接"] }` |
| POST /jobs/refresh | `{ "scope": "internal" }`；支持external/all/指定ids |
| POST /jobs/resume | `{}`；解除本地暂停，旧任务不自动重放 |
| GET /jobs、/jobs/:id | 任务与逐条结果、失败/不完整原因 |
| POST /jobs/:id/pause、/resume、/terminate | 单任务暂停、同任务恢复、终止 |
| DELETE /jobs/:id | 删除终态任务记录；保留已采作品、评论与报告 |
| GET /works | account/url/keyword/source/since/until/limit/offset筛选分页 |
| GET /works?format=csv | 按相同筛选完整导出，不受分页limit截断 |
| GET /works/:id/comments[.csv] | 评论、回复关系及作品完整性 |
| POST /downloads | `{ "workId": "作品ID" }` 或 `{ "url": "作品链接" }`；入队即按视频建档，同一作品只保留一条素材记录 |
| GET /downloads | 本机下载记录；workId 过滤 |
| GET /materials | 素材库分页：kind（video/image/audio/archive/other）、status、q（可按作品 ID 定位） |
| DELETE /comments/:cid | 删除本机单条评论及其子回复；不影响抖音平台上的评论 |
| DELETE /works/:id/comments | 清空某作品在本机的全部评论记录 |
| POST /reports | title/source/since/until；创建固定快照 |
| GET /reports、/reports/:id | 报告目录与不可变报告数据 |
| POST /bitable/pull-keywords、/bitable/push-works | 旧关键词／作品同步 |
| GET /integrations/bitable/status；POST /bitable/schema | 手动集成状态、解析 wiki/base 与表字段 |
| POST /imports/bitable/preview；POST /imports/excel/preview | 来源解析预览（Excel 为 filename/contentBase64） |
| POST /imports/:id/remap；POST /imports/:id/commit | 新映射预览、幂等提交唯一作品 |
| GET /imports、/imports/:id | 导入批次和源行校验 |
| GET /accounts | q/source/limit/offset；博主和作品互动汇总 |
| GET /comments | workId/account/q/level/since/until/limit/offset；format=csv 全量筛选导出 |
| POST /writebacks/preview | workIds + 目标表 + 字段ID映射；或 importId 从可信源行回填 |
| POST /writebacks/:id/execute；GET /writebacks/:id | 执行冻结计划、只读查询状态 |
| GET /analysis?workId=&breakdownId= | 作品分析：内容侧指标、爆款率评分与爆款基线两侧对照 |
| POST /analysis/compare | 同上，并让管理设置里的模型给出与爆款基线的可比较差异 |
| POST /studio/clone-plan | 对标作品 + IP 人设 + 医美词条 → 5 镜合规克隆分镜方案，存入蓝图库 |

日期可用YYYY-MM-DD（按上海自然日）或带时区ISO时间。since/until筛选**首次采集时间**，不是作品发布时间。作品分页按稳定ID排序。

## 内容复盘口径

报告由数据库确定性计算，冻结作品数、账号数、关键词贡献、内外来源、已采一级/二级评论、已知累计互动和采集质量。它不是个人观看年报，也不把当前累计互动叫作年度新增。没有播放分母不算互动率；没有可比基线不算增长；null显示未知。相同作品的内外分项可以重叠，总数不重复。

报告页面及独立HTML导出使用同一个快照。后续采集不改变旧报告。采集助手的展示接口仍可能截断长文案/评论、忽略无cid评论；无法获得的数据不补造，真实接口完整性需实测。

## 飞书（可选）

沿用config.example.json中的bitable配置。手动来源读取／回传需 `manualEnabled: true`，并配置服务端飞书应用 appId/appSecret。应用需获目标 Wiki 节点和多维表格访问权限及相应读写权限；个人通过 CLI 能读取不代表应用身份具备权限。来源是同步表或其他受限表时可能不能写入，需在真实目标验证。

旧 `enabled` 控制关键词管理和旧同步；`autoPush` 新默认关闭，只有显式设为 true 才在任务后自动推送旧目标。通过新导入流程提交的作品会永久登记为显式回传对象，旧自动／手动推送均排除这些 ID，避免绕过预览流程。回传其新指标请使用作品列表“回传到多维表格”。

启用时，关键词由多维表格维护，本地关键词写接口返回409以避免被下次同步覆盖。飞书关键词拉取目前按词新增/更新，不是删除镜像：改名需先停用旧词并同步，再新增新词；删除前也要先停用并同步，不能直接删行后假设旧词已停止采集。作品与任务可同步；评论主数据保留在SQLite。飞书联通、权限和实际写入未由本地模拟测试证明，不应将“配置存在”称作“真实同步已验收”。

## 测试与打包

```sh
cd dsh-douyin-pipeline
npm ci
npm run typecheck
npm run build
npm test
npm run verify
npm pack --ignore-scripts
cd ..
npm test
npm pack --ignore-scripts
```

测试使用临时SQLite和模拟采集助手，不读取config.json或真实data，不发真实采集请求。浏览器演示fixture与真实数据严格分离。历史本机 scripts/ 下的接线、登录监视和真实采集冒烟脚本不包含在本次分发包，也不作为部署步骤执行。

内部交付还需在目标DSH版本验证插件安装、加载、侧栏入口和业务操作，以及授权的真实搜索/链接/评论/回复。标准Harness插件入口与Desktop专属工作台切换器不同；本包不硬依赖desktopWorkbenches服务。
