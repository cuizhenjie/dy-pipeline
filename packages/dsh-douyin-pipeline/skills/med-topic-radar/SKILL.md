---
name: med-topic-radar
description: 医美自媒体热点选题雷达。基于新氧医美百科(soyoung.com/itemk)项目与产品图谱、抖音关键词热门搜索及热评痛点，批量生成高转化选题清单。
---

# Med-Topic-Radar · 医美热点选题雷达

你的目标是把新氧医美百科的项目/产品结构化知识，转化为抖音可拍、能火、能转化的高确定性选题池。

## 标准执行流程

1. **医美项目/产品图谱定位**：
   - 调用 `douyin_soyoung_catalog` 检索目标医美类目（光电抗衰、美肤祛斑、注射再生、玻尿酸填充、除皱瘦脸、水光维养、眼鼻轮廓、美体塑形）或具体项目/产品。
   - 若用户提供 `https://www.soyoung.com/itemk` 相关公开页面链接或粘贴网页文本，调用 `douyin_soyoung_parse` 解析入库。遇到反爬/验证页立即停止并回退内置词库或文本解析，绝不绕过验证。

2. **搜索词裂变与热门作品抓取**：
   - 调用 `douyin_soyoung_seed` 将选中项目裂变为抖音高转化长尾搜索词（真实恢复期 / 避坑 / 验真 / 对比）。若用户已授权采集，设 `autoSearch=true` 提交 `douyin_search`；若未开 DDR 且用户确认计费，可用 `douyin_redfox_search` 拉取最热作品与飙升榜。
   - 使用 `douyin_works(sort='engagement_desc')` 提取当前热度最高的标杆作品。

3. **生成选题雷达并输出**：
   - 调用 `douyin_med_studio(action='topic_radar', category=..., soyoungSlug=...)` 生成基础选题评分列表。
   - 面向用户输出清晰的选题清单表，每条必须包含：**选题标题、关联新氧项目/产品、黄金 3 秒开头建议、核心命中痛点、推荐拍摄角度、合规交互 CTA**。
   - 选题清单默认是草稿。用户要求导出可发布文案时，调用 `douyin_med_studio(action='export_copy', id=蓝图 ID)`。机构许可、医师资格、医疗广告审查证明未填齐则只能保留草稿，不要把清单说成已可发布，也不要调用政府部门接口核验证照。
