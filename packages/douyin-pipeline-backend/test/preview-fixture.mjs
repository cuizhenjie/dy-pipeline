// Explicitly isolated browser acceptance fixture. Never uses config.json, DDR or real data.
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { openDb } from '../src/db.mjs';
import { Runner } from '../src/runner.mjs';
import { startServer } from '../src/server.mjs';
import { createReport } from '../src/reports.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'douyin-preview-'));
const db = openDb(dir);
const sample = id => ({ videoId: id, id: `explore:${id}`, url: `https://www.douyin.com/video/${id}`,
  title: `隔离验收样本 ${id} · 仅用于界面与业务链路测试`,
  authorProfile: { id: 'fixture-author', name: '验收样本账号', handle: 'fixture_only' },
  publishedAt: new Date(Date.now() - 86400000).toISOString(), stats: { diggCount: 86, commentCount: 12, collectCount: 5 } });
const collector = {
  health: async () => ({ fixture: true }),
  searchVideos: async () => ({ items: [sample('12345001'), sample('12345002')], flags: ['fixture_data'], truncated: false }),
  getDetail: async id => sample(id),
  collectComments: async id => ({ comments: [{ id: `c-${id}`, text: '隔离验收评论，不是真实用户留言。', publishedAt: new Date().toISOString(), replies: 1, author: { id: 'fixture-commenter' } }], flags: [], sessionId: 'fixture' }),
  collectReplies: async (_session, id, parentId) => ({ replies: [{ id: `r-${id}`, parentId, text: '隔离验收回复', publishedAt: new Date().toISOString() }], flags: [] }),
  closeSession: async () => ({}),
};
const config = { dataDir: dir, filters: { publishedWithinDays: 15, minDiggCount: 50 }, collector: { maxWorksPerKeyword: 30, maxCommentsWithReplies: 50 }, server: { port: 0, apiToken: 'fixture-only-preview' } };
const runner = new Runner({ db, collector, config });
db.insertKeyword('验收样本·面提');
await runner.runKeywordSearch('验收样本·面提');
await runner.runLinkImport(['https://www.douyin.com/video/12345001']);
createReport(db, {}, '隔离验收样本｜不含真实业务数据');
const pipeline = startServer({ db, runner, config, bitableSync: { enabled: () => false } });
await once(pipeline, 'listening');
process.env.PIPELINE_BASE_URL = `http://127.0.0.1:${pipeline.address().port}`;
process.env.PIPELINE_API_TOKEN = 'fixture-only-preview';
const { createHandler } = await import('../dsh-douyin-pipeline/lib/index.js');
const host = createServer(createHandler());
host.listen(0, '127.0.0.1');
await once(host, 'listening');
console.log(JSON.stringify({ fixture: true, url: `http://127.0.0.1:${host.address().port}/douyin-pipeline/` }));
function stop() {
  host.close(); host.closeAllConnections(); pipeline.close(); pipeline.closeAllConnections(); db.close(); rmSync(dir, { recursive: true, force: true }); process.exit(0);
}
process.on('SIGTERM', stop); process.on('SIGINT', stop);
