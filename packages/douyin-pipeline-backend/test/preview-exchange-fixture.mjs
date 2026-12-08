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
import { BitableExchange } from '../src/bitableExchange.mjs';
import { ImportService } from '../src/importService.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'douyin-preview-'));
const db = openDb(dir);
const sample = id => ({ videoId: id, id: `explore:${id}`, url: `https://www.douyin.com/video/${id}`,
  title: `隔离验收样本 ${id} · 仅用于界面与业务链路测试`,
  authorProfile: { id: 'fixture-author', name: '验收样本账号', handle: 'fixture_only' },
  publishedAt: new Date(Date.now() - 86400000).toISOString(), stats: { diggCount: 86, commentCount: 12, collectCount: 5, shareCount: 7 } });
let interactiveDelay = false;
const collector = {
  health: async () => ({ fixture: true }),
  searchVideos: async () => ({ items: [sample('12345001'), sample('12345002')], flags: ['fixture_data'], truncated: false }),
  getDetail: async id => { if(interactiveDelay) await new Promise(resolve=>setTimeout(resolve,1200)); return sample(id); },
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
const fields=[['fldSource','分享链接',1],['fldId','作品ID',1],['fldURL','网页链接',15],['fldLike','点赞',2],['fldComment','评论',2],['fldShare','分享数',2],['fldTime','更新时间',5],['fldNote','运营备注',1]].map(([field_id,field_name,type])=>({field_id,field_name,type}));
const rows=[
 {record_id:'recA',fields:{'分享链接':[{text:'仅隔离样本 https://v.douyin.com/fixtureA/'}],'运营备注':[{text:'请保留此列'}]}},
 {record_id:'recB',fields:{'分享链接':[{text:'仅隔离样本 https://v.douyin.com/fixtureA/'}]}},
 {record_id:'recC',fields:{'分享链接':[{text:'https://www.douyin.com/video/12345003'}]}}
];
const clientFactory=()=>({async resolveWiki(){return 'appFixture'},async listTables(){return[{table_id:'tblFixture',name:'隔离分享链接样本'}]},async listFields(){return structuredClone(fields)},async listAllRecords(){return structuredClone(rows)},async batchUpdate(_table,records){for(const record of records){const row=rows.find(r=>r.record_id===record.record_id);for(const [key,value]of Object.entries(record.fields))row.fields[key]=typeof value==='string'?[{text:value}]:value;}return {records};}});
const bitableExchange=new BitableExchange({db,config:{bitable:{manualEnabled:true,appId:'fixture-only',appSecret:'fixture-only'}},clientFactory});
const importService=new ImportService({db,runner,bitable:bitableExchange,fetchImpl:async url=>url==='https://v.douyin.com/fixtureA/'?new Response(null,{status:302,headers:{location:'https://www.douyin.com/video/12345001'}}):new Response(null,{status:404})});
interactiveDelay = true;
const pipeline = startServer({ db, runner, config, bitableSync: { enabled: () => false },bitableExchange,importService });
await once(pipeline, 'listening');
process.env.PIPELINE_BASE_URL = `http://127.0.0.1:${pipeline.address().port}`;
process.env.PIPELINE_API_TOKEN = 'fixture-only-preview';
const { createHandler } = await import('../dsh-douyin-pipeline/lib/index.js');
const host = createServer(createHandler());
host.listen(0, '127.0.0.1');
await once(host, 'listening');
console.log(JSON.stringify({ fixture: true, bitableUrl:'https://example.feishu.cn/base/appFixture?table=tblFixture', url: `http://127.0.0.1:${host.address().port}/douyin-pipeline/` }));
function stop() {
  host.close(); host.closeAllConnections(); pipeline.close(); pipeline.closeAllConnections(); db.close(); rmSync(dir, { recursive: true, force: true }); process.exit(0);
}
process.on('SIGTERM', stop); process.on('SIGINT', stop);
