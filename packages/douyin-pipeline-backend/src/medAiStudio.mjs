import { resolveCloneAssets } from './assetLibrary.mjs';
import { generateStudioCopy } from './studioLlm.mjs';
import { buildAnalysis } from './workAnalysisService.mjs';
import { computeCutRhythm } from './videoWatchLite.mjs';

// 发布门禁只看这三项是否已由运营人员填写。不按编号格式推断真伪，也不访问政府部门接口。
const CREDENTIAL_FIELDS = [
  { key: 'institutionLicense', label: '机构许可' },
  { key: 'physicianQualification', label: '医师资格' },
  { key: 'adReviewCertificate', label: '医疗广告审查证明' },
];
const CREDENTIAL_MAX = 200;
const PUBLISH_GATE_NOTE = '本记录只作为草稿保存。导出可发布文案前，须由运营人员填写机构许可、医师资格和医疗广告审查证明。系统不对接政府部门核验接口，也不自动判断证件真伪。分镜与选题只提供合规文案及自有素材拍摄说明，不复制对标原片。';
const OWN_ASSET_POLICY = '导出内容只有分镜文案与拍摄说明。画面须使用本机构自有实拍或已获授权的素材，不得搬运对标原片画面、字幕或患者对比照，也不提供原片文件。';

function normalizeCredential(value, label) {
  if (typeof value !== 'string') {
    throw Object.assign(new Error(`${label}需要填写文本`), { status: 400, code: 'invalid_request' });
  }
  const trimmed = value.trim();
  if (trimmed.length > CREDENTIAL_MAX) {
    throw Object.assign(new Error(`${label}不能超过 ${CREDENTIAL_MAX} 个字符`), { status: 400, code: 'invalid_request' });
  }
  return trimmed;
}

function draftPublishGate() {
  return { mode: 'draft_until_credentials', note: PUBLISH_GATE_NOTE };
}

const COMPLIANCE_RULES = [
  {
    category: '绝对化极限词',
    pattern: /(最有效|最好|第一|唯一|顶级|极致|天花板|永久|根治|100%|百分百|绝对安全|零风险)/gu,
    replacement: '临床常用/口碑较佳/因人而异',
    reason: '违反《广告法》及《医疗广告管理办法》禁止使用绝对化用语与安全保证的规定',
  },
  {
    category: '医疗疗效与期限承诺',
    pattern: /(立竿见影|一次见效|当天年轻|逆龄十岁|包治|保证不反弹|绝不垮脸|永不衰老)/gu,
    replacement: '渐进改善（具体效果及维持周期因个体基础与代谢而异）',
    reason: '医疗美容不得对诊疗效果作出明示或暗示的保证性承诺',
  },
  {
    category: '违禁或未获批品俗称',
    pattern: /(粉毒|白毒|绿毒|蓝毒|溶脂针|生长因子注射|奥美定|微晶瓷|骨粉)/gu,
    replacement: '国家药监局正规获批合规产品',
    reason: '涉及国内未获批或明令禁止注射的违规品名，极易触发平台限流与监管处罚',
  },
  {
    category: '容貌焦虑极端表述',
    pattern: /(丑死|没救了|老太婆|惨不忍睹|再不做就晚了|男人都会嫌弃)/gu,
    replacement: '存在初老松弛或肤质改善需求',
    reason: '违背抖音医美内容规范，制造严重容貌焦虑易被判定低质限流',
  },
  {
    category: '硬广站外导流词',
    pattern: /(加我微信|加V|加微|私信发报价|左下角加群|VX[:：]?\s*[A-Za-z0-9_-]*)/giu,
    replacement: '评论区交流科普问题，线下请选择正规医疗机构面诊评估',
    reason: '短视频站外直接导流词易触发平台风控与账号限流',
  },
];

const PERSONAS = {
  doctor_ip: {
    id: 'doctor_ip',
    label: '执业医生专业科普 IP',
    tone: '严谨、共情、去焦虑、用解剖与医学机制降维解释',
    openingStyle: '面诊真实疑问切入 + 临床常见误区纠正',
  },
  consultant_ip: {
    id: 'consultant_ip',
    label: '医美美学顾问避坑 IP',
    tone: '犀利、实用、重流程核验与项目搭配对比',
    openingStyle: '价格/项目对比悬念 + 验真与避坑清单',
  },
  diary_ip: {
    id: 'diary_ip',
    label: '求美真实体验与科普日志 IP',
    tone: '亲切、客观记录恢复期真实体感与功课',
    openingStyle: '第一视角痛点共鸣 + 恢复周期关键提醒',
  },
};

const HOOK_PATTERNS = [
  {
    type: '反常识辟谣避坑型',
    regex: /(千万别|别再|避坑|智商税|毁脸|垮脸|后悔|骗局|真相|踩雷|其实不用)/u,
    psychology: '利用损失厌恶情绪阻止划走，适合切入高决策门槛医美项目',
  },
  {
    type: '效果周期与对比型',
    regex: /(前后|对比|天|周|个月|恢复期|消肿|变化|到底怎么样|值不值)/u,
    psychology: '给出明确时间锚点与前后变化预期，精准吸引正在做功课的人群',
  },
  {
    type: '痛点焦虑直击型',
    regex: /(法令纹|松弛|下垂|馒化|黑眼圈|毛孔|痘坑|色斑|双下巴|焦虑|显老)/u,
    psychology: '在前 2 秒直接命中具体面部痛点，实现人群精准筛选',
  },
  {
    type: '价格与方案拆解型',
    regex: /(多少钱|价格|几支|发数|预算|怎么选|区别|平替|性价比)/u,
    psychology: '回应高频价格与选型困惑，降低求美者决策信息差',
  },
  {
    type: '专业背书科普型',
    regex: /(医生|临床|原理|层次|筋膜|胶原|合规|验真|面诊)/u,
    psychology: '以专业身份或医学机制建立高信任感，适合中长视频留存转化',
  },
];

const COMMENT_PAIN_BUCKETS = [
  { label: '价格与预算透明度', regex: /(多少钱|价格|贵|预算|几千|几万|团购|活动|支|发)/u },
  { label: '痛感与麻药体感', regex: /(疼|痛|麻药|敷麻|受得了|酸胀)/u },
  { label: '恢复期与肿胀护理', regex: /(恢复|几天|肿|红|结痂|上班|化妆|反黑)/u },
  { label: '真伪验真与机构资质', regex: /(真假|验真|扫码|正规|医院|医生|资质|哪家|城市)/u },
  { label: '副作用与馒化担忧', regex: /(馒化|僵硬|垮|凹陷|结节|吸收|反弹|副作用|溶)/u },
];

