import test from 'node:test';
import assert from 'node:assert/strict';
import * as backend from '../src/creatorContract.mjs';
import * as frontend from '../../dsh-douyin-pipeline/scripts/creator/contract.mjs';

test('前后端创作契约（限制、枚举、默认值）保持一致', () => {
  assert.deepEqual(Object.keys(frontend).sort(), Object.keys(backend).sort());
  for (const key of Object.keys(backend)) {
    assert.deepEqual(frontend[key], backend[key], `契约字段 ${key} 不一致，请同步 src/creatorContract.mjs 与 dsh-douyin-pipeline/scripts/creator/contract.mjs`);
  }
  assert.equal(backend.CREATOR_LIMITS.maxShots, 12);
  assert.equal(backend.CREATOR_LIMITS.maxTotalSeconds, 45);
  assert.deepEqual(backend.SUBTITLE_STYLES, ['none', 'classic', 'vivid']);
});
