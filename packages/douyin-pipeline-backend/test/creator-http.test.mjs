import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { openDb } from '../src/db.mjs';
import { startServer } from '../src/server.mjs';
import { createHandler } from '../../dsh-douyin-pipeline/lib/index.js';

const available = ['ffmpeg', 'ffprobe'].every(tool => spawnSync(tool, ['-version']).status === 0);
const integration = { skip: !available && '需安装 FFmpeg 和 ffprobe' };
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

function picture() {
  return execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=720x1280,format=rgba',
    '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 }).toString('base64');
}

async function fixture(t, config = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'creator-http-'));
  const db = openDb(dir);
  const previous = process.env.PIPELINE_BASE_URL;
  const backend = startServer({ db, config: { server: { port: 0 }, collector: {}, dataDir: dir, ...config }, runner: {}, log: { log() {} } });
  await once(backend, 'listening');
  process.env.PIPELINE_BASE_URL = 'http://127.0.0.1:' + backend.address().port;
  const proxy = createServer(createHandler({})).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const origin = 'http://127.0.0.1:' + proxy.address().port;
  t.after(async () => {
    await backend.stopCreativeWork();
    await Promise.all([stop(proxy), stop(backend)]);
    if (previous === undefined) delete process.env.PIPELINE_BASE_URL;
    else process.env.PIPELINE_BASE_URL = previous;
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function api(route, method = 'GET', body, code = 200) {
    const res = await fetch(origin + '/douyin-pipeline/api' + route, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Origin: origin, 'X-Douyin-Request': process.env.WORKBENCH_WRITE_TOKEN || 'workbench', 'Content-Type': 'application/json' },
    });
    const data = await res.json();
    assert.equal(res.status, code, `${method} ${route} ${data.message || ''}`);
    return data;
  }
  return { api };
}

test('模板、字幕、归档与任务接口通过实际 DSH 代理端到端可用', integration, async t => {
  const { api } = await fixture(t, {
    creator: { providers: { image: { provider: 'mock' } } },
  });
  const { brand } = await api('/creator/brand', 'POST', {
    revision: 0, name: '山栖', product: '折叠桌', audience: '露营新手', avoid: ['全网第一'], styleId: 'warm', styleNote: '暖色调',
  });
  assert.equal(brand.styleId, 'warm');
  const { project } = await api('/creator/projects', 'POST', {
    title: '折叠桌怎么选？', source: { kind: 'manual', label: '自拟选题' },
  }, 201);
  const draft = {
    revision: project.revision, title: project.title, shots: project.shots,
    audioId: null, voiceId: null, sfxId: null, bgmVolume: 0.4, subtitleStyle: 'classic',
  };
  const saved = (await api('/creator/projects/' + project.id, 'PATCH', draft)).project;
  assert.equal(saved.subtitleStyle, 'classic');
  assert.equal(saved.bgmVolume, 0.4);

  // 模板：保存 → 列表 → 使用 → 删除
  const { template } = await api('/creator/templates', 'POST', {
    projectId: project.id, revision: saved.revision, name: '选购三问', description: '结构', tags: ['选购'],
  }, 201);
  assert.equal(template.name, '选购三问');
  const { templates } = await api('/creator/templates');
  assert.equal(templates.length, 1);
  assert.equal(templates[0].shotCount, saved.shots.length);
  const used = (await api('/creator/templates/' + template.id + '/use', 'POST', { title: '模板新建' }, 201)).project;
  assert.equal(used.title, '模板新建');
  assert.equal(used.source.kind, 'template');
  assert.equal(used.subtitleStyle, 'classic');
  await api('/creator/templates/' + template.id, 'DELETE');

  // 字幕导出 & 项目归档（不含素材）导入
  const subtitles = await api('/creator/projects/' + project.id + '/subtitles');
  assert.match(subtitles.text, /\[Scripts\]|\[Script Info\]/);
  const archive = await api('/creator/projects/' + project.id + '/archive?assets=0');
  assert.equal(archive.assetsIncluded, false);
  const imported = (await api('/creator/archives/import', 'POST', { base64: archive.base64, name: '归档测试' }, 201)).project;
  assert.equal(imported.source.kind, 'archive');
  assert.equal(imported.title, project.title);

  // Provider 状态与生图任务（mock）
  const { image } = await api('/creator/providers');
  assert.equal(image.available, true);
  assert.equal(image.provider, 'mock');
  const invalid = await api('/creator/projects/' + project.id + '/generate', 'POST', {
    revision: saved.revision, shotIndex: 0, prompt: '桌面特写', confirm: { cost: true, rights: false },
  }, 409);
  assert.equal(invalid.error, 'generation_confirmation_required');
  const { job } = await api('/creator/projects/' + project.id + '/generate', 'POST', {
    revision: saved.revision, shotIndex: 0, prompt: '桌面特写', confirm: { cost: true, rights: true },
  }, 202);
  assert.equal(job.kind, 'image');
  let current = job;
  for (let i = 0; i < 100 && ['queued', 'running'].includes(current.status); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    current = (await api('/creator/jobs/' + job.id)).job;
  }
  assert.equal(current.status, 'completed', current.error);
  assert.match(current.result.materialId, /^[a-f0-9-]{36}$/);
  // 取消已完成任务保持幂等
  assert.equal((await api('/creator/jobs/' + job.id + '/cancel', 'POST', {})).job.status, 'completed');

  // 合成任务：202 返回 job，轮询至完成，成片可读
  const layer = picture();
  const { project: rendering, job: renderJob } = await api('/creator/projects/' + project.id + '/render', 'POST', {
    revision: saved.revision,
    layers: saved.shots.map(() => layer),
    subtitleLayers: saved.shots.map(() => layer),
  }, 202);
  assert.equal(renderJob.kind, 'render');
  assert.equal(rendering.output.status, 'queued');
  let render = renderJob;
  for (let i = 0; i < 200 && ['queued', 'running'].includes(render.status); i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    render = (await api('/creator/jobs/' + renderJob.id)).job;
  }
  assert.equal(render.status, 'completed', render.error);
  const finalProject = (await api('/creator/projects/' + project.id)).project;
  assert.equal(finalProject.output.status, 'completed');
  assert.equal(finalProject.output.jobId, renderJob.id);
  assert.equal(finalProject.output.revision, saved.revision);
});
