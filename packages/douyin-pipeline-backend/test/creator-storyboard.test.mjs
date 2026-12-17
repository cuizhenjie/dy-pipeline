import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStoryboard } from '../src/creatorStoryboard.mjs';
import { fromWork } from '../../dsh-douyin-pipeline/scripts/creator/ideas.mjs';

const brand = {
  name: '山涧', audience: '第一次在家冲咖啡的新手', product: '挂耳咖啡',
  benefit: '冲泡省时', goal: '收藏', keywords: ['咖啡'],
};
const manual = title => ({ brand, title, source: { kind: 'manual', label: '自拟选题' } });
const cut = seconds => ({ start: 0, end: seconds, subtitles: '对标原片逐字字幕' });

test('同一品牌下的不同作品生成独立开场、实拍任务和证据，不搬运原片', () => {
  for (const topic of ['冰咖啡冲泡', '咖啡保存']) {
    const idea = fromWork('123456', topic + '！关注我，查看完整教程 https://example.com/ref', brand);
    const draft = { ...idea, brand };
    const shots = buildStoryboard(draft);
    assert.ok(shots[0].copy.includes(topic));
    assert.ok(shots.slice(1).some(shot => shot.copy.includes(topic) && shot.visual.includes(topic)));
    assert.ok(shots.some(shot => shot.visual.includes(brand.product)));
    assert.ok(shots.some(shot => shot.role === (topic === '冰咖啡冲泡' ? '计时' : '查验')));
    for (const rhythm of [[cut(1)], [cut(4), cut(2)], [cut(4), cut(2), cut(2), cut(2)]]) {
      const adapted = buildStoryboard(draft, rhythm);
      assert.ok(adapted[0].copy.includes(topic));
      assert.doesNotMatch(JSON.stringify(adapted), /关注我|example\.com|原片逐字字幕/);
      assert.ok(adapted.every(shot => shot.materialId === null));
    }
    const edited = buildStoryboard({ ...draft, title: '滤纸如何展开？' });
    assert.equal(edited[0].copy, '滤纸如何展开？');
    assert.doesNotMatch(JSON.stringify(edited), new RegExp(topic));
  }
});

test('长题中相同前缀之后的具体问题在开场与单镜中仍可区分', () => {
  const intro = '第一次用挂耳咖啡的朋友在家里准备一杯咖啡时比较关心的实际问题，今天详细聊聊';
  for (const issue of ['冰咖啡冲泡', '咖啡保存']) {
    const draft = manual(intro + issue + '？');
    for (const timing of [undefined, [cut(2)], [cut(4), cut(1)]]) {
      const [first] = buildStoryboard(draft, timing);
      assert.ok(first.copy.includes(issue), first.copy);
      assert.ok(first.visual.includes(issue));
      assert.ok(first.copy.length <= first.seconds * 6);
    }
  }
});

test('极短切点及长标题不截断代理对，字幕和画面提示符合编辑器约束', () => {
  const draft = manual('🌿'.repeat(30) + '用挂耳做冰咖啡时' + '🧊'.repeat(20));
  for (const seconds of [0.5, 0.6, 0.7, 1, 1.1, 2, 3.5, 15]) {
    for (const count of [1, 2, 5, 12]) {
      const shots = buildStoryboard(draft, Array.from({ length: count }, () => cut(seconds)));
      assert.ok(shots.every(({ copy, visual, seconds: duration }) =>
        copy.isWellFormed() && copy.trim() && copy.length <= Math.floor(duration * 6)
        && visual.isWellFormed() && visual.length <= 240));
    }
  }
});
