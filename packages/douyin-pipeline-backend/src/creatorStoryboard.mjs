// Use only cut timing from a reference. Never copy its captions, images or soundtrack.
const shorten = (text, limit) => text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '') + '…';

// The question often comes after a long audience or product name. Keep both
// ends of a long title within the editor's UTF-16 budget, including the cut.
function fitTopic(text, limit) {
  if (text.length <= limit) return text;
  const subject = text.replace(/[，。！？、：；,.!?:;\s]+$/u, '') || text;
  if (subject.length <= limit) return subject;
  const left = Math.floor((limit - 1) / 2);
  const head = subject.slice(0, left).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
  const tail = subject.slice(head.length + 1 - limit).replace(/^[\uDC00-\uDFFF]/u, '').trimStart();
  return head && tail ? head + '…' + tail : tail || shorten(subject, limit);
}

function durations(shots) {
  if (!shots) return [4, 5, 6, 5, 4];
  if (!Array.isArray(shots) || !shots.length ||
      shots.some(shot => !Number.isFinite(shot?.start) || !Number.isFinite(shot?.end) || shot.end <= shot.start)) {
    throw Object.assign(new Error('这份拆解缺少有效的镜头起止时间，请重新拆解。'), { status: 409, code: 'invalid_rhythm' });
  }
  // Group adjacent shots instead of truncating the ending. Apportion tenths of
  // seconds to the original rhythm, respecting both per-shot and overall caps.
  const count = Math.min(12, shots.length);
  const weights = Array(count).fill(0);
  shots.forEach(({ start, end }, index) => { weights[Math.floor(index * count / shots.length)] += end - start; });
  const total = weights.reduce((a, b) => a + b);
  const target = Math.max(5 * count, Math.min(450, 150 * count, Math.round(total * 10)));
  const ticks = weights.map(() => 5);
  for (let remaining = target - count * 5; remaining > 0; remaining--) {
    let next = -1;
    for (let i = 0; i < count; i++) {
      if (ticks[i] === 150) continue;
      if (next < 0 || weights[i] / (ticks[i] + 0.5) > weights[next] / (ticks[next] + 0.5)) next = i;
    }
    ticks[next]++;
  }
  return ticks.map(value => value / 10);
}

