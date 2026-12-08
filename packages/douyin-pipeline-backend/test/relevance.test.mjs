import test from 'node:test';
import assert from 'node:assert/strict';
import { queryTerms, matchesQuery, splitByRelevance } from '../src/relevance.mjs';
import { ExploreWorkspaceBridge } from '../src/exploreWorkspace.mjs';

const video = (id, title, author = '测试作者') => ({ id: 'v' + id, videoId: id, title, author, stats: { diggCount: 1 } });

test('搜索词按上游口径切词项：三个以上的汉字拆两字组，其余整词', () => {
  assert.deepEqual(queryTerms('露营'), ['露营']);
  assert.deepEqual(queryTerms('医美抗衰'), ['医美', '美抗', '抗衰']);
  assert.deepEqual(queryTerms('AI 工具'), ['ai', '工具']);
  assert.deepEqual(queryTerms('   '), []);
  assert.deepEqual(queryTerms(undefined), []);
});

test('扩展区汉字按完整字符组成词项，单个共享字不命中', () => {
  const terms = queryTerms('𠀀𠀁𠀂');
  assert.deepEqual(terms, ['𠀀𠀁', '𠀁𠀂']);
  assert.equal(matchesQuery({ title: '今日单字𠀀' }, terms), false);
  assert.equal(matchesQuery({ title: '𠀀𠀃𠀂' }, terms), false);
  assert.equal(matchesQuery({ topics: ['词典𠀁𠀂'] }, terms), true);
  assert.deepEqual(queryTerms('露𠀀营'), ['露𠀀', '𠀀营']);
});

test('纯表情搜索匹配作品标题或话题，文字和彩色显示形式等价', async () => {
  const items = [
    video('1', '今日营地 🏕'),
    { ...video('2', '旅行片段'), topics: ['🏕️'] },
    video('3', '如何操作抖音拉黑', '露营生活🏕'),
  ];
  const request = setup(items);
  for (const emoji of ['🏕', '🏕\uFE0E', '🏕\uFE0F']) {
    const page = await request('/v1/explore/read', { kind: 'videos', query: emoji });
    assert.deepEqual(page.items.map(item => item.videoId), ['1', '2']);
  }
  const family = queryTerms('👩‍👧');
  assert.equal(matchesQuery({ title: '亲子 👩‍👧' }, family), true);
  assert.equal(matchesQuery({ title: '登山 🧑‍🦯' }, family), false);
  assert.deepEqual(splitByRelevance(items, '🎵').kept, []);
  const users = await request('/v1/explore/read', { kind: 'users', query: '🏕' });
  assert.equal(users.items.length, items.length);
});

test('匹配本条作品的标题和话题，作者资料不作为作品内容', () => {
  const terms = queryTerms('露营');
  assert.equal(matchesQuery(video('1', '露营装备清单'), terms), true);
  assert.equal(matchesQuery(video('2', '周末去山里搭帐篷'), terms), false);
  assert.equal(matchesQuery(video('3', '露营装备清单', '露营老王'), terms), true);
  const unrelated = { ...video('4', '抖音拉黑后会怎样', '露营爱好者'), authorProfile: { handle: '我的露营笔记', bio: '周末去露营' } };
  assert.equal(matchesQuery(unrelated, terms), false);
  assert.equal(matchesQuery({ title: '搭帐篷过夜', topics: ['野外露营'] }, terms), true);
  assert.equal(matchesQuery({ title: '周末出行', tags: ['露营'] }, terms), true);
  assert.equal(matchesQuery({ title: '白露', topics: ['营收'] }, terms), false);
  assert.equal(matchesQuery({ title: '', author: '' }, terms), false);
  // 没有词项时没有可比对的东西，一律算沾边，不拦。
  assert.equal(matchesQuery(video('4', '随便什么'), []), true);
});

test('一批结果按沾边与否分成两堆，空搜索词不拦', () => {
  const items = [video('1', '露营清单'), video('2', '三角洲'), video('3', '露营装备')];
  const { kept, dropped } = splitByRelevance(items, '露营');
  assert.deepEqual(kept.map(item => item.videoId), ['1', '3']);
  assert.deepEqual(dropped.map(item => item.videoId), ['2']);
  const untouched = splitByRelevance(items, '');
  assert.deepEqual(untouched.kept, items);
  assert.deepEqual(untouched.dropped, []);
});

function setup(items) {
  const session = { status: async () => ({ state: 'connected', name: '测试', accountId: 'account-a' }) };
  const collector = {
    read: async body => ({ ...body, items, sessionId: 'owned' }),
    closeSession: async () => {},
  };
  const bridge = new ExploreWorkspaceBridge({ collector, session, config: {} });
  return (route, values) => bridge.request({ route, method: 'POST', values, account: 'account-a' });
}

test('「搜索内容」按搜索词逐条剔掉不沾边的推荐位，「搜索用户」原样返回', async () => {
  const items = [video('1', '露营装备清单'), video('2', '三角洲战网'), video('3', '露营新手攻略')];
  const request = setup(items);
  const videos = await request('/v1/explore/read', { kind: 'videos', query: '露营' });
  assert.deepEqual(videos.items.map(item => item.videoId), ['1', '3']);
  // 用户昵称本就不含搜索词，按字面筛会误伤，用户搜索保持平台原样。
  const users = await request('/v1/explore/read', { kind: 'users', query: '露营' });
  assert.equal(users.items.length, 3);
  // 没有搜索词时不拦。
  const noQuery = await request('/v1/explore/read', { kind: 'videos' });
  assert.equal(noQuery.items.length, 3);
});

test('整页作品都不匹配关键词时返回空列表并保留会话', async () => {
  const request = setup([video('1', '三角洲战网'), video('2', '我的世界建筑')]);
  const result = await request('/v1/explore/read', { kind: 'videos', query: '露营' });
  assert.deepEqual(result.items, []);
  assert.equal(result.sessionId, 'owned');
});
