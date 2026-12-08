import path from 'node:path';
import { pathToFileURL } from 'node:url';

const tracks = { visual: '画面', subtitles: '字幕', typography: '花字', overlays: '贴纸、表情包和画中画', editing: '剪辑', sound: '声音' };
const text = value => String(value ?? '').trim();

export function exportBreakdownMarkdown(report) {
  const lines = ['# ' + (text(report.title) || '视频拆解'), '', '来源：' + text(report.sourceUrl),
    '', `时长 ${report.duration} 秒，${report.width} × ${report.height}，共 ${report.shots.length} 镜。`, ''];
  for (const warning of report.warnings || []) lines.push('> ' + warning, '');
  for (const shot of report.shots) {
    lines.push(`## 镜头 ${shot.id}　${shot.start}–${shot.end} 秒`, '', `![镜头 ${shot.id} 代表帧](${shot.frame})`, '');
    for (const [key, label] of Object.entries(tracks)) lines.push(`**${label}**　${text(shot[key])}`, '');
  }
  return lines.join('\n');
}

function xml(value) {
  return text(value).replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '')
    .replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll("'", '&apos;');
}

function editRate(value) {
  const [num, den] = text(value).split('/').map(Number);
  if (Number.isSafeInteger(num) && Number.isSafeInteger(den) && den > 0 && num / den >= 1 && num / den <= 240) return { num, den };
  return { num: 30, den: 1 };
}

function sourceStartFrames(timecode, rate) {
  const tc = /^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2})$/.exec(timecode || '');
  if (!tc) return 0;
  const minutes = +tc[1] * 60 + +tc[2];
  const nominal = Math.round(rate.num / rate.den);
  const drop = tc[4] === ';' && (nominal === 30 || nominal === 60) ? nominal / 15 : 0;
  return ((minutes * 60 + +tc[3]) * nominal + +tc[5]) - drop * (minutes - Math.floor(minutes / 10));
}

function subtitleCues(shot) {
  if (Array.isArray(shot.subtitleCues)) return shot.subtitleCues;
  // Reports written before structured cues used the full-width space following "s".
  const cues = [];
  let current;
  for (const line of text(shot.subtitles).split(/\r?\n/)) {
    const match = /^(\d+(?:\.\d+)?)–(\d+(?:\.\d+)?)s[　\t ]+(.+)$/u.exec(line);
    if (match) {
      current = { start: Number(match[1]), end: Number(match[2]), text: match[3] };
      cues.push(current);
    } else if (line.startsWith('下方文字（待核实字幕）') || line === '抽样帧中尚未识别出连续字幕。') {
      current = null;
    } else if (current) {
      current.text += '\n' + line;
    }
  }
  return cues;
}

function captionRanges(report, atFrame, length) {
  // A cue spanning a cut occurs in both shot reports. Count active text by frame
  // so repeated evidence is emitted once and simultaneous voices share one caption.
  const events = new Map();
  function change(frame, value, amount) {
    if (!events.has(frame)) events.set(frame, new Map());
    const changes = events.get(frame);
    changes.set(value, (changes.get(value) || 0) + amount);
  }
  for (const shot of report.shots) {
    for (const cue of subtitleCues(shot)) {
      if (!Number.isFinite(cue?.start) || !Number.isFinite(cue.end) || cue.end <= cue.start || typeof cue.text !== 'string' || !cue.text.trim()) continue;
      if (cue.end <= 0 || cue.start >= report.duration) continue;
      const start = Math.max(0, Math.min(length - 1, atFrame(cue.start)));
      const end = Math.min(length, Math.max(start + 1, atFrame(cue.end)));
      change(start, cue.text.trim(), 1);
      change(end, cue.text.trim(), -1);
    }
  }
  const ranges = [];
  const active = new Map();
  let previous = 0;
  for (const frame of [...events.keys()].sort((a, b) => a - b)) {
    if (active.size && frame > previous) ranges.push({ start: previous, end: frame, text: [...active.keys()].join('\n') });
    for (const [value, delta] of events.get(frame)) {
      const count = (active.get(value) || 0) + delta;
      if (count > 0) active.set(value, count);
      else active.delete(value);
    }
    previous = frame;
  }
  return ranges;
}