function outline({ brand, source, title }) {
  const product = shorten(brand.product, 30);
  const audience = shorten(brand.audience, 22);
  const detail = shorten(brand.benefit, 38);
  const topic = shorten(source.label, 24);
  // The selected title is editable. Never fall back to the unfiltered work caption.
  const workTopic = source.kind === 'work' && title.match(/^聊聊「([^」]+)」：.+，最该注意哪一步？$/u)?.[1];
  const subject = workTopic || title;
  const question = workTopic ? `${workTopic}，要注意哪一步？` : title;
  const buying = source.label === '选购指南' || /选购|怎么选|如何选|购买|下单|避坑/.test(title);
  const firstUse = source.label === '使用场景' || /第一次|初次|新手|上手|入门/.test(title);
  const experience = source.label === '产品体验' || /体验|实测|试用/.test(title);
  const context = [`给${audience}看一次完整的${product}使用过程，先从准备工作开始。`, `交代${audience}的使用环境，俯拍所有准备物品，切至${product}特写。`];
  const demonstration = [
    detail ? `${shorten(brand.name, 18)}的${product}主打「${detail}」。我们现场试一次。` : `这次把${product}从准备到用完的步骤连起来看。`,
    `从准备到完成，固定机位连拍${product}的一次使用过程，标出关键步骤和实际条件。`,
  ];
  // A concrete way to check the supplied benefit, without making up test results.
  let evidence = ['核对', '对照刚才的过程，记下需要准备什么、花了多久、实际完成了什么。', '回放起点与结果，把准备清单、实测时间、完成情况列在画面右侧。'];
  if (/便携|携带|随身|轻巧|小巧|收纳|轻便/.test(detail)) {
    evidence = ['收纳', '把配件也算上，量一量收好后实际占多大地方。', `固定机位俯拍${product}与配件收纳前后，放一把尺子对照所占空间。`];
  } else if (/省时|快|效率|分钟|秒钟/.test(detail)) {
    evidence = ['计时', '从准备开始计时，把等待和收尾也算进去，最后看总用时。', '让计时器始终入画，特写起始、等待、完成三个时间点，展示实测总用时。'];
  } else if (/清洗|清洁|好洗|易洗/.test(detail)) {
    evidence = ['清洁', '用完接着清理，最后再看看边角有没有残留。', `用近景记录${product}清理过程，变换光线展示边角，不修饰残留情况。`];
  } else if (/成本|省钱|实惠|性价比/.test(detail)) {
    evidence = ['成本', '把首次投入、耗材和日常维护分开列，再按使用次数算一笔账。', '拍摄已核实的价格或条款，遮挡个人信息，列出每次使用成本的计算过程。'];
  }
  let middle;
  if (source.kind === 'trend') {
    middle = [
      ['话题切入', `从「${topic}」聊到${product}，我们按${audience}的日常用法来试。`, `用自制标题卡点出「${topic}」，匹配剪辑到${audience}使用${product}的实拍特写。`],
      ['验证', ...demonstration],
      evidence,
    ];
  } else if (buying) {
    middle = [
      ['需求', `第一问：${audience}打算在什么场合用${product}？`, `先拍具体场景，再让${product}入画，用一行字写明需求。`],
      ['验证', detail ? `第二问：「${detail}」怎么验证？` + evidence[1] : '第二问：能不能先按日常习惯试用一次？', evidence[2]],
      ['边界', '第三问：除了标价，还要投入多少时间和后续费用？', '列出要确认的使用成本和服务范围，只展示已核实的条款。'],
    ];
  } else if (source.kind === 'work') {
    const focus = fitTopic(subject, 18);
    if (/存放|保鲜|储存|保存/.test(focus)) {
      evidence = ['查验', '对照产品说明，看看实际存放条件是否符合要求。', '将可核对的保存要求与现场存放条件并列，未经验证的保质时长不入画。'];
    }
    middle = [
      ['实拍问题', `先看「${focus}」需要什么条件。`, `从${audience}的角度实拍${product}，围绕「${focus}」展示操作条件和关键动作。`],
      ['验证', `拿${product}做一次示范，关键步骤放慢看。`, `固定机位拍下${product}在「${focus}」环节的操作，切到近景展示可核对的细节。`],
      evidence,
    ];
  } else if (firstUse) {
    middle = [
      ['准备', `第一次用${product}，先想好这次只要完成哪一件事。`, `俯拍${product}和所需物品，移走无关道具，标记第一步。`],
      ['操作', ...demonstration],
      evidence,
    ];
  } else {
    middle = [
      ['场景', ...context],
      ['实拍', ...demonstration],
      experience && !detail ? ['感受', '体验完，分别记下一个顺手的细节和一个需要适应的地方。', '请实际体验者现场回看这两处操作并讲述真实感受，保留原话。'] : evidence,
    ];
  }
  const extras = [
    ['细节', '这里放慢一点，留意操作的顺序。', '近景拍摄关键动作，用标记指出先后次序。'],
    ['条件', '比较之前，先把使用条件放在一起看。', '并列展示两次使用的环境和前提。'],
    ['复查', '同一个步骤再做一次，看看结果是否一致。', '同机位重复关键步骤，保留真实差异。'],
    ['取舍', '如果只能保留一个要求，你会选哪一个？', '展示需求清单，圈出最重要的一项。'],
    ['成本', '再算上准备和收尾，各需要花多少时间？', '把实际计时画面和操作过程放在同一画面。'],
    ['疑问', '还拿不准的地方，先记下来。', '用便签记录一个有待核实的问题。'],
    ['小结', '先试一次，再按自己的需求作决定。', '回放最关键的一个动作，画面停在完成状态。'],
  ];
  const closing = /预约|咨询|私信|留资/.test(brand.goal) ? '还有不确定的地方？把你的使用场景发来，我们一起看看。'
    : /收藏|转发/.test(brand.goal) ? '先收藏这份清单，下次用时逐项核对。'
    : /关注|涨粉/.test(brand.goal) ? `关注${shorten(brand.name, 24)}，下一条想让我们实拍哪一步？`
    : `关于${product}，你还想看哪个细节？留言告诉我们。`;
  return {
    subject, opening: ['开场', question, `以「${fitTopic(question, 55)}」开场，用${product}的使用特写带出问题。`],
    middle, extras, evidence, buying, ending: ['行动', closing, `定格${shorten(brand.name, 30)}与${product}的同框画面，留出文字区域。`],
  };
}