const CLONE_BEATS = [
  { key: 'hook', label: '01 · Hook 抓停', startSec: 0, endSec: 3 },
  { key: 'problem', label: '02 · Problem 误区痛点', startSec: 3, endSec: 10 },
  { key: 'solution', label: '03 · Solution 方案清单', startSec: 10, endSec: 25 },
  { key: 'proof', label: '04 · Proof 客观边界', startSec: 25, endSec: 40 },
  { key: 'cta', label: '05 · CTA 合规互动', startSec: 40, endSec: 48 },
];

function ratio(numerator, denominator) {
  if (numerator == null || denominator == null || denominator <= 0) return null;
  return Number((numerator / denominator).toFixed(4));
}

function safeJson(text) {
  if (!text) return null;
  if (typeof text === 'object') return text;
  try { return JSON.parse(text); } catch { return null; }
}

function classifyHook(text) {
  const snippet = String(text || '').slice(0, 60);
  for (const pattern of HOOK_PATTERNS) {
    if (pattern.regex.test(snippet)) return pattern;
  }
  return {
    type: '场景叙事切入型',
    psychology: '以生活化面诊/护肤场景自然引入主题，可强化前 3 秒冲突感提升完播',
  };
}

function summarizeCommentPains(comments) {
  const counts = COMMENT_PAIN_BUCKETS.map(bucket => ({ label: bucket.label, count: 0, samples: [] }));
  for (const c of comments || []) {
    const content = String(c?.content || '').trim();
    if (!content) continue;
    COMMENT_PAIN_BUCKETS.forEach((bucket, index) => {
      if (bucket.regex.test(content)) {
        counts[index].count += 1;
        if (counts[index].samples.length < 3) counts[index].samples.push(content.slice(0, 80));
      }
    });
  }
  return counts.filter(c => c.count > 0).sort((a, b) => b.count - a.count);
}

export class MedAiStudio {
  constructor({ db, soyoungService, config } = {}) {
    this.config = config;
    this.db = db;
    this.soyoungService = soyoungService;
  }

