import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAss, escapeAssText, subtitleCues, subtitleFileName } from '../src/creatorSubtitles.mjs';

test('字幕层按分镜时长生成 ASS 时间轴并支持经典/醒目两种样式', () => {
  const shots = [
    { seconds: 2.5, copy: '第一句 {花字}\\注入\n换行' },
    { seconds: 1.5, copy: '   ' },
    { seconds: 3, copy: '第三句' },
  ];
  assert.deepEqual(subtitleCues(shots), [
    { start: 0, end: 2.5, text: '第一句 ｛花字｝＼注入 换行' },
    { start: 4, end: 7, text: '第三句' },
  ]);
  assert.equal(escapeAssText('{a}\\b\nc'), '｛a｝＼b c');
  const classic = buildAss({ shots, style: 'classic', title: '测试' });
  assert.match(classic, /\[Script Info\]/);
  assert.match(classic, /PlayResX: 720/);
  assert.match(classic, /PlayResY: 1280/);
  assert.match(classic, /BorderStyle, Outline, Shadow, Alignment/);
  assert.match(classic, /Style: Default,.*,3,3,0,2,48,48,104,1/);
  assert.match(classic, /Dialogue: 0,0:00:00\.00,0:00:02\.50,Default,,0,0,0,,第一句 ｛花字｝＼注入 换行/);
  assert.match(classic, /Dialogue: 0,0:00:04\.00,0:00:07\.00,Default,,0,0,0,,第三句/);
  assert.ok(!classic.includes('{a}'));
  const vivid = buildAss({ shots, style: 'vivid' });
  assert.match(vivid, /&H006AFFD5/);
  assert.match(vivid, /,1,4,0,2,48,48,112,1/);
  assert.throws(() => buildAss({ shots, style: 'none' }), { code: 'subtitle_style_missing', status: 409 });
  assert.throws(() => buildAss({ shots, style: 'unknown' }), { code: 'subtitle_style_missing' });
});

test('字幕导出文件名会移除路径与控制字符', () => {
  assert.equal(subtitleFileName('a/b:c*?"<>|'), 'a_b_c______-字幕.ass');
  assert.equal(subtitleFileName(''), '品牌短片-字幕.ass');
  assert.equal(subtitleFileName('x'.repeat(80)).length, '-字幕.ass'.length + 40);
});
