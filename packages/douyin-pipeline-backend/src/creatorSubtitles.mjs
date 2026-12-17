// 独立字幕层：项目草稿保存 subtitleStyle；前端渲染透明字幕 PNG 图层交给 FFmpeg
// overlay 烧录（不依赖 libass），同时按同一分镜时间轴生成 ASS 字幕用于外部剪辑软件。
import { SUBTITLE_STYLES } from './creatorContract.mjs';

const fontName = () => process.platform === 'darwin' ? 'PingFang SC'
  : process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';

const STYLES = {
  classic: {
    fontName: fontName(), fontSize: 36, primary: '&H00FFFFFF', outline: '&H00000000',
    backColour: '&H66000000', outlineWidth: 3, shadow: 0, borderStyle: 3, alignment: 2,
    marginV: 104, marginL: 48, marginR: 48, bold: 1,
  },
  vivid: {
    fontName: fontName(), fontSize: 40, primary: '&H006AFFD5', outline: '&H00000000',
    backColour: '&H00000000', outlineWidth: 4, shadow: 0, borderStyle: 1, alignment: 2,
    marginV: 112, marginL: 48, marginR: 48, bold: 1,
  },
};

function assTime(seconds) {
  const value = Math.max(0, Math.round(seconds * 100));
  const cs = value % 100;
  const total = Math.floor(value / 100);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

// ASS override tags use braces; backslashes introduce escapes. Replace them with
// full-width lookalikes so user copy can never inject styling or control codes.
export function escapeAssText(value) {
  return String(value ?? '')
    .replace(/\r?\n/gu, ' ')
    .replace(/\\/gu, '＼')
    .replace(/\{/gu, '｛')
    .replace(/\}/gu, '｝')
    .trim();
}

export function subtitleCues(shots) {
  let elapsed = 0;
  const cues = [];
  for (const shot of shots || []) {
    const seconds = Number(shot.seconds) || 0;
    const text = escapeAssText(shot.copy);
    if (text) cues.push({ start: elapsed, end: elapsed + seconds, text });
    elapsed += seconds;
  }
  return cues;
}

export function buildAss({ shots, style = 'classic', title = '品牌短片' }) {
  if (!SUBTITLE_STYLES.includes(style) || style === 'none') {
    throw Object.assign(new Error('请先选择字幕样式。'), { status: 409, code: 'subtitle_style_missing' });
  }
  const preset = STYLES[style];
  const cues = subtitleCues(shots);
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'PlayResX: 720',
    'PlayResY: 1280',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${preset.fontName},${preset.fontSize},${preset.primary},&H000000FF,${preset.outline},${preset.backColour},${preset.bold},0,0,0,100,100,0,0,${preset.borderStyle},${preset.outlineWidth},${preset.shadow},${preset.alignment},${preset.marginL},${preset.marginR},${preset.marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const events = cues.map(cue => `Dialogue: 0,${assTime(cue.start)},${assTime(cue.end)},Default,,0,0,0,,${cue.text}`);
  return `${header.concat(events).join('\n')}\n`;
}

export function subtitleFileName(title) {
  const base = String(title || '品牌短片').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/gu, '_').slice(0, 40) || '品牌短片';
  return `${base}-字幕.ass`;
}
