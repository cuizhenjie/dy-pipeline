import { resolveCloneAssets } from './assetLibrary.mjs';
import { generateStudioCopy } from './studioLlm.mjs';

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

function ratio(numerator, denominator) {
  if (numerator == null || denominator == null || denominator <= 0) return null;
  return Number((numerator / denominator).toFixed(4));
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

// 与 db.listWorks 的 engagement_desc 同一口径，避免雷达排序和作品库排序各算一套。
const TOPIC_RADAR_SCAN_LIMIT = 1000;
const TOPIC_RADAR_COMMENT_WORKS = 8;

function engagementOf(work) {
  const nonNegative = value => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  };
  return {
    score: nonNegative(work?.digg_count)
      + nonNegative(work?.comment_count) * 2
      + nonNegative(work?.collect_count) * 2
      + nonNegative(work?.share_count) * 3,
  };
}

function normalizeSlugList(value) {
  if (Array.isArray(value)) return [...new Set(value.map(item => String(item || '').trim()).filter(Boolean))];
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function excerpt(text, max) {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

// 只在词条名称/别名/品牌/搜索词真正出现在作品文案或关键词里时才关联项目。
// 对不上就保持未关联，不能回退到词库第一条，否则空库或无关作品会被装成某个项目的热点。
function matchLocalProject(work, items) {
  const text = `${work?.caption || ''} ${(work?.keywords || []).join(' ')} ${work?.keyword || ''}`.toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const item of items || []) {
    let score = 0;
    const terms = [item.name, ...(item.aliases || []), ...(item.brands || []), ...(item.search_keywords || [])];
    for (const term of terms) {
      const needle = String(term || '').trim().toLowerCase();
      if (needle.length >= 2 && text.includes(needle)) score += needle.length;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return bestScore > 0 ? best : null;
}

export class MedAiStudio {
  constructor({ db, soyoungService, config } = {}) {
    this.config = config;
    this.db = db;
    this.soyoungService = soyoungService;
  }

  #saveBlueprint(blueprint) {
    const llm = this.config?.llm;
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
    } else {
      rows = payload.shots.map(shot => shot.voiceover);
      context = { persona: payload.persona.label, project: payload.targetProject?.name, scenes: payload.shots.map(shot => shot.visual) };
    }
    if (!rows.length) return this.db.insertBlueprint(blueprint);
    const texts = await generateStudioCopy(llm, { kind, context, rows });
    let reviewedText;
    if (kind === 'topic_radar') {
      payload.topics.forEach((topic, i) => { topic.hook3s = texts[i]; });
      reviewedText = payload.topics.map(topic => topic.title + ' ' + topic.hook3s).join('\n');
    } else if (kind === 'hook_lab') {
      payload.rewriteHooks = texts;
      reviewedText = [payload.workSummary.caption, ...texts].join('\n');
    } else {
      payload.shots.forEach((shot, i) => { shot.voiceover = this.checkCompliance(texts[i]).rewrittenText; });
      reviewedText = texts.join('\n');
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

  createHookLab({ workId = null, customCaption = '', soyoungSlug = null } = {}) {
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
    });
  }

  async createTopicRadar({ category = 'all', soyoungSlugs = [], keyword = '', limit = 8 } = {}) {
    const safeLimit = Math.max(1, Math.min(20, Number(limit) || 8));
    const keywordFilter = String(keyword || '').trim();
    const slugFilter = normalizeSlugList(soyoungSlugs);
    const categoryFilter = category && category !== 'all' ? String(category) : '';
    const libraryWorkCount = this.db.countWorks({});
    const scanned = libraryWorkCount === 0 ? [] : this.db.listWorks({
      ...(keywordFilter ? { keyword: keywordFilter } : {}),
      sort: 'engagement_desc',
      limit: TOPIC_RADAR_SCAN_LIMIT,
    });
    const scopeLabel = slugFilter.length
      ? `项目 ${slugFilter.join('、')}`
      : (categoryFilter || (keywordFilter ? `关键词 ${keywordFilter}` : '全库'));
    const filters = {
      category: categoryFilter || 'all',
      keyword: keywordFilter || null,
      soyoungSlugs: slugFilter,
      generatedCount: 0,
    };
    const ranking = {
      basis: 'local_works_engagement',
      formula: 'digg_count + comment_count * 2 + collect_count * 2 + share_count * 3',
      scanLimit: TOPIC_RADAR_SCAN_LIMIT,
    };

    const persist = ({ status, reason, message, topics, compliance }) => this.#saveBlueprint({
      kind: 'topic_radar',
      soyoung_slug: topics[0]?.soyoungSlug ?? null,
      title: topics.length
        ? `医美热点选题雷达 · ${categoryFilter || (keywordFilter || '全库')} (${topics.length}条)`
        : `医美热点选题雷达 · 本地作品不足（${scopeLabel}）`,
      payload: {
        status,
        reason,
        message,
        source: 'local_works',
        filters: { ...filters, generatedCount: topics.length },
        referencedWorks: scanned.length,
        libraryWorkCount,
        topics,
        ranking,
        compliance,
        publishGate: draftPublishGate(),
      },
      compliance_status: compliance.status,
    });

    if (libraryWorkCount === 0) {
      return persist({
        status: 'empty',
        reason: 'empty_library',
        message: '本地作品库还没有已采集作品，无法按互动排序选题。请先把作品采集进本地库，再生成选题雷达。',
        topics: [],
        compliance: this.checkCompliance(''),
      });
    }
    if (!scanned.length) {
      return persist({
        status: 'insufficient',
        reason: 'keyword_empty',
        message: `关键词「${keywordFilter}」在本地作品库中没有对应作品，无法按互动排序选题。`,
        topics: [],
        compliance: this.checkCompliance(''),
      });
    }

    const catalog = slugFilter.length
      ? slugFilter.map(slug => this.db.getSoyoungItem(slug)).filter(Boolean)
      : this.db.listSoyoungItems({ category: categoryFilter || 'all', limit: 200 });
    const clusters = new Map();
    for (const work of scanned) {
      const project = matchLocalProject(work, catalog);
      if ((categoryFilter || slugFilter.length) && !project) continue;
      if (categoryFilter && project.category !== categoryFilter) continue;
      const key = project
        ? `project:${project.slug}`
        : `keyword:${(work.keywords && work.keywords[0]) || work.keyword || 'unlinked'}`;
      let cluster = clusters.get(key);
      if (!cluster) {
        cluster = { key, project, keyword: (work.keywords && work.keywords[0]) || work.keyword || null, works: [] };
        clusters.set(key, cluster);
      }
      cluster.works.push(work);
    }

    if (!clusters.size) {
      const target = slugFilter.length ? `所选项目（${slugFilter.join('、')}）` : `类目「${categoryFilter}」`;
      return persist({
        status: 'insufficient',
        reason: 'project_sparse',
        message: `${target}下没有已采集且能对上本地项目词条的作品，无法按互动排序选题。请先采集该项目的作品，或放宽筛选。`,
        topics: [],
        compliance: this.checkCompliance(''),
      });
    }

    const ranked = [...clusters.values()]
      .map(cluster => {
        cluster.works.sort((a, b) => engagementOf(b).score - engagementOf(a).score || String(a.aweme_id).localeCompare(String(b.aweme_id)));
        cluster.engagement = cluster.works.reduce((sum, work) => sum + engagementOf(work).score, 0);
        return cluster;
      })
      .filter(cluster => cluster.engagement > 0)
      .sort((a, b) => b.engagement - a.engagement || b.works.length - a.works.length || a.key.localeCompare(b.key))
      .slice(0, safeLimit);

    if (!ranked.length) {
      return persist({
        status: 'insufficient',
        reason: 'engagement_sparse',
        message: '本地作品库里还没有可用的互动数据（点赞、评论、收藏或分享），无法按热度排序选题。请先采集带互动量的作品。',
        topics: [],
        compliance: this.checkCompliance(''),
      });
    }

    const topEngagement = ranked[0].engagement;
    const topics = ranked.map((cluster, index) => {
      const benchmark = cluster.works[0];
      const comments = cluster.works.slice(0, TOPIC_RADAR_COMMENT_WORKS).flatMap(work => this.db.listComments(work.aweme_id));
      const pains = summarizeCommentPains(comments);
      const topPain = pains[0] || null;
      const projectName = cluster.project?.name || cluster.keyword || '未关联项目';
      const caption = String(benchmark.caption || '').trim();
      const titleExcerpt = excerpt(caption, 36);
      const hookPattern = classifyHook(caption);
      return {
        rank: index + 1,
        title: titleExcerpt ? `${projectName} · ${titleExcerpt}` : `${projectName} · 作品 ${benchmark.aweme_id}`,
        category: cluster.project?.category || '未关联项目',
        targetProject: projectName,
        soyoungSlug: cluster.project?.slug ?? null,
        audiencePain: topPain ? topPain.label : '本地评论未形成可归类痛点',
        audiencePainSamples: topPain ? topPain.samples : [],
        commentPainCounts: pains.map(pain => ({ label: pain.label, count: pain.count })),
        hook3s: excerpt(caption, 55) || '代表作没有文案，无法摘录开头',
        hookType: hookPattern.type,
        contentAngle: `按本地作品互动排序。代表作开头属于「${hookPattern.type}」，簇内 ${cluster.works.length} 条作品，互动分 ${cluster.engagement}。`,
        potentialScore: Math.max(1, Math.round((cluster.engagement / topEngagement) * 100)),
        engagementScore: cluster.engagement,
        workCount: cluster.works.length,
        benchmarkWorkId: benchmark.aweme_id,
        benchmarkDigg: benchmark.digg_count ?? null,
        supportingWorkIds: cluster.works.slice(0, 5).map(work => work.aweme_id),
        commentSampleCount: comments.length,
        ctaDesign: topPain
          ? `本地评论里「${topPain.label}」出现 ${topPain.count} 次，可围绕该痛点做科普回复，不承诺疗效。`
          : '本地评论样本不足或未命中已知痛点，先补充评论后再设计互动引导。',
        source: 'local_works',
      };
    });
    const compliance = this.checkCompliance(topics.map(topic => `${topic.title}\n${topic.hook3s}`).join('\n'));
    return persist({
      status: 'ready',
      reason: null,
      message: `已按本地作品库互动量排序 ${topics.length} 条选题。`,
      topics,
      compliance,
    });
  }

  async createClonePlan({ workId = null, soyoungSlug = null, persona = 'doctor_ip', assetIds = [], sourceHookId = null, openingText = '' } = {}) {
    const sourceHook = sourceHookId ? this.db.getBlueprint(sourceHookId) : null;
    if (sourceHookId && sourceHook?.kind !== 'hook_lab') {
      throw Object.assign(new Error('来源拆解已删除或类型不符，请重新选择开场拆解。'), { status: 404, code: 'source_hook_not_found' });
    }
    if (sourceHook) {
      workId = sourceHook.work_id;
      soyoungSlug = sourceHook.soyoung_slug;
    }
    const work = workId ? this.db.getWork(workId) : null;
    if (workId && !work && !sourceHook) {
      throw Object.assign(new Error('作品不存在，无法生成克隆建议'), { status: 404, code: 'work_not_found' });
    }
    const chosenPersona = PERSONAS[persona] || PERSONAS.doctor_ip;
    const item = this.soyoungService.matchWork(work || sourceHook?.payload.workSummary || {}, soyoungSlug);
    const projectName = item?.name || '光电抗衰联合方案';
    const pains = item?.pain_points || ['痛感控制', '真伪核验', '预期管理'];
    const comments = work ? this.db.listComments(work.aweme_id) : [];
    const commentPains = summarizeCommentPains(comments);
    const topPain = commentPains[0]?.label || pains[0] || '适应症筛选';

    const shots = [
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

    const opening = openingText || sourceHook?.payload.hookBreakdown?.openingText;
    if (opening) shots[0].voiceover = opening;
    const fullVoiceover = shots.map(s => s.voiceover).join('\n');
    const compliance = this.checkCompliance(fullVoiceover);
    if (compliance.status === 'warning') {
      shots.forEach(shot => {
        shot.voiceover = this.checkCompliance(shot.voiceover).rewrittenText;
      });
    }

    // 镜号只挂素材库里已授权的自有/获授权素材。不读取 media_downloads。
    const referenced = resolveCloneAssets(this.db, assetIds, { explicitProjectSlug: soyoungSlug || null });
    shots.forEach((shot, index) => {
      shot.shotNo = index + 1;
      shot.assetId = referenced[index]?.asset_id ?? null;
    });

    const payload = {
      persona: chosenPersona,
      ...(sourceHook ? { sourceHookId: sourceHook.blueprint_id } : {}),
      targetProject: item ? { slug: item.slug, name: item.name, category: item.category } : null,
      benchmarkWork: work ? { aweme_id: work.aweme_id, url: work.url, digg_count: work.digg_count, caption: work.caption } : null,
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
          '交付物限于合规分镜文案和本机构自有素材的拍摄说明，不复制对标原片文件',
        ],
      },
      shots,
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
      followUpTopics: [
        `${projectName}术后 1-7 天正确修护顺序，哪些护肤成分先停用？`,
        `预算 5 千到 1 万做${item?.category || '面部抗衰'}，单项目和联合方案怎么排先后？`,
        `如何三步看懂正规医美产品防伪溯源码？手把手自查教程`,
      ],
      compliance,
      publishGate: draftPublishGate(),
      agentDeepPrompt: `请结合我选择的「${chosenPersona.label}」人设和医美项目「${projectName}」，对以上 5 镜克隆分镜脚本做更贴近口语习惯的润色，并检查是否完全符合医疗广告合规要求。润色结果仍只是草稿：机构许可、医师资格和医疗广告审查证明未填写齐时，不能当作可发布文案导出。`,
    };

    return this.#saveBlueprint({
      kind: 'clone_plan',
      work_id: work?.aweme_id ?? null,
      soyoung_slug: item?.slug ?? null,
      title: `合规克隆方案 · ${projectName} (${chosenPersona.label})`,
      payload,
      compliance_status: compliance.status,
    });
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
