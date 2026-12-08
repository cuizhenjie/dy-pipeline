import { createHash } from 'node:crypto';

export const SOYOUNG_CATEGORIES = [
  '光电抗衰',
  '美肤祛斑',
  '注射再生',
  '玻尿酸填充',
  '除皱瘦脸',
  '水光维养',
  '眼鼻轮廓',
  '美体塑形',
];

export const BUILTIN_SOYOUNG_ITEMS = [
  {
    slug: 'thermage-flx',
    kind: 'project',
    category: '光电抗衰',
    name: '第五代热玛吉',
    aliases: ['Thermage FLX', '热玛吉五代', '热玛吉面颈眼'],
    brands: ['Solta Medical', '热玛吉FLX'],
    pain_points: ['怕痛体验', '真伪扫码验真', '发数缩水', '多久见效', '脸瘦凹陷风险'],
    search_keywords: ['热玛吉真实感受', '第五代热玛吉避坑', '热玛吉怎么验真', '热玛吉和超声炮怎么选'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '单极射频紧肤抗衰项目，主打真皮层胶原收缩与紧致轮廓，适合轻中度松弛及下颌缘模糊人群。',
  },
  {
    slug: 'peninsula-ultrasound',
    kind: 'project',
    category: '光电抗衰',
    name: '半岛超声炮',
    aliases: ['超声炮', '黄金超声炮', '黑金超声炮'],
    brands: ['半岛医疗', '半岛逆时针'],
    pain_points: ['疼痛耐受', '溶脂风险', '刀头炮头区别', '机构设备验真', '恢复期肿胀'],
    search_keywords: ['半岛超声炮效果', '超声炮避坑指南', '超声炮刀头炮头区别', '面部提升超声炮'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '聚焦超声分层抗衰，覆盖 SMAS 筋膜层至浅层脂肪垫，主打微痛无创提拉与下颌线收紧。',
  },
  {
    slug: 'fotona-4d-pro',
    kind: 'project',
    category: '光电抗衰',
    name: 'Fotona 4D Pro',
    aliases: ['欧洲之星', 'Fotona4D', '口内抗衰'],
    brands: ['Fotona 欧洲之星'],
    pain_points: ['单次效果弱', '疗程频次', '法令纹改善', '口内模式体感'],
    search_keywords: ['欧洲之星4D效果', 'Fotona4D法令纹', '欧洲之星和热玛吉对比', '光电抗衰怎么选'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '双波长四模式激光抗衰，从口内黏膜到表皮分层收紧，常用于法令纹、口周松弛及眼周细纹改善。',
  },
  {
    slug: 'gold-microneedle',
    kind: 'project',
    category: '光电抗衰',
    name: '黄金微针',
    aliases: ['半岛第五代黄金微针', '射频微针'],
    brands: ['半岛医疗', '美迪迈'],
    pain_points: ['毛孔粗大痘坑', '术后红斑期', '麻药过敏/刺痛', '油敏肌适用度'],
    search_keywords: ['黄金微针去痘坑', '黄金微针恢复期', '毛孔粗大黄金微针', '黄金微针避坑'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '微针透皮结合射频热能，作用于真皮浅中层刺激胶原重塑，重点改善痘坑、毛孔粗大与皮肤松弛。',
  },
  {
    slug: 'm22-aopt',
    kind: 'project',
    category: '美肤祛斑',
    name: 'M22 超光子嫩肤',
    aliases: ['超光子', 'AOPT光子嫩肤', 'IPL光子'],
    brands: ['科医人 Lumenis', 'M22 AOPT'],
    pain_points: ['全模式 vs 单模式', '反黑返红', '敏感肌能不能打', '多久打一次'],
    search_keywords: ['M22超光子嫩肤攻略', '光子嫩肤全模式区别', '光子嫩肤避坑', '去红血丝光子嫩肤'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '多波段强脉冲光日常维养项目，针对泛红、红血丝、暗沉晒斑与肤色不均，恢复期极短。',
  },
  {
    slug: 'picoway-laser',
    kind: 'project',
    category: '美肤祛斑',
    name: 'PicoWay 超皮秒',
    aliases: ['超皮秒', '皮秒祛斑', '蜂巢皮秒'],
    brands: ['赛诺龙 Candela', '赛诺秀 PicoSure'],
    pain_points: ['黄褐斑反黑', '爆破结痂', '平扫与点阵区别', '色沉期护理'],
    search_keywords: ['超皮秒祛斑真实记录', '黄褐斑能做超皮秒吗', '超皮秒反黑怎么办', '皮秒和超皮秒区别'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '皮秒级光声震碎黑色素激光项目，适用于雀斑、晒斑、纹身及联合治疗黄褐斑与肤质细腻度提升。',
  },
  {
    slug: 'acid-peel',
    kind: 'project',
    category: '美肤祛斑',
    name: '医美刷酸焕肤',
    aliases: ['果酸焕肤', '超分子水杨酸', '复合酸'],
    brands: ['博乐达', '芯丝翠'],
    pain_points: ['闭口粉刺爆发期', '敏感肌脱皮', '浓度选择', '居家刷酸对比'],
    search_keywords: ['医院刷酸真实过程', '水杨酸祛痘闭口', '果酸焕肤避坑', '刷酸后怎么护肤'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '院线可控浓度化学焕肤，加速老废角质代谢，改善黑头闭口、炎症后色沉及轻度油脂分泌旺盛。',
  },
  {
    slug: 'nubai-angel',
    kind: 'product',
    category: '注射再生',
    name: '濡白天使',
    aliases: ['PLLA微球注射', '再生针剂'],
    brands: ['爱美客'],
    pain_points: ['鼻基底填充透光', '肿胀期', '单支用量与价格', '结节肉芽风险'],
    search_keywords: ['濡白天使打鼻基底', '濡白天使真实效果', '濡白天使和玻尿酸区别', '濡白天使避坑'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '含左旋聚乳酸微球与透明质酸钠的复合再生填充材料，兼具即时支撑与后期胶原再生，常用于骨相支撑。',
  },
  {
    slug: 'ellanse-girl',
    kind: 'product',
    category: '注射再生',
    name: '伊妍仕少女针',
    aliases: ['少女针', 'Ellansé', 'PCL再生材料'],
    brands: ['华东医药 Sinclair', '伊妍仕'],
    pain_points: ['S/M/L型号选择', '不可溶解顾虑', '外轮廓固定', '医生注射层次'],
    search_keywords: ['伊妍仕少女针真实评价', '少女针和童颜针区别', '少女针填充下巴鼻基底', '少女针避坑'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: 'CMC 凝胶载体配合 PCL 微球的双效再生填充剂，即时填充凹陷并持续刺激自体胶原，不可直接酶解需审慎选医生。',
  },
  {
    slug: 'loviselle-sculptra',
    kind: 'product',
    category: '注射再生',
    name: '艾维岚童颜针',
    aliases: ['童颜针', 'PLLA聚左旋乳酸', '艾维岚'],
    brands: ['长春圣博玛', '艾维岚'],
    pain_points: ['复溶配比', '按摩防结节', '起效慢周期', '面颊凹陷改善'],
    search_keywords: ['艾维岚童颜针效果', '童颜针面颊凹陷', '童颜针避坑注意事项', '再生材料抗衰对比'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '纯 PLLA 微球再生材料，主攻全脸紧致与软组织容量渐进式恢复，自然度高但需规范复溶和层次注射。',
  },
  {
    slug: 'weiyimei-collagen',
    kind: 'product',
    category: '注射再生',
    name: '薇旖美重组胶原蛋白',
    aliases: ['重组Ⅲ型胶原蛋白', '薇旖美', '胶原水光'],
    brands: ['锦波生物', '薇旖美'],
    pain_points: ['黑眼圈泪沟改善', '维持时间短', '4mg/10mg规格', '真伪核验'],
    search_keywords: ['薇旖美眼周胶原蛋白', '胶原蛋白去黑眼圈', '薇旖美和熊猫针对比', '重组胶原水光'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '人源化重组 III 型胶原蛋白，质地呈白色不透光特性，适合眼周黑眼圈、细纹及敏感薄皮营养修复。',
  },
  {
    slug: 'juvederm-hyaluronic',
    kind: 'product',
    category: '玻尿酸填充',
    name: '乔雅登玻尿酸',
    aliases: ['Juvéderm', '乔雅登雅致', '乔雅登丰颜', '乔雅登极致'],
    brands: ['艾尔建美学 Allergan', '乔雅登'],
    pain_points: ['系列型号区分', '吸水肿胀馒化', '维持时长', '扫码验真防假货'],
    search_keywords: ['乔雅登全系列怎么选', '乔雅登轮廓固定', '玻尿酸避坑不馒化', '乔雅登验真流程'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '进口交联透明质酸系列代表，分为支撑力不同的丰颜/极致/雅致/缇颜等型号，分别对应深层骨膜支撑与动态纹修饰。',
  },
  {
    slug: 'restylane-hyaluronic',
    kind: 'product',
    category: '玻尿酸填充',
    name: '瑞蓝玻尿酸',
    aliases: ['Restylane', '瑞蓝定采', '瑞蓝唯瑅', '瑞蓝丽瑅'],
    brands: ['高德美 Galderma', '瑞蓝'],
    pain_points: ['表情自然度', '眼周/唇部适配', '唯瑅长效水光效果', '假体移位风险'],
    search_keywords: ['瑞蓝定采填充法令纹', '瑞蓝唯瑅水光效果', '高德美瑞蓝系列对比', '动态区域玻尿酸'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: 'NASHA 与 OBT 双技术平台玻尿酸系列，兼顾高内聚力骨相塑形（丽瑅）与高拉伸度动态区贴合（定采/瑞瑅）。',
  },
  {
    slug: 'contour-fixation',
    kind: 'project',
    category: '玻尿酸填充',
    name: '轮廓固定美学注射',
    aliases: ['外轮廓固定', '内轮廓提升', '骨相抗衰'],
    brands: ['乔雅登', '瑞蓝', '伊妍仕'],
    pain_points: ['过度填充变大饼脸', '用量动辄十支太贵', '审美沟通偏差', '与光电搭配顺序'],
    search_keywords: ['轮廓固定避坑真实', '外轮廓固定有用吗', '内轮廓饱满不馒化', '抗衰先光电还是先注射'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '基于面部韧带与骨相支撑点的美学注射方案，通过颞部、耳前、眉弓与面中提升实现视觉折叠度改善。',
  },
  {
    slug: 'botox-toxin',
    kind: 'product',
    category: '除皱瘦脸',
    name: '保妥适肉毒素',
    aliases: ['BOTOX', '保妥适除皱', '保妥适瘦脸'],
    brands: ['艾尔建美学 Allergan', '保妥适'],
    pain_points: ['弥散度差异', '咬肌反弹', '表情僵硬/蛙腮', '斜方肌瘦肩剂量'],
    search_keywords: ['保妥适除皱真实效果', '瘦脸针避坑防凹陷', '保妥适和衡力怎么选', '下颌缘提升肉毒素'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '进口 A 型肉毒毒素，弥散半径相对集中，适合眉间纹、鱼尾纹、抬头纹精细除皱及瘦脸、瘦肩与下颌缘提升。',
  },
  {
    slug: 'hengli-toxin',
    kind: 'product',
    category: '除皱瘦脸',
    name: '衡力肉毒素',
    aliases: ['兰州衡力', '国产瘦脸针', '瘦腿针'],
    brands: ['兰州生物', '衡力'],
    pain_points: ['猪明胶过敏风险', '弥散范围', '性价比对比', '产生抗体耐药'],
    search_keywords: ['衡力瘦脸针真实体验', '衡力瘦肩瘦腿效果', '肉毒素多久打一次不会耐药', '国产瘦脸针避坑'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '国产经典 A 型肉毒毒素，性价比高，常用于咬肌、斜方肌、腓肠肌等大块肌肉放松塑形，需注意蛋白过敏史排查。',
  },
  {
    slug: 'hydrating-meso',
    kind: 'project',
    category: '水光维养',
    name: '基础补水水光针',
    aliases: ['机打水光', '手打水光', '非交联透明质酸水光'],
    brands: ['冭活泡泡针', '润百颜', '丝丽'],
    pain_points: ['爆痘反黑', '鼓包几天消退', '手打和机打漏药', '能不能复配美白成分'],
    search_keywords: ['水光针真实恢复期', '水光针手打好还是机打好', '基础水光怎么搭配', '水光针避坑智商税'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '真皮浅层微量注射非交联透明质酸及营养复配液，快速改善皮肤干燥缺水、卡粉暗沉，需注重无菌与术后修护。',
  },
  {
    slug: 'cytocare-filorga',
    kind: 'product',
    category: '水光维养',
    name: '长效动能素',
    aliases: ['丝丽动能素', '菲欧曼NCTF', '抗衰水光'],
    brands: ['Cytocare 丝丽532', 'Fillmed 菲欧曼'],
    pain_points: ['刺痛感明显', '真假包装辨别', '单用还是复配', '提亮紧致维持时间'],
    search_keywords: ['丝丽532水光效果', '菲欧曼动能素真实测评', '抗初老水光怎么复配', '动能素验真'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '含多种氨基酸、辅酶、维生素与透明质酸的复合中胚层疗法制剂，主打提亮肤色、改善初老细纹与干纹。',
  },
  {
    slug: 'eye-rejuvenation',
    kind: 'project',
    category: '眼鼻轮廓',
    name: '眼综合整形',
    aliases: ['全切双眼皮', '开内眼角', '内路祛眼袋', '眶隔脂肪释放'],
    brands: ['外科手术项目'],
    pain_points: ['肉条感与疤痕增生', '闭眼不全', '祛眼袋泪沟凹陷', '宽度与审美自然度'],
    search_keywords: ['全切双眼皮恢复期记录', '眼综合避坑肉条感', '内切眼袋眶隔释放对比', '肿眼泡双眼皮设计'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '针对上睑松弛、肿泡眼、内眦赘皮及下睑眼袋泪沟的联合外科改善方案，恢复期管理与医生审美是核心口碑焦点。',
  },
  {
    slug: 'rib-rhinoplasty',
    kind: 'project',
    category: '眼鼻轮廓',
    name: '肋软骨鼻综合',
    aliases: ['半肋鼻综合', '超肋鼻综合', '耳软骨鼻综合'],
    brands: ['外科手术项目', '膨体/硅胶'],
    pain_points: ['肋软骨弯曲吸收', '假体透光挛缩', '取肋伤口疼痛', '妈生自然鼻型设计'],
    search_keywords: ['半肋鼻综合真实恢复', '鼻综合避坑防挛缩', '耳软骨和肋软骨怎么选', '自然妈生鼻审美'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '结合自体软骨与假体进行鼻梁、鼻尖及鼻小柱立体塑形的手术方案，求美者极度关注长期稳定性与自然度。',
  },
  {
    slug: 'overfilled-repair',
    kind: 'project',
    category: '眼鼻轮廓',
    name: '面部馒化修复',
    aliases: ['去馒化', '玻尿酸溶解减容', '生长因子取出'],
    brands: ['透明质酸酶', '超声引导抽吸/光电紧致'],
    pain_points: ['溶完皮肤松垮下垂', '多层异物识别', 'B超定位准确性', '修复后自然减龄方案'],
    search_keywords: ['面部馒化修复真实案例', '脸上充气感怎么去馒化', '溶解酶溶完会垮脸吗', '面部减容紧致'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '针对既往过度填充导致的“发面感/充气感”进行超声评估、精准减容与韧带光电复位，近年抖音爆款热度极高。',
  },
  {
    slug: 'coolsculpting-body',
    kind: 'project',
    category: '美体塑形',
    name: '酷塑冷冻减脂',
    aliases: ['酷塑', '冷冻溶脂', '无创减脂'],
    brands: ['艾尔建美学 CoolSculpting'],
    pain_points: ['反常性脂肪增生PAH', '单点位费用', '和吸脂效果差异', '术后麻木感'],
    search_keywords: ['酷塑冷冻减脂有用吗', '酷塑瘦肚子腰腹真实效果', '冷冻溶脂和吸脂对比', '无创体雕避坑'],
    source_url: 'https://www.soyoung.com/itemk',
    summary: '利用脂肪细胞不耐低温特性实现局部脂肪细胞凋亡代谢的无创体雕项目，适合腰腹、副乳、双下巴顽固小范围塑形。',
  },
];

const ANTI_BOT_RE = /(captcha|waf|访问验证|安全验证|滑块|人机验证|verify\s*you\s*are\s*human|请完成验证)/iu;

const KNOWN_BRAND_TERMS = [
  '热玛吉', 'Thermage', '半岛', '超声炮', 'Fotona', '欧洲之星', 'M22', '科医人',
  '超皮秒', 'PicoWay', 'PicoSure', '乔雅登', 'Juvéderm', '瑞蓝', 'Restylane', '高德美',
  '保妥适', 'BOTOX', '艾尔建', '衡力', '濡白天使', '爱美客', '伊妍仕', '少女针',
  '艾维岚', '童颜针', '薇旖美', '锦波', '丝丽', '菲欧曼', '酷塑', '博乐达',
];

const KNOWN_PAIN_TERMS = [
  '痛感', '怕痛', '恢复期', '反黑', '馒化', '红肿', '结节', '维持时间', '真伪', '验真',
  '避坑', '智商税', '性价比', '价格', '凹陷', '松弛', '反弹', '溶解', '敏感肌', '疤痕',
];

function cleanHtmlText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/\s+/gu, ' ')
    .trim();
}

function makeSlug(seed) {
  return `soyoung-${createHash('sha1').update(String(seed)).digest('hex').slice(0, 12)}`;
}

export function buildFissionKeywords(item) {
  const name = String(item?.name || '').trim();
  if (!name) return [];
  const primaryBrand = Array.isArray(item?.brands) ? String(item.brands[0] || '').trim() : '';
  const candidates = [
    name,
    ...(Array.isArray(item?.search_keywords) ? item.search_keywords : []),
    `${name} 真实恢复期`,
    `${name} 避坑`,
    `${name} 怎么选`,
    ...(primaryBrand && !primaryBrand.includes('外科') && !name.includes(primaryBrand) ? [`${primaryBrand} 验真`] : []),
  ];
  return [...new Set(candidates.map(s => String(s || '').trim()).filter(Boolean))].slice(0, 10);
}

export class SoyoungService {
  constructor({ db, runner, bitableSync = null, fetchImpl = fetch, allowLoopbackForTest = false } = {}) {
    this.db = db;
    this.runner = runner;
    this.bitableSync = bitableSync;
    this.fetchImpl = fetchImpl;
    this.allowLoopbackForTest = allowLoopbackForTest;
  }

  seedDefaults() {
    for (const item of BUILTIN_SOYOUNG_ITEMS) {
      if (!this.db.getSoyoungItem(item.slug)) {
        this.db.upsertSoyoungItem({ ...item, origin: 'builtin' });
      }
    }
    return this.db.listSoyoungItems({ limit: 200 });
  }

  list(filters = {}) {
    const items = this.db.listSoyoungItems(filters);
    return items.map(item => ({
      ...item,
      fission_keywords: buildFissionKeywords(item),
    }));
  }

  #assertAllowedSoyoungUrl(rawUrl) {
    let url;
    try {
      url = new URL(String(rawUrl || '').trim());
    } catch {
      throw Object.assign(new Error('请输入合法的新氧网址，例如 https://www.soyoung.com/itemk'), { status: 400, code: 'invalid_soyoung_url' });
    }
    const host = url.hostname.toLowerCase();
    const isTestLoopback = this.allowLoopbackForTest && ['127.0.0.1', 'localhost'].includes(host) && url.protocol === 'http:';
    if (!isTestLoopback) {
      const allowedHost = host === 'soyoung.com' || host === 'www.soyoung.com' || host === 'm.soyoung.com';
      if (url.protocol !== 'https:' || !allowedHost || (url.port && url.port !== '443') || url.username || url.password) {
        throw Object.assign(new Error('仅支持 HTTPS 的 soyoung.com 官方页面地址'), { status: 400, code: 'forbidden_soyoung_url' });
      }
    }
    return url;
  }

  #extractFromText({ rawTitle = '', bodyText = '', sourceUrl = null, kind = 'project', category = '光电抗衰', origin = 'custom' }) {
    const text = String(bodyText || '').trim();
    const firstLine = text.split(/[\r\n]+/u).map(s => s.trim()).find(Boolean) || '';
    const cleanTitle = String(rawTitle || firstLine)
      .replace(/[-_|｜].*(新氧|SoYoung).*$/iu, '')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 40);
    const name = cleanTitle || '自定义医美词条';
    const safeCategory = SOYOUNG_CATEGORIES.includes(category) ? category : '光电抗衰';
    const safeKind = ['project', 'product'].includes(kind) ? kind : 'project';
    const brands = KNOWN_BRAND_TERMS.filter(b => text.includes(b) || name.includes(b)).slice(0, 5);
    const painPoints = KNOWN_PAIN_TERMS.filter(p => text.includes(p)).slice(0, 6);
    if (!painPoints.length) painPoints.push('恢复期', '避坑', '价格透明');
    const summary = text.slice(0, 220) || `${name} 医美项目/产品词条`;
    const draft = {
      slug: makeSlug(`${sourceUrl || ''}:${name}`),
      kind: safeKind,
      category: safeCategory,
      name,
      aliases: [],
      brands,
      pain_points: painPoints,
      search_keywords: [],
      source_url: sourceUrl,
      summary,
      origin,
    };
    draft.search_keywords = buildFissionKeywords(draft).slice(0, 6);
    const saved = this.db.upsertSoyoungItem(draft);
    return { ...saved, fission_keywords: buildFissionKeywords(saved) };
  }

  async parseFromUrlOrText({ url, text, kind = 'project', category = '光电抗衰' } = {}) {
    const cleanText = typeof text === 'string' ? text.trim() : '';
    const cleanUrl = typeof url === 'string' ? url.trim() : '';
    if (!cleanText && !cleanUrl) {
      throw Object.assign(new Error('请提供新氧 URL 或页面介绍文本'), { status: 400, code: 'missing_soyoung_input' });
    }
    if (cleanText && !cleanUrl) {
      const item = this.#extractFromText({ bodyText: cleanText, sourceUrl: 'https://www.soyoung.com/itemk', kind, category, origin: 'custom' });
      return { ok: true, item };
    }

    const parsedUrl = this.#assertAllowedSoyoungUrl(cleanUrl);
    let response;
    try {
      response = await this.fetchImpl(parsedUrl.href, {
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; DSHMedAssistant/0.5)',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(12_000),
      });
    } catch (error) {
      return {
        ok: false,
        blockedByAntiBot: false,
        message: `新氧页面请求失败（${error?.name === 'TimeoutError' ? '请求超时' : '网络不可达'}），请直接使用内置新氧医美词库或粘贴页面文本解析。`,
      };
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        blockedByAntiBot: true,
        message: `新氧页面发生跳转或登录限制（HTTP ${response.status}），按合规规则已停止抓取；请直接选用内置新氧医美词库或粘贴页面文本解析。`,
      };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        blockedByAntiBot: [403, 429, 503].includes(response.status),
        message: `新氧页面返回访问限制（HTTP ${response.status}），按合规规则已停止抓取；请直接选用内置新氧医美词库或粘贴页面文本解析。`,
      };
    }

    const html = (await response.text()).slice(0, 512 * 1024);
    if (ANTI_BOT_RE.test(html)) {
      return {
        ok: false,
        blockedByAntiBot: true,
        message: '新氧页面返回访问限制或验证页，按合规规则已停止抓取；请直接选用内置新氧医美词库或粘贴页面文本解析。',
      };
    }

    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/iu);
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/iu);
    const metaDesc = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/iu)
      || html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/iu);
    const rawTitle = cleanHtmlText(h1Match?.[1] || titleMatch?.[1] || '');
    const bodyText = [cleanHtmlText(metaDesc?.[1] || ''), cleanHtmlText(html)].filter(Boolean).join(' ').trim();
    if (!rawTitle && bodyText.length < 15) {
      return {
        ok: false,
        blockedByAntiBot: false,
        message: '页面为动态渲染且未提取到有效词条文本，请复制网页中的项目简介粘贴到文本解析框。',
      };
    }
    const item = this.#extractFromText({
      rawTitle,
      bodyText: cleanText || bodyText,
      sourceUrl: parsedUrl.href,
      kind,
      category,
      origin: 'soyoung_web',
    });
    return { ok: true, item };
  }

  seedKeywords({ slugs = [], customWords = [], autoSearch = false } = {}) {
    if (this.bitableSync?.enabled?.()) {
      throw Object.assign(new Error('关键词由飞书管理，请在多维表格修改后同步'), { status: 409, code: 'keyword_source_managed' });
    }
    if (autoSearch === true && this.db.isDouyinSignedOut()) {
      throw Object.assign(new Error('工作台已退出抖音，请登录后再入库并搜索。'), { status: 409, code: 'douyin_signed_out' });
    }
    const selectedSlugs = Array.isArray(slugs) ? slugs.map(String).filter(Boolean) : [];
    const extraWords = Array.isArray(customWords) ? customWords.map(s => String(s || '').trim()).filter(Boolean) : [];
    const groups = [...new Set(selectedSlugs)].map(slug => this.db.getSoyoungItem(slug))
      .filter(Boolean).map(item => buildFissionKeywords(item));
    if (extraWords.length) groups.push(extraWords);
    // Distribute the batch budget across catalog selections before taking variants.
    const selectedWords = new Set();
    const longest = groups.reduce((max, group) => Math.max(max, group.length), 0);
    for (let rank = 0; rank < longest && selectedWords.size < 50; rank++) {
      for (const group of groups) {
        const word = group[rank]?.trim();
        if (word && word.length <= 100) selectedWords.add(word);
        if (selectedWords.size === 50) break;
      }
    }
    const uniqueWords = [...selectedWords];
    if (!uniqueWords.length) {
      throw Object.assign(new Error('请至少选择一个医美词条或输入自定义搜索词'), { status: 400, code: 'empty_keywords' });
    }
    for (const word of uniqueWords) {
      this.db.insertKeyword(word, { enabled: 1, origin: 'soyoung' });
    }
    let searchResult = null;
    if (autoSearch === true) {
      const jobs = [];
      for (const word of uniqueWords.slice(0, 10)) {
        const res = this.runner.startKeywordSearch(word);
        if (res?.jobs?.length) jobs.push(...res.jobs);
      }
      searchResult = { queued: jobs.length > 0, jobs };
    }
    return {
      ok: true,
      insertedCount: uniqueWords.length,
      keywords: uniqueWords,
      search: searchResult,
    };
  }

  matchWork(work, explicitSlug = null) {
    if (explicitSlug) {
      const exact = this.db.getSoyoungItem(explicitSlug);
      if (exact) return { ...exact, fission_keywords: buildFissionKeywords(exact) };
    }
    const items = this.list({ limit: 200 });
    const text = `${work?.caption || ''} ${(work?.keywords || []).join(' ')} ${work?.keyword || ''}`.toLowerCase();
    let best = null;
    let bestScore = 0;
    for (const item of items) {
      let score = 0;
      const terms = [item.name, ...item.aliases, ...item.brands, ...item.search_keywords];
      for (const term of terms) {
        const needle = String(term || '').trim().toLowerCase();
        if (needle.length >= 2 && text.includes(needle)) score += needle.length;
      }
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    return best || items[0] || null;
  }
}
