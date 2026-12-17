// 与 douyin-pipeline/src/creatorContract.mjs 保持一致；改一处必须同步另一处，
// 根仓库 test/creator-contract.test.mjs 会对比两边导出的值。
export const CREATOR_LIMITS = Object.freeze({
  maxShots: 12,
  minShotSeconds: 0.5,
  maxShotSeconds: 15,
  maxTotalSeconds: 45,
  maxTitleLength: 120,
  maxRoleLength: 20,
  maxCopyLength: 100,
  maxVisualLength: 240,
  maxAlternates: 3,
  maxAlternateLabel: 20,
  maxLayerBytes: 12 * 1024 * 1024,
  maxImportBytes: 24 * 1024 * 1024,
  maxTemplateName: 60,
  maxTemplateDescription: 200,
  maxTemplateTags: 8,
  maxTemplateTagLength: 20,
  maxArchiveBytes: 48 * 1024 * 1024,
  archiveFormat: '3cool-creator-archive',
  archiveVersion: 1,
  jobHistoryLimit: 20,
  videoWidth: 720,
  videoHeight: 1280,
  videoFps: 30,
});

export const SUBTITLE_STYLES = Object.freeze(['none', 'classic', 'vivid']);
export const DEFAULT_SUBTITLE_STYLE = 'none';
export const DEFAULT_BGM_VOLUME = 0.5;

export const BRAND_STYLES = Object.freeze({
  editorial: '编辑风格',
  trust: '专业信赖',
  warm: '暖调质感',
});
export const DEFAULT_BRAND_STYLE = 'editorial';

export const JOB_STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed', 'cancelled']);
export const ACTIVE_JOB_STATUSES = Object.freeze(['queued', 'running']);
export const JOB_KINDS = Object.freeze(['render', 'image']);

export const TEMPLATE_SOURCE_KINDS = Object.freeze(['project', 'breakdown']);
export const SOURCE_KINDS = Object.freeze(['brand', 'manual', 'trend', 'work', 'template', 'archive']);
