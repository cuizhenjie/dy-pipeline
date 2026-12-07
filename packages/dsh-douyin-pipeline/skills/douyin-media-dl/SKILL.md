---
name: douyin-media-dl
description: 抖音热门作品双模采集与无水印视频/图文素材下载。支持通过本机 DouyinDataReview(DDR) 主通道与可选 RedFox 免登录通道异步下载素材到本地，供逐帧拆解或内部复盘存档。
---

# Douyin-Media-DL · 抖音热门抓取与素材下载

负责将高热度对标作品的无水印视频或图文合规、稳定地下载到本机下载目录，供逐帧拆解或内部复盘，并与工作台「AI选题与拆解」联动。

这些下载**不是**可复用素材库。他人成片只留在下载队列，不能登记进素材库，也不能作为克隆分镜的镜头素材。可复用素材只来自本账号成片（`own_finished`）或用户已获授权的素材（`authorized_grant`），且授权状态必须是 `authorized`。

## 标准执行流程

1. **检查采集通道状态**：
   - 先调用 `douyin_status` 确认管道在线情况、`collector`（本机 DDR）是否可达，以及 `redfox` 是否已配置可用密钥。
   - 本机 DDR 可达时优先走 DDR 免费主通道（支持全量详情与一级/二级评论）；DDR 离线且用户希望免登录快速取数/下载时，必须先向用户说明 RedFox 计费规则并获得明确确认，再调用 `douyin_redfox_search(confirm=true)` 或指定 `channel='redfox'`。

2. **按热度筛选待下载作品**：
   - 使用 `douyin_works` 配合 `sort='digg_desc'` 或 `sort='engagement_desc'` 筛出目标关键词下的高赞作品 ID（`aweme_id`）。

3. **异步提交与状态追踪**：
   - 调用 `douyin_media_download(action='start', workId=..., channel='auto')` 提交异步下载（返回下载 ID，不阻塞网关）。
   - 用 `douyin_media_download(action='status', id=...)` 或 `action='list'` 轮询确认状态变为 `completed`，向用户报告本机文件名、字节大小与 SHA-256 校验值；提醒用户下载文件仅用于内部拆解学习，不得直接二传搬运，也不得调用素材库接口把该下载收成可复用素材。
