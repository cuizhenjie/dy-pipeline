---
name: douyin-media-dl
description: 抖音作品采集与无水印视频/图文素材下载。通过本机采集助手异步下载素材到本机素材库，供逐帧拆解或内部复盘存档。
---

# Douyin-Media-DL · 抖音热门抓取与素材下载

负责将高热度对标作品的无水印视频或图文素材合规、稳定地采集下载到本机素材库，并与工作台「AI选题与拆解」联动。

## 标准执行流程

1. **检查采集通道状态**：
   - 调用 `douyin_status` 确认管道在线、`collector`（本机采集助手）是否可达。采集助手是唯一的取数与下载通道，未启动或未登录抖音时先让用户启动它，不要绕道其他外部通道。

2. **按热度筛选待下载作品**：
   - 使用 `douyin_works` 配合 `sort='digg_desc'` 或 `sort='engagement_desc'` 筛出目标关键词下的高赞作品 ID（`aweme_id`）。

3. **异步提交与状态追踪**：
   - 调用 `douyin_media_download(action='start', workId=...)` 提交异步下载（返回下载 ID，不阻塞网关）。
   - 用 `douyin_media_download(action='status', id=...)` 或 `action='list'` 轮询确认状态变为 `completed`，向用户报告本机文件名、字节大小与 SHA-256 校验值；提醒用户下载素材仅用于内部拆解学习，不得直接二传搬运。