const quickChecks = {
  '查验': '核对存放条件。',
  '收纳': '连配件一起量尺寸。', '计时': '从准备到收尾，计时。', '清洁': '洗完细看边角。', '成本': '算一算每次花费。', '核对': '先按日常用法试一次。',
};

function conciseBeats(draft, plan, count) {
  const { brand, title, source } = draft;
  const { opening, middle, ending, evidence, buying } = plan;
  const product = shorten(brand.product, 16);
  const proof = [evidence[0], quickChecks[evidence[0]], evidence[2]];
  const hook = buying && /[三3].{0,2}(问|点|件|步)/u.test(title) ? ['开场', `${product}怎么选？`, `以${product}的选购细节特写开场。`] : opening;
  if (count === 1) return [['一镜到底', hook[1], hook[2] + proof[2]]];
  if (count === 2) return [hook, proof];
  if (count === 3) return [hook, proof, ending];
  const scene = source.kind === 'trend' || middle[0][0] === '实拍问题' ? middle[0] : ['场景', `按${shorten(brand.audience, 15)}的日常用法试一次。`, middle[0][2]];
  return [hook, scene, proof, ending];
}

function fitCaption(copy, role, seconds, draft, plan) {
  const budget = Math.max(3, Math.floor(seconds * 6));
  if (role === '一镜到底') {
    const line = copy + ' ' + quickChecks[plan.evidence[0]];
    if (line.length <= budget) return line;
  }
  if (copy.length <= budget) return copy;
  if (role === '开场' || role === '一镜到底' || role === '实拍问题') {
    return fitTopic(role === '实拍问题' || copy === plan.opening[1] ? plan.subject : copy, budget);
  }
  const short = {
    '需求': '第一问：用在哪？', '验证': copy.startsWith('第二问') ? '第二问：能试用吗？' : draft.brand.benefit || '看一次实际操作。',
    '边界': '第三问：后续花费呢？', '话题切入': draft.source.label, '场景': draft.brand.audience + '的日常', '准备': '先备齐所需物品。',
    '操作': draft.brand.benefit || '看关键步骤。', '实拍': draft.brand.benefit || '一起动手试试。', '感受': '哪里最顺手？',
    '行动': '还想看什么？欢迎留言。', '细节': '放慢看细节。', '条件': '先核对条件。', '复查': '再试一次。',
    '取舍': '你更看重哪一点？', '疑问': '先记下疑问。', '小结': '先体验，再决定。', ...quickChecks,
  }[role];
  if (short && short.length <= budget) return short;
  return shorten(role, budget);
}

export function buildStoryboard(draft, referenceShots) {
  const seconds = durations(referenceShots);
  const plan = outline(draft);
  const beats = seconds.length < 5 ? conciseBeats(draft, plan, seconds.length)
    : [plan.opening, ...plan.middle, ...plan.extras.slice(0, seconds.length - 5), plan.ending];
  return beats.map(([role, copy, visual], i) => ({
    role, seconds: seconds[i], copy: fitCaption(copy, role, seconds[i], draft, plan), visual: shorten(visual, 240), materialId: null,
  }));
}
