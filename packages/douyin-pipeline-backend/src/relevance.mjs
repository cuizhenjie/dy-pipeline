// 搜索结果与搜索词的相关性判定。
//
// 抖音的搜索接口会把推荐视频混进搜索结果里，接口层不做任何标记 —— 网页上翻到后面
// 也会整页塞推荐。上游采集器只在翻页时用「整页没一条沾边才算跑偏」的启发式拦一次
// （collector/directExplorer.mjs 的 offTopic），首屏完全不校验，直连路径也没有浏览器
// 路径那道 keyword 校验（collector/explorer.mjs）。于是搜 A 会在第一屏就看到一屏 B。
//
// 这里在管道侧补一层逐条判定：按字面比对，明显不沾边的推荐位先剔掉，让「搜什么看到什么」。
// 词项口径与上游一致：连续三个以上的汉字拆成两字组（抗衰、医美这类词能命中变体），
// 其余按整词；命中任意一个词项即算沾边。

const TERM_PATTERN = /\p{Script=Han}+|[^\p{Script=Han}\s\p{P}\p{S}\p{C}]+/gu;
const LONG_HAN_PATTERN = /\p{Script=Han}{3}/u;

function searchableText(value) {
  // Emoji text and colour presentations carry the same search meaning.
  return value.normalize('NFC').toLowerCase().replace(/[\uFE0E\uFE0F]/gu, '');
}

/**
 * 把搜索词切成判定用的词项。
 * 「医美抗衰」→ 医美、美抗、抗衰；「露营」→ 露营；「AI 工具」→ ai、工具。
 */
export function queryTerms(query) {
  const input = String(query ?? '').trim();
  if (!input) return [];
  const normalized = searchableText(input);
  const runs = normalized.match(TERM_PATTERN) ?? [];
  const terms = [];
  for (const run of runs) {
    if (LONG_HAN_PATTERN.test(run)) {
      const characters = Array.from(run);
      for (let index = 1; index < characters.length; index++) {
        terms.push(characters[index - 1] + characters[index]);
      }
    } else if (/[\p{L}\p{N}]/u.test(run)) {
      terms.push(run);
    }
  }
  // A symbol-only query still requests a literal match, including joined emoji.
  return terms.length ? terms : [normalized.replace(/\s+/gu, '') || input];
}

/** 作品搜索只看本条作品的内容。换行分隔字段，防止相邻字段拼成搜索词。 */
export function itemText(item) {
  const topics = Array.isArray(item?.topics) ? item.topics : [];
  const tags = Array.isArray(item?.tags) ? item.tags : [];
  return [item?.title, ...topics, ...tags]
    .filter(value => typeof value === 'string' && value.length > 0)
    .map(value => searchableText(value).replace(/\s+/gu, ''))
    .join('\n');
}

/** 一条结果是否沾了搜索词的边。 */
export function matchesQuery(item, terms) {
  if (!terms.length) return true;
  const text = itemText(item);
  if (!text) return false;
  return terms.some(term => text.includes(term));
}

/**
 * 把一批结果按相关性分成「沾边」和「不沾边」两堆。
 * 空白查询保留原结果。
 */
export function splitByRelevance(items, query) {
  const list = Array.isArray(items) ? items : [];
  const terms = queryTerms(query);
  if (!terms.length || !list.length) return { kept: list, dropped: [] };
  const kept = [];
  const dropped = [];
  for (const item of list) (matchesQuery(item, terms) ? kept : dropped).push(item);
  return { kept, dropped };
}