export function buildCloneProject(report, { title, brief, filePath }) {
  if (!path.isAbsolute(filePath) || !Array.isArray(report?.shots) || !report.shots.length) throw new Error('缺少已拆解的原片或分镜。');
  const name = text(title).slice(0, 160) || (text(report.title) || '视频') + ' · 克隆剪辑';
  const direction = text(brief).slice(0, 2000);
  const rate = editRate(report.frameRate);
  const ticks = n => n === 0 ? '0s' : `${n * rate.den}/${rate.num}s`;
  const atFrame = seconds => Math.round(seconds * rate.num / rate.den);
  const first = sourceStartFrames(report.sourceTimecode, rate);
  const sourceLength = atFrame(report.duration);
  if (sourceLength < 1) throw new Error('原片时长不足一帧。');
  const uri = pathToFileURL(filePath).href;
  const rows = [];
  const clips = [];
  const captions = captionRanges(report, atFrame, sourceLength);
  let previous = 0;
  for (const [index, shot] of report.shots.entries()) {
    const next = index === report.shots.length - 1 ? sourceLength : Math.min(sourceLength, atFrame(shot.end));
    if (next <= previous) continue;
    const duration = (next - previous) * rate.den / rate.num;
    const replacement = direction ? `围绕「${direction}」拍摄原创替换素材。` : '拍摄自己的主体与场景，在此镜头位置替换参考片段。';
    const instruction = `${replacement} 保留 ${duration.toFixed(2)} 秒节奏。参考画面：${shot.visual}`;
    const row = { ...shot, start: previous * rate.den / rate.num, end: next * rate.den / rate.num, duration, replacement, instruction };
    rows.push(row);
    const clipName = `镜头 ${shot.id} · ${duration.toFixed(2)}s`;
    const note = [instruction, ...Object.entries(tracks).filter(([key]) => key !== 'visual').map(([key, label]) => label + '：' + text(shot[key]))].join('　');
    const captionXml = [];
    for (const cue of captions) {
      const start = Math.max(cue.start, previous), end = Math.min(cue.end, next);
      if (end <= start) continue;
      captionXml.push(`            <caption lane="1" offset="${ticks(first + start)}" duration="${ticks(end - start)}" role="字幕?captionFormat=ITT.zh"><text placement="bottom">${xml(cue.text)}</text></caption>`);
    }
    clips.push(`          <asset-clip name="${xml(clipName)}" ref="r2" start="${ticks(first + previous)}" offset="${ticks(previous)}" duration="${ticks(next - previous)}">
${captionXml.length ? captionXml.join('\n') + '\n' : ''}            <marker start="${ticks(first + previous)}" duration="${ticks(1)}" value="替换镜头 ${xml(shot.id)}" note="${xml(note)}"/>
          </asset-clip>`);
    previous = next;
  }
  const timelineXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.10">
  <resources>
    <format id="r1" frameDuration="${ticks(1)}" width="${Math.trunc(report.width)}" height="${Math.trunc(report.height)}"/>
    <asset id="r2" name="${xml(path.basename(filePath))}" start="${ticks(first)}" duration="${ticks(sourceLength)}" hasVideo="1" hasAudio="${report.hasAudio ? '1' : '0'}" format="r1">
      <media-rep kind="original-media" src="${xml(uri)}"/>
    </asset>
  </resources>
  <library>
    <event name="爆款拆解">
      <project name="${xml(name)}">
        <sequence format="r1" duration="${ticks(previous)}" tcStart="0s" tcFormat="NDF">
          <spine>
${clips.join('\n')}
          </spine>
        </sequence>
      </project>
      <asset-clip ref="r2" name="完整参考片" start="${ticks(first)}" duration="${ticks(sourceLength)}"/>
    </event>
  </library>
</fcpxml>
`;
  return { title: name, brief: direction, shots: rows, timelineXml };
}