  #latestCompletedBreakdown(workId) {
    if (!workId || !this.db?.db) return null;
    try {
      const row = this.db.db
        .prepare("SELECT id, title, report FROM video_breakdowns WHERE work_id=? AND status='completed' ORDER BY created_at DESC LIMIT 1")
        .get(String(workId));
      if (!row) return null;
      return { id: row.id, title: row.title, report: safeJson(row.report) };
    } catch {
      return null;
    }
  }

  #breakdownById(breakdownId) {
    if (!breakdownId || !this.db?.db) return null;
    try {
      const row = this.db.db
        .prepare("SELECT id, work_id, title, report FROM video_breakdowns WHERE id=? AND status='completed' LIMIT 1")
        .get(String(breakdownId));
      if (!row) return null;
      return { id: row.id, workId: row.work_id, title: row.title, report: safeJson(row.report) };
    } catch {
      return null;
    }
  }

  #saveBlueprint(blueprint, llmOverride = null) {
    const llm = llmOverride ?? this.config?.llm;
    if (!llm?.enabled) return this.db.insertBlueprint(blueprint);
    return this.#generateBlueprint(blueprint, { ...llm });
  }

  async #generateBlueprint(blueprint, llm) {
    const { kind, payload } = blueprint;
    let rows, context;
    if (kind === 'topic_radar') {
      rows = payload.topics.map(topic => topic.hook3s);
      context = payload.topics.map(({ title, audiencePain }) => ({ title, audiencePain }));
    } else if (kind === 'hook_lab') {
      rows = payload.rewriteHooks;
      context = { caption: payload.workSummary.caption.slice(0, 1500), project: payload.matchedSoyoung?.name };
    } else if (kind === 'benchmark_compare') {
      rows = payload.cloneDirections.map(dir => dir.openingHook);
      context = {
        recommendedWorkId: payload.recommendedWorkId,
        project: payload.targetProject?.name,
        directions: payload.cloneDirections.map(d => ({ title: d.title, persona: d.personaLabel, techniques: d.techniques })),
      };
    } else {
      rows = payload.shots.map(shot => shot.voiceover);
      context = { persona: payload.persona.label, project: payload.targetProject?.name, scenes: payload.shots.map(shot => shot.visual) };
    }
    if (!rows.length) return this.db.insertBlueprint(blueprint);
    const texts = await generateStudioCopy(llm, { kind, context, rows });
    let reviewedText;
    if (kind === 'topic_radar') {
      payload.topics.forEach((topic, i) => { topic.hook3s = this.checkCompliance(texts[i]).rewrittenText; });
      reviewedText = payload.topics.map(topic => topic.title + ' ' + topic.hook3s).join('\n');
    } else if (kind === 'hook_lab') {
      payload.rewriteHooks = texts.map(t => this.checkCompliance(t).rewrittenText);
      reviewedText = [payload.workSummary.caption, ...payload.rewriteHooks].join('\n');
    } else if (kind === 'benchmark_compare') {
      payload.cloneDirections.forEach((dir, i) => {
        dir.openingHook = this.checkCompliance(texts[i]).rewrittenText;
      });
      reviewedText = payload.cloneDirections.map(d => `${d.title} ${d.openingHook} ${d.angle}`).join('\n');
    } else {
      payload.shots.forEach((shot, i) => { shot.voiceover = this.checkCompliance(texts[i]).rewrittenText; });
      reviewedText = payload.shots.map(s => s.voiceover).join('\n');
    }
    payload.compliance = this.checkCompliance(reviewedText);
    blueprint.compliance_status = payload.compliance.status;
    payload.generation = { model: llm.model };
    return this.db.insertBlueprint(blueprint);
  }

  checkCompliance(rawText) {
    const text = String(rawText || '');
    const hits = [];
    let rewritten = text;
    for (const rule of COMPLIANCE_RULES) {
      const matches = text.match(rule.pattern);
      if (matches?.length) {
        const unique = [...new Set(matches)];
        for (const term of unique) {
          hits.push({
            term,
            category: rule.category,
            replacement: rule.replacement,
            reason: rule.reason,
          });
        }
        rewritten = rewritten.replace(rule.pattern, rule.replacement);
      }
    }
    return {
      status: hits.length ? 'warning' : 'clean',
      riskScore: Math.min(100, hits.length * 22),
      hits,
      originalText: text,
      rewrittenText: rewritten,
      disclaimer: '以上为基于《医疗广告管理办法》与常见短视频平台规范的本地辅助自检，发布前仍须结合机构合规审核。',
    };
  }

  createHookLab({ workId = null, customCaption = '', soyoungSlug = null } = {}, { llm = null } = {}) {
    const work = workId ? this.db.getWork(workId) : null;
    if (workId && !work) {
      throw Object.assign(new Error('作品不存在，无法拆解'), { status: 404, code: 'work_not_found' });
    }
    const caption = String(customCaption || work?.caption || '').trim();
    if (!caption) {
      throw Object.assign(new Error('请先选择作品或输入视频文案/口播文本'), { status: 400, code: 'missing_caption' });
    }
    const comments = work ? this.db.listComments(work.aweme_id) : [];
    const matchedItem = this.soyoungService.matchWork({ caption, keywords: work?.keywords, keyword: work?.keyword }, soyoungSlug);
    const projectName = matchedItem?.name || '医美抗衰项目';
    const pains = matchedItem?.pain_points || ['痛感', '恢复期', '避坑'];
    const hookPattern = classifyHook(caption);
    const commentPains = summarizeCommentPains(comments);

    const likes = work?.digg_count ?? null;
    const collectRatio = ratio(work?.collect_count, likes);
    const commentRatio = ratio(work?.comment_count, likes);
    const shareRatio = ratio(work?.share_count, likes);

    const viralSignals = [];
    if (likes != null && likes >= 500) viralSignals.push(`点赞达到 ${likes}，具备较强公域流量验证`);
    if (collectRatio != null && collectRatio >= 0.25) viralSignals.push(`藏赞比 ${(collectRatio * 100).toFixed(1)}%，说明干货/避坑收藏价值突出`);
    if (commentRatio != null && commentRatio >= 0.08) viralSignals.push(`评赞比 ${(commentRatio * 100).toFixed(1)}%，评论区有明确求美决策讨论`);
    if (!viralSignals.length) viralSignals.push('暂无足够高互动信号或部分指标未获取，建议结合画面节奏与评论区痛点综合评估');

    const hookVariants = [
      `做了 10 年医美面诊才敢说：做「${projectName}」前，这 3 件事不核对真的容易踩坑`,
      `为什么同样做「${projectName}」，有人自然紧致有人却白花冤枉钱？核心差距在这 1 层`,
      `别一上来就问「${projectName}」多少钱，先看你是不是属于这 2 种不适合做的人`,
      `${projectName}真实恢复期长什么样？把面诊前没人主动告诉你的体感一次讲透`,
      `预算有限怎么选「${projectName}」？医生帮你按肤质与松弛程度拆清方案优先级`,
    ];

    const compliance = this.checkCompliance(caption);

    const payload = {
      workSummary: work ? {
        aweme_id: work.aweme_id,
        url: work.url,
        author: work.author_nickname || work.douyin_id || '未知作者',
        caption,
        stats: {
          digg_count: work.digg_count,
          comment_count: work.comment_count,
          collect_count: work.collect_count,
          share_count: work.share_count,
          play_count: work.play_count,
        },
        ratios: { collectRatio, commentRatio, shareRatio },
      } : { caption },
      matchedSoyoung: matchedItem ? { slug: matchedItem.slug, name: matchedItem.name, category: matchedItem.category, pain_points: pains } : null,
      hookBreakdown: {
        openingText: caption.slice(0, 55),
        hookType: hookPattern.type,
        psychology: hookPattern.psychology,
        viralSignals,
      },
      scriptStructure: [
        { phase: '0-3s 黄金抓停 Hook', goal: '打断划走，建立反常识或痛点锚点', detail: `原片以「${hookPattern.type}」切入，核心指向 ${pains[0] || '求美决策顾虑'}` },
        { phase: '3-15s 痛点共鸣与误区纠偏', goal: '放大求美者信息差，筛出精准意向人群', detail: `围绕「${pains.slice(0, 2).join(' / ')}」说明常见踩雷原因` },
        { phase: '15-40s 专业原理降维交付', goal: '用大白话讲清作用层次、适配人群与验真方法', detail: `结合「${projectName}」的作用机制与合规核验动作建立信任` },
        { phase: '40s+ 信任锚点与合规 CTA', goal: '引导评论互动与客观面诊预期', detail: '用“评论区留下你的肤质/困扰，帮你判断适不适合”替代硬广导流' },
      ],
      audienceInsights: {
        analyzedComments: comments.length,
        topPainBuckets: commentPains,
      },
      rewriteHooks: hookVariants,
      compliance,
      publishGate: draftPublishGate(),
    };

    return this.#saveBlueprint({
      kind: 'hook_lab',
      work_id: work?.aweme_id ?? null,
      soyoung_slug: matchedItem?.slug ?? null,
      title: `Hook-Lab 拆解 · ${projectName}${work ? ` (#${work.aweme_id})` : ''}`,
      payload,
      compliance_status: compliance.status,
    }, llm);
  }

  createTopicRadar({ category = 'all', soyoungSlugs = [], keyword = '', limit = 8 } = {}, { llm = null } = {}) {
    const safeLimit = Math.max(3, Math.min(20, Number(limit) || 8));
    const items = soyoungSlugs?.length
      ? soyoungSlugs.map(slug => this.db.getSoyoungItem(slug)).filter(Boolean)
      : this.db.listSoyoungItems({ category, limit: 30 });
    const hotWorks = this.db.listWorks({
      ...(keyword ? { keyword } : {}),
      sort: 'engagement_desc',
      limit: 30,
    });

    const topics = [];
    for (let i = 0; i < safeLimit; i += 1) {
      const item = items[i % Math.max(1, items.length)];
      if (!item) break;
      const pain = item.pain_points[i % Math.max(1, item.pain_points.length)] || '恢复期与避坑';
      const benchmarkWork = hotWorks.find(w =>
        String(w.caption || '').includes(item.name) || (w.keywords || []).some(k => k.includes(item.name))
      ) || hotWorks[i % Math.max(1, hotWorks.length)] || null;
      const hookStyles = [
        `做「${item.name}」前先别急着交钱！这 3 类人做了大概率觉得不值`,
        `实话实说：「${item.name}」的${pain}到底有多明显？一分钟讲清真实预期`,
        `同样预算做「${item.category}」，${item.name}和同类项目到底怎么选才不踩雷？`,
      ];
      const title = `${item.name}｜${pain}深度避坑与适配人群指南`;
      const hook3s = hookStyles[i % hookStyles.length];
      const baseScore = benchmarkWork?.digg_count ? Math.min(98, 76 + Math.round(Math.log10(benchmarkWork.digg_count + 10) * 5)) : 82 - (i % 5);
      topics.push({
        rank: i + 1,
        title,
        category: item.category,
        targetProject: item.name,
        soyoungSlug: item.slug,
        audiencePain: pain,
        hook3s,
        contentAngle: i % 2 === 0 ? '反常识避坑 + 正品/资质验真教学' : '真实恢复期时间线 + 面诊决策对照表',
        potentialScore: baseScore,
        benchmarkWorkId: benchmarkWork?.aweme_id ?? null,
        benchmarkDigg: benchmarkWork?.digg_count ?? null,
        ctaDesign: '引导评论区留言自身肤质/部位特征，做客观适配度科普回复（不承诺疗效）',
      });
    }

    const complianceText = topics.map(t => `${t.title} ${t.hook3s}`).join('\n');
    const compliance = this.checkCompliance(complianceText);
    const payload = {
      filters: { category, keyword: keyword || null, generatedCount: topics.length },
      referencedHotWorks: hotWorks.length,
      topics,
      compliance,
      publishGate: draftPublishGate(),
    };

    return this.#saveBlueprint({
      kind: 'topic_radar',
      soyoung_slug: items[0]?.slug ?? null,
      title: `医美热点选题雷达 · ${category === 'all' ? '全类目' : category} (${topics.length}条)`,
      payload,
      compliance_status: compliance.status,
    }, llm);
  }

  async createBenchmarkCompare({ workIds = [], soyoungSlug = null, persona = 'doctor_ip' } = {}, { llm = null } = {}) {
    const cleanIds = [];
    const seen = new Set();
    for (const raw of Array.isArray(workIds) ? workIds : []) {
      const id = String(raw || '').trim();
      if (!id) continue;
      if (!/^\d{5,30}$/.test(id)) {
        throw Object.assign(new Error(`作品 ID 格式无效：${id}`), { status: 400, code: 'invalid_work_id' });
      }
      if (!seen.has(id)) {
        seen.add(id);
        cleanIds.push(id);
      }
    }
    if (cleanIds.length < 2) {
      throw Object.assign(new Error('请至少选择 2 条作品进行多标杆对照'), { status: 400, code: 'benchmark_min_two_works' });
    }
    if (cleanIds.length > 5) {
      throw Object.assign(new Error('单次多标杆对照最多支持 5 条作品'), { status: 400, code: 'benchmark_max_five_works' });
    }

    const items = [];
    const allPains = new Map();

    for (const workId of cleanIds) {
      const work = this.db.getWork(workId);
      if (!work) {
        throw Object.assign(new Error(`作品不存在，无法对照：${workId}`), { status: 404, code: 'work_not_found' });
      }
      const comments = this.db.listComments(workId);
      const latestBreakdown = this.#latestCompletedBreakdown(workId);
      const report = latestBreakdown?.report || null;

      let analysis = null;
      if (this.db?.db) {
        try {
          analysis = await buildAnalysis(this.db.db, {
            workId,
            breakdownId: latestBreakdown?.id || '',
            dataDir: this.config?.dataDir || '',
            deep: false,
          });
        } catch {
          analysis = null;
        }
      }

      const likes = work.digg_count ?? null;
      const collectRatio = ratio(work.collect_count, likes);
      const commentRatio = ratio(work.comment_count, likes);
      const shareRatio = ratio(work.share_count, likes);
      const hook = classifyHook(work.caption);
      const commentPains = summarizeCommentPains(comments);
      for (const bucket of commentPains) {
        allPains.set(bucket.label, (allPains.get(bucket.label) || 0) + bucket.count);
      }

      const matchedSoyoung = this.soyoungService.matchWork(work, soyoungSlug);
      const captionCompliance = this.checkCompliance(work.caption || '');

      let rhythm;
      if (report?.shots?.length) {
        const stats = computeCutRhythm(report.shots, report.duration);
        rhythm = {
          breakdownId: latestBreakdown.id,
          engine: report.engine || 'watch-lite',
          duration: report.duration ?? null,
          shotCount: report.shots.length,
          avgShotSeconds: stats.avgShotSeconds,
          cutsPerMinute: stats.cutsPerMinute,
          golden3sCuts: stats.golden3sCuts,
          coverFrame: report.shots[0]?.frame || null,
          hasVideoBreakdown: true,
        };
      } else {
        rhythm = {
          breakdownId: null,
          engine: null,
          duration: work.duration_seconds ?? null,
          shotCount: null,
          avgShotSeconds: null,
          cutsPerMinute: null,
          golden3sCuts: null,
          coverFrame: null,
          hasVideoBreakdown: false,
        };
      }

      const viralScore = analysis?.viralRate?.score ?? null;
      const diggScore = likes != null ? Math.min(28, Math.round(Math.log10(Math.max(1, likes) + 10) * 7)) : 10;
      const collectBoost = collectRatio != null ? Math.min(24, Math.round(collectRatio * 60)) : 8;
      const commentBoost = commentRatio != null ? Math.min(18, Math.round(commentRatio * 90)) : 6;
      const viralPart = viralScore != null ? Math.round(viralScore * 0.25) : 14;
      const painPart = Math.min(10, commentPains.length * 3);
      const rhythmPart = rhythm.hasVideoBreakdown ? (rhythm.golden3sCuts >= 1 ? 8 : 5) : 2;
      const benchmarkScore = Math.max(
        12,
        Math.min(98, diggScore + collectBoost + commentBoost + viralPart + painPart + rhythmPart - Math.round(captionCompliance.riskScore * 0.65)),
      );

      let verdictCode;
      let verdict;
      let swapReason;
      if (captionCompliance.riskScore >= 44) {
        verdictCode = 'avoid';
        verdict = '不建议';
        swapReason = `原片命中 ${captionCompliance.hits.length} 类医疗极限/疗效或导流风险词，直接沿用原结构易触发平台限流与合规风险。`;
      } else if (benchmarkScore >= 68) {
        verdictCode = 'worth';
        verdict = '值得对标';
        swapReason = '流量主要来自痛点前置钩子与清晰干货结构，套上本机构执业医生或顾问人设后仍能自然成立。';
      } else {
        verdictCode = 'reference';
        verdict = '可以参考';
        swapReason = '具备一定开场或切入点参考意义，但干货收藏或互动追问密度有限，建议与头部标杆混搭结构。';
      }

      const projectLabel = matchedSoyoung?.name || '医美抗衰/肤质项目';
      const borrowStructure = [
        `前 3 秒「${hook.type}」开场句式，直指求美顾虑`,
        rhythm.avgShotSeconds ? `平均 ${rhythm.avgShotSeconds}s/镜切换节奏（前 3 秒 ${rhythm.golden3sCuts ?? 0} 次换镜）` : '「钩子 -> 误区 -> 清单 -> 互动CTA」四段口播推进',
        commentPains[0] ? `顺接评论高频关心点「${commentPains[0].label}」做中段拆解` : '结尾采用问题征集型评论区 CTA',
      ];
      const replaceContent = [
        `100% 替换为本账号实拍画面与「${projectLabel}」合规医学原理`,
        '严禁搬运原片文案、数字案例对比图或第三方背书素材',
        captionCompliance.hits.length ? `替换原片 ${captionCompliance.hits.length} 处高风险措辞，加入个体差异与合规验真说明` : '补充面诊适应症边界与恢复期客观提醒',
      ];
      const nonTransferable = [
        work.author_nickname ? `原博主「${work.author_nickname}」既有主页信任背书` : '原账号既有粉丝基础与历史流量权重',
        '原片特定素人案例条件、未经授权的人物肖像与环境物料',
      ];

      items.push({
        aweme_id: work.aweme_id,
        url: work.url,
        caption: work.caption || '无文案',
        author: work.author_nickname || work.douyin_id || '未知作者',
        published_at: work.published_at || null,
        stats: {
          digg_count: work.digg_count ?? null,
          comment_count: work.comment_count ?? null,
          collect_count: work.collect_count ?? null,
          share_count: work.share_count ?? null,
          play_count: work.play_count ?? null,
        },
        ratios: { collectRatio, commentRatio, shareRatio },
        viralRate: { score: viralScore, grade: analysis?.viralRate?.grade || '待评估' },
        benchmarkScore,
        verdict,
        verdictCode,
        protagonistSwap: { passed: verdictCode !== 'avoid', reason: swapReason },
        hookType: hook.type,
        openingText: String(work.caption || '').slice(0, 55),
        rhythm,
        analyzedComments: comments.length,
        topPainBuckets: commentPains,
        matchedSoyoung: matchedSoyoung ? { slug: matchedSoyoung.slug, name: matchedSoyoung.name, category: matchedSoyoung.category } : null,
        complianceStatus: captionCompliance.status,
        complianceHits: captionCompliance.hits.length,
        borrowStructure,
        replaceContent,
        nonTransferable,
      });
    }

    const tierWeight = code => (code === 'worth' ? 2 : code === 'reference' ? 1 : 0);
    const ranked = [...items].sort((a, b) =>
      (tierWeight(b.verdictCode) - tierWeight(a.verdictCode)) || (b.benchmarkScore - a.benchmarkScore),
    );
    const recommended = ranked[0];
    recommended.isRecommended = true;

    const targetSoyoung = recommended.matchedSoyoung
      || items.find(i => i.matchedSoyoung)?.matchedSoyoung
      || (() => {
        const fallback = this.soyoungService.matchWork({}, soyoungSlug);
        return fallback ? { slug: fallback.slug, name: fallback.name, category: fallback.category } : null;
      })();
    const projectName = targetSoyoung?.name || '医美抗衰项目';

    const mergedPains = [...allPains.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([label, count]) => ({ label, count }));
    const topPain = mergedPains[0]?.label || '适应症与真伪验真';
    const secondPain = mergedPains[1]?.label || '恢复期与痛感预期';

    const bestCollect = [...items].sort((a, b) => (b.ratios.collectRatio ?? -1) - (a.ratios.collectRatio ?? -1))[0];
    const bestCut = items.filter(i => i.rhythm.avgShotSeconds != null)
      .sort((a, b) => a.rhythm.avgShotSeconds - b.rhythm.avgShotSeconds)[0] || null;

    const comparisonSummary = [
      `共对照 ${items.length} 条样本，综合推荐将 #${recommended.aweme_id}（${recommended.author}，对标分 ${recommended.benchmarkScore}，判定「${recommended.verdict}」）作为首选克隆母版。`,
      bestCollect?.ratios.collectRatio != null
        ? `干货收藏效率最高为 #${bestCollect.aweme_id}（藏赞比 ${(bestCollect.ratios.collectRatio * 100).toFixed(1)}%），说明避坑与核验清单最能撬动二次保存。`
        : '部分样本暂缺完整收藏数据，建议优先保留清单式干货段落提高完播与保存率。',
      bestCut
        ? `已抽帧样本中最紧凑节奏为 #${bestCut.aweme_id}（${bestCut.rhythm.shotCount} 镜 · 平均 ${bestCut.rhythm.avgShotSeconds}s/镜 · 前 3 秒 ${bestCut.rhythm.golden3sCuts} 次换镜）。`
        : '当前样本尚未全部完成本地视听抽帧，可在「爆款拆解」页对首选标杆抽帧以获取逐镜切点参考。',
    ].join(' ');

    const rawDirections = [
      {
        index: 0,
        directionId: 'doctor_authority',
        title: `方向一：执业医生降维拆解向（借 #${recommended.aweme_id} 抓停骨架）`,
        persona: 'doctor_ip',
        personaLabel: PERSONAS.doctor_ip.label,
        techniques: ['换钩子', '加专业医学观点', '换呈现形式'],
        targetPacing: bestCut ? `5 镜 · 45s · 约 ${(bestCut.rhythm.avgShotSeconds || 6).toFixed(1)}s/镜节奏切换` : '5 镜 · 48s · 前 3 秒强抓停节奏',
        openingHook: this.checkCompliance(`做了多年皮肤面诊，实话讲清楚：做「${projectName}」前如果不搞懂「${topPain}」，很容易踩坑`).rewrittenText,
        angle: this.checkCompliance(`沿用「${recommended.hookType}」开场张力，将中段升级为皮肤解剖层次讲解与适应症筛选，严守客观边界。`).rewrittenText,
        complianceNote: '用解剖与适应症替代疗效保证；不出现绝对化排名词。',
      },
      {
        index: 1,
        directionId: 'consultant_pitfall',
        title: `方向二：美学顾问验真避坑向（跨标杆痛点合体）`,
        persona: 'consultant_ip',
        personaLabel: PERSONAS.consultant_ip.label,
        techniques: ['换结构顺序', '融合跨标杆痛点', '换细分人群场景'],
        targetPacing: '5 镜 · 45s · 1-2-3 核验清单节奏',
        openingHook: this.checkCompliance(`别一进门就只问「${projectName}」多少钱！先看懂这 3 步验真与「${topPain}」对照表`).rewrittenText,
        angle: this.checkCompliance(`融合 ${items.length} 条标杆评论区高频追问（${topPain} / ${secondPain}），用同框实物扫码演示取代空洞口播。`).rewrittenText,
        complianceNote: '重点呈现设备/耗材溯源码与机构执业资质核对，严禁私信导流词汇。',
      },
      {
        index: 2,
        directionId: 'diary_recovery',
        title: `方向三：求美恢复期纪实科普向（去焦虑场景重塑）`,
        persona: 'diary_ip',
        personaLabel: PERSONAS.diary_ip.label,
        techniques: ['换真实体感场景', '换视角', '加个体差异客观观点'],
        targetPacing: '5 镜 · 48s · 日期时间锚点递进',
        openingHook: this.checkCompliance(`做完「${projectName}」第 1 到第 7 天真实体感什么样？把关于「${secondPain}」的大实话一次性摊开说`).rewrittenText,
        angle: this.checkCompliance('改用求美体验日志第一视角切入面诊到术后护理全流程，强调个体代谢与护理配合差异，避免制造容貌焦虑。').rewrittenText,
        complianceNote: '客观说明具体维持周期与消肿过程因人而异，禁用个人对比效果承诺。',
      },
    ];

    const reviewText = rawDirections.map(d => `${d.title} ${d.openingHook} ${d.angle}`).join('\n');
    const compliance = this.checkCompliance(reviewText);

    const payload = {
      defaultPersona: (PERSONAS[persona] || PERSONAS.doctor_ip).id,
      recommendedWorkId: recommended.aweme_id,
      targetProject: targetSoyoung,
      comparisonSummary,
      topPainBuckets: mergedPains,
      items,
      cloneDirections: rawDirections,
      compliance,
    };

    return this.#saveBlueprint({
      kind: 'benchmark_compare',
      work_id: recommended.aweme_id,
      soyoung_slug: targetSoyoung?.slug ?? null,
      title: `多标杆对照与克隆方向 · ${projectName} (${items.length}条)`,
      payload,
      compliance_status: compliance.status,
    }, llm);
  }

  createClonePlan({
    workId = null,
    soyoungSlug = null,
    persona = 'doctor_ip',
    assetIds = [],
    sourceHookId,
    openingText,
    sourceBenchmarkId,
    directionIndex = 0,
    breakdownId = null,
  } = {}, { llm = null } = {}) {
    const sourceHook = sourceHookId ? this.db.getBlueprint(sourceHookId) : null;
    if (sourceHookId && sourceHook?.kind !== 'hook_lab') {
      throw Object.assign(new Error('来源拆解已删除或类型不符，请重新选择开场拆解。'), { status: 404, code: 'source_hook_not_found' });
    }
    const sourceBenchmark = sourceBenchmarkId ? this.db.getBlueprint(sourceBenchmarkId) : null;
    if (sourceBenchmarkId && sourceBenchmark?.kind !== 'benchmark_compare') {
      throw Object.assign(new Error('来源多标杆对照已删除或类型不符，请重新选择对照报告。'), { status: 404, code: 'source_benchmark_not_found' });
    }

    let chosenDirection = null;
    if (sourceBenchmark) {
      const dirs = sourceBenchmark.payload?.cloneDirections || [];
      const idx = Math.max(0, Math.min(Math.max(0, dirs.length - 1), Number(directionIndex) || 0));
      chosenDirection = dirs[idx] || null;
      workId = workId || sourceBenchmark.work_id;
      soyoungSlug = soyoungSlug || sourceBenchmark.soyoung_slug;
      if (chosenDirection?.persona) persona = chosenDirection.persona;
    }

    if (sourceHook) {
      workId = sourceHook.work_id;
      soyoungSlug = sourceHook.soyoung_slug;
    }
    const work = workId ? this.db.getWork(workId) : null;
    if (workId && !work && !sourceHook && !sourceBenchmark) {
      throw Object.assign(new Error('作品不存在，无法生成克隆建议'), { status: 404, code: 'work_not_found' });
    }
    const chosenPersona = PERSONAS[persona] || PERSONAS.doctor_ip;
    const item = this.soyoungService.matchWork(work || sourceHook?.payload.workSummary || {}, soyoungSlug);
    const projectName = item?.name || '光电抗衰联合方案';
    const pains = item?.pain_points || ['痛感控制', '真伪核验', '预期管理'];
    const comments = work ? this.db.listComments(work.aweme_id) : [];
    const commentPains = summarizeCommentPains(comments);
    const topPain = commentPains[0]?.label || pains[0] || '适应症筛选';

    const refBreakdown = (breakdownId ? this.#breakdownById(breakdownId) : null) || this.#latestCompletedBreakdown(work?.aweme_id);
    const refShots = Array.isArray(refBreakdown?.report?.shots) ? refBreakdown.report.shots : [];
    const remixTechniques = chosenDirection?.techniques || ['换钩子', '加专业医学观点', '换呈现形式'];

    const baseShots = [
      {
        timeRange: '0-3s',
        visual: `${chosenPersona.label}近景直视镜头，手持正规机构/仪器示意图或面诊记录本，大字花字打在屏幕中上方`,
        voiceover: `刷到很多姐妹做完「${projectName}」觉得不如预期，其实八成问题出在面诊前没看清「${topPain}」这一步。`,
        overlayText: `做${projectName}前必看：避开${topPain}误区`,
      },
      {
        timeRange: '3-10s',
        visual: '切入面部解剖分层手绘贴片 / 真实操作室合规环境空镜（无血腥画面）',
        voiceover: `很多人以为只要选最贵的参数或单次做完就能一劳永逸，但每个人皮肤厚度、脂肪垫分布和胶原流失程度完全不同。`,
        overlayText: '核心不是贵，而是层次与适应症匹配',
      },
      {
        timeRange: '10-25s',
        visual: '三分屏对比图：适用人群特征 vs 暂缓人群特征 + 验真扫码演示',
        voiceover: `给大家三条可落地的面诊核对清单：第一看机构与医生执业资质，第二现场核验设备/产品正规溯源码，第三结合自身${pains[1] || '恢复期'}安排时间。`,
        overlayText: '1查资质 · 2扫码验真 · 3留足恢复期',
      },
      {
        timeRange: '25-40s',
        visual: '回到主讲人近景，配合轻快提示音与要点条逐步弹出',
        voiceover: `具体维持周期和改善幅度因人而异，切忌盲目跟风叠加项目；如果面部已经偏瘦，还要提前和医生沟通保护浅层容积。`,
        overlayText: '客观预期，拒绝过度叠加',
      },
      {
        timeRange: '40-48s',
        visual: '主讲人微笑收尾，屏幕底部提示合规互动引导语',
        voiceover: `你目前最担心「${projectName}」的哪个问题？把你的肤质或困扰留在评论区，下期按大家问得最多的做专题科普。`,
        overlayText: '评论区留下你的疑问，下期接着拆',
      },
    ];

    const opening = openingText || sourceHook?.payload.hookBreakdown?.openingText || chosenDirection?.openingHook;
    if (opening) baseShots[0].voiceover = opening;

    const shots = baseShots.map((s, index) => {
      const beat = CLONE_BEATS[index] || CLONE_BEATS[0];
      const refShot = refShots.length
        ? refShots[Math.min(refShots.length - 1, Math.floor((index * refShots.length) / baseShots.length))]
        : null;
      return {
        ...s,
        beatKey: beat.key,
        beatLabel: beat.label,
        startSec: beat.startSec,
        endSec: beat.endSec,
        durationSec: beat.endSec - beat.startSec,
        remixTechniques: index === 0 ? remixTechniques.slice(0, 2) : [remixTechniques[index % remixTechniques.length]],
        originalRef: refShot ? {
          breakdownId: refBreakdown.id,
          shotId: refShot.id,
          timeRange: `${Number(refShot.start).toFixed(1)}-${Number(refShot.end).toFixed(1)}s`,
          editingNote: refShot.editing || '参考原片切换节拍',
          visualSummary: refShot.visual || '原片对应镜头结构',
          frame: refShot.frame || null,
          guardrail: '仅借用节奏与切换节拍，严禁搬运原片画面与台词',
        } : {
          breakdownId: null,
          shotId: null,
          timeRange: s.timeRange,
          editingNote: '按黄金口播节拍参考（可在爆款拆解页抽取原片帧对比）',
          visualSummary: work ? `参考对标作品 #${work.aweme_id} 的结构位（${beat.label}）` : `标准医美${beat.label}结构位`,
          frame: null,
          guardrail: '仅借用节奏框架，全部素材需本账号原创实拍',
        },
      };
    });

    const fullVoiceover = shots.map(s => `${s.voiceover}\n${s.overlayText}`).join('\n');
    const compliance = this.checkCompliance(fullVoiceover);
    if (compliance.status === 'warning') {
      shots.forEach(shot => {
        shot.voiceover = this.checkCompliance(shot.voiceover).rewrittenText;
        shot.overlayText = this.checkCompliance(shot.overlayText).rewrittenText;
      });
    }

    // 镜号只挂素材库里已授权的自有/获授权素材。不读取 media_downloads。
    const referenced = resolveCloneAssets(this.db, assetIds, { explicitProjectSlug: soyoungSlug || null });
    shots.forEach((shot, index) => {
      shot.shotNo = index + 1;
      shot.assetId = referenced[index]?.asset_id ?? null;
    });

    const totalDurationSec = shots.at(-1)?.endSec ?? 48;
    const payload = {
      persona: chosenPersona,
      ...(sourceHook ? { sourceHookId: sourceHook.blueprint_id } : {}),
      ...(sourceBenchmark ? { sourceBenchmarkId: sourceBenchmark.blueprint_id, selectedDirection: chosenDirection } : {}),
      targetProject: item ? { slug: item.slug, name: item.name, category: item.category } : null,
      benchmarkWork: work ? { aweme_id: work.aweme_id, url: work.url, digg_count: work.digg_count, caption: work.caption } : null,
      referencedAssets: referenced.map(asset => ({
        asset_id: asset.asset_id,
        title: asset.title,
        source: asset.source,
        authorization_status: asset.authorization_status,
        soyoung_slug: asset.soyoung_slug,
        file_name: asset.file_name,
        file_path: asset.file_path,
      })),
      assetPolicy: '分镜只引用本账号成片或已授权素材。他人作品下载不会进入素材库，也不能作为克隆复用画面。',
      sopMeta: {
        stage: 6,
        totalDurationSec,
        avgShotSec: Number((totalDurationSec / shots.length).toFixed(1)),
        remixTechniques,
        hasVideoFrameRef: Boolean(refShots.length),
        refBreakdownId: refBreakdown?.id || null,
      },
      worthBenchmarking: {
        verdict: work && (work.digg_count ?? 0) >= 50 ? '值得结构复刻（保留节奏，重做医美专业内容）' : '可作结构参考',
        borrowStructure: [
          '前 3 秒「结论前置 + 避坑悬念」抓停节奏',
          '中段用「1-2-3 核验清单」提高收藏率与完播率',
          '结尾不发硬广，改用「问题征集型评论 CTA」撬动自然流量',
        ],
        replaceContent: [
          '严禁搬运原片画面、字幕或具体患者对比照',
          `全部替换为本机构/本账号实拍场景与「${projectName}」客观医学机制`,
          '把原片可能存在的绝对化承诺替换为“个体差异说明 + 合规验真提醒”',
        ],
      },
      shots,
      followUpTopics: [
        `${projectName}术后 1-7 天正确修护顺序，哪些护肤成分先停用？`,
        `预算 5 千到 1 万做${item?.category || '面部抗衰'}，单项目和联合方案怎么排先后？`,
        `如何三步看懂正规医美产品防伪溯源码？手把手自查教程`,
      ],
      compliance,
      publishGate: draftPublishGate(),
      agentDeepPrompt: `请结合我选择的「${chosenPersona.label}」人设和医美项目「${projectName}」，以及二创手法（${remixTechniques.join(' + ')}），对以上 5 镜双栏克隆分镜脚本做更贴近口语习惯的润色，并检查是否完全符合《医疗广告管理办法》。`,
    };

    return this.#saveBlueprint({
      kind: 'clone_plan',
      work_id: work?.aweme_id ?? null,
      soyoung_slug: item?.slug ?? null,
      title: `合规克隆方案 · ${projectName} (${chosenPersona.label})`,
      payload,
      compliance_status: compliance.status,
    }, llm);
  }

  credentialGate(profile = this.db.getMedCredentials()) {
    const fields = CREDENTIAL_FIELDS.map(field => ({
      key: field.key,
      label: field.label,
      filled: Boolean(String(profile?.[field.key] || '').trim()),
    }));
    const missing = fields.filter(field => !field.filled).map(field => field.label);
    const attested = Boolean(profile?.attestedAt);
    // 仅“填了编号”不算通过：必须由运营人员显式确认真实有效并留下确认时间。
    const ready = missing.length === 0 && attested;
    return {
      ready,
      missing,
      fields,
      attested,
      attestedAt: profile?.attestedAt ?? null,
      source: 'operator_attested',
      message: ready
        ? '机构许可、医师资格和医疗广告审查证明均已填写，且已由运营人员确认信息真实有效，可以导出可发布文案。编号由运营人员自行填报，系统不核验真伪。'
        : missing.length > 0
          ? `发布前合规清单未完成：尚未填写${missing.map(label => `「${label}」`).join('、')}。未齐备时只能保存草稿，不能导出或标记为可发布文案。请填写机构许可、医师资格和医疗广告审查证明。系统不对接政府部门核验接口，也不自动判断证件真伪。`
          : '证照信息已填写，但尚未确认信息真实有效。请勾选「我确认以上证照信息真实有效」后保存，才能导出可发布文案。系统不对接政府部门核验接口，也不自动判断证件真伪。',
    };
  }

  getCredentialProfile() {
    const stored = this.db.getMedCredentials();
    return {
      institutionLicense: stored.institutionLicense,
      physicianQualification: stored.physicianQualification,
      adReviewCertificate: stored.adReviewCertificate,
      attestedAt: stored.attestedAt,
      updatedAt: stored.updatedAt,
      gate: this.credentialGate(stored),
    };
  }

  saveCredentialProfile(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw Object.assign(new Error('证照信息需要 JSON 对象'), { status: 400, code: 'invalid_request' });
    }
    const current = this.db.getMedCredentials();
    const next = {
      institutionLicense: current.institutionLicense,
      physicianQualification: current.physicianQualification,
      adReviewCertificate: current.adReviewCertificate,
    };
    let changed = false;
    for (const field of CREDENTIAL_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(input, field.key)) {
        next[field.key] = normalizeCredential(input[field.key], field.label);
        if (next[field.key] !== (current[field.key] ?? '')) changed = true;
      }
    }
    const complete = CREDENTIAL_FIELDS.every(field => String(next[field.key] || '').trim());
    const attested = input.attested === true;
    // 三项齐全时必须显式确认；只保存部分字段或清空字段时不需要确认（门禁本来也不会通过）。
    if (complete && !attested) {
      throw Object.assign(new Error('三项证照信息齐全时，必须勾选「我确认以上证照信息真实有效」后再保存。'), { status: 400, code: 'attestation_required' });
    }
    // 内容有改动就使旧确认失效；本次确认则记录新的确认时间。
    const attestedAt = attested ? new Date().toISOString() : changed ? null : (current.attestedAt ?? null);
    this.db.saveMedCredentials({ ...next, attestedAt });
    const profile = this.getCredentialProfile();
    if (!profile.gate.ready) this.db.demotePublishReadyBlueprints();
    return profile;
  }

  // 可发布副本只拼出口播、花字和拍摄说明，不带入对标作品链接或证照编号。
  buildPublishCopy(bp) {
    const payload = bp.payload || {};
    const lines = [bp.title, OWN_ASSET_POLICY];
    if (bp.kind === 'clone_plan') {
      if (payload.persona?.label) lines.push(`人设：${payload.persona.label}`);
      for (const shot of payload.shots || []) {
        lines.push(`${shot.timeRange}｜画面：${shot.visual}`);
        lines.push(`口播：${shot.voiceover}`);
        lines.push(`花字：${shot.overlayText}`);
      }
      for (const topic of payload.followUpTopics || []) lines.push(`续集选题：${topic}`);
    } else if (bp.kind === 'hook_lab') {
      for (const step of payload.scriptStructure || []) lines.push(`${step.phase}｜${step.goal}｜${step.detail}`);
      for (const hook of payload.rewriteHooks || []) lines.push(`钩子：${hook}`);
    } else if (bp.kind === 'topic_radar') {
      for (const topic of payload.topics || []) {
        lines.push(`${topic.rank}. ${topic.title}`);
        lines.push(`开头：${topic.hook3s}`);
        lines.push(`CTA：${topic.ctaDesign}`);
      }
    } else {
      throw Object.assign(new Error('该蓝图类型不能导出可发布文案'), { status: 400, code: 'invalid_request' });
    }
    return {
      blueprintId: bp.blueprint_id,
      kind: bp.kind,
      format: 'storyboard_text',
      publicationStatus: 'publish_ready',
      text: lines.filter(line => String(line || '').trim()).join('\n'),
      assetPolicy: OWN_ASSET_POLICY,
      attestation: '机构许可、医师资格和医疗广告审查证明由运营人员在本地填写。系统未连接政府部门核验接口，不判断证件真伪。',
    };
  }

  exportPublishReady(id) {
    const blueprint = this.db.getBlueprint(id);
    if (!blueprint) {
      throw Object.assign(new Error('拆解记录不存在或已删除'), { status: 404, code: 'blueprint_not_found' });
    }
    const gate = this.credentialGate();
    if (!gate.ready) {
      if (blueprint.publication_status === 'publish_ready') this.db.setBlueprintPublication(blueprint.blueprint_id, 'draft');
      throw Object.assign(new Error(gate.message), { status: 403, code: 'credentials_incomplete' });
    }
    const copy = this.buildPublishCopy(blueprint);
    const updated = this.db.setBlueprintPublication(blueprint.blueprint_id, 'publish_ready');
    return { blueprint: updated, copy, credentialGate: gate };
  }
}
