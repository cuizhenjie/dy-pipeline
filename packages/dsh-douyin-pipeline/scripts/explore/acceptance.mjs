import {createServer} from 'node:http';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
const desktop = process.argv.includes('--desktop');
const collectorSource = process.argv[2] || process.env.PIPELINE_DDR_HOME;
if (!collectorSource) throw new Error('请提供已安装项目依赖的采集助手源码目录。');
const { chromium } = await import(pathToFileURL(path.resolve(collectorSource, 'node_modules/playwright-core/index.mjs')));
const { createHandler } = await import('../../lib/index.js');
const calls=[], errors=[], external=[];
let signed=true, imagePost=false, failArchive=true;
let heldRead;
function holdNextRead() {
  const received = Promise.withResolvers();
  const response = Promise.withResolvers();
  heldRead = { received, response };
  return { received: received.promise, finish: response.resolve };
}
const prepared = new Map(), archived = [], files = new Map(), readFiles = [];
const result = obj=>({status:200,text:JSON.stringify(obj)});
const id='7722222222222222222';
const author={id:'SEC_UID_TESTABC',name:'测试作者',handle:'testaccount',bio:'测试账号',avatar:null,url:'https://www.douyin.com/user/SEC_UID_TESTABC',followers:4,following:1,likes:3,posts:1,followed:false};
const video={id:'explore:'+id,videoId:id,url:'https://www.douyin.com/video/'+id,title:'搜索结果示例',author:'测试作者',images:[],authorProfile:author,stats:{diggCount:3},capturedAt:null};
const handler=createHandler({requestRaw:async(_method, route)=>{
  const key=route.split('/')[2], bytes=Buffer.from(files.get(key));
  readFiles.push(key);
  return {status:200,contentType:'application/octet-stream',contentLength:bytes.length,stream:Readable.from([bytes])};
},requestUpstream:async(method,p,body)=>{
 if(p==='/douyin/session/logout')signed=false;
 if(p.startsWith('/douyin/session'))return result({state:signed?'connected':'disconnected',signedOut:!signed,accountId:signed?'local1':undefined,name:signed?'本机测试账号':''});
 if(p==='/explore/request'){
  calls.push(body);const v=body.values||{};
  if(body.route==='/v1/explore/read' && heldRead) {
    const gate = heldRead;
    heldRead = null;
    gate.received.resolve(v);
    return gate.response.promise;
  }
  if(body.route==='/v1/downloads') {
    const names = imagePost ? ['图集.zip'] : v.mode === 'split' ? ['示例-画面.mp4','示例-音频.m4a'] : [v.mode==='audio' ? '示例.m4a' : '示例.mp4'];
    const job = { id:randomUUID(),status:'complete',mode:v.mode || 'combined',fileName:names[0],fileNames:names,createdAt:new Date().toISOString(),sourceUrl:v.url };
    prepared.set(job.id, job);
    return result({job});
  }
  if(body.route==='/v1/creator/read')return result({results:v.requests.map(()=>({ok:false}))});
  if(body.route==='/v1/explore/read')return result({kind:v.kind,sessionId:'session-'+v.kind,items:v.kind==='users'?[author]:v.kind==='videos'?[video]:[],hasMore:v.kind==='users'&&!v.sessionId,profile:v.kind==='profile'?author:null,video:v.kind==='detail'?(imagePost?{...video,mediaType:'image',images:['data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=']}:video):null});
  return result({ok:true});
 }
 if(p==='/downloads' && method==='POST') {
   if (failArchive) { failArchive=false; return {status:503,text:JSON.stringify({error:'archive_failed',message:'模拟素材归档故障'})}; }
   assert.deepEqual(Object.keys(body),['collectorJobId']);
   const job=prepared.get(body.collectorJobId);
   const downloads=job.fileNames.map(name=>{
     const download_id=randomUUID();
     files.set(download_id,name);
     return {download_id,file_name:name,status:'completed'};
   });
   archived.push(downloads);
   return result({downloads,download:downloads[0]});
 }
 if(p==='/health') return result({ok:true,collector:'ok',apiVersion:5,queue:{},collectorDetail:{healthy:true},filters:{},limits:{}});
 if(p==='/settings')return result({llm:{enabled:false}});
 return result({items:[],works:[],total:0,jobs:[],keywords:[],accounts:[]});
}});
const server=createServer(handler);server.listen(0,'127.0.0.1');await once(server,'listening');
let browser;
try{
 browser=await chromium.launch({channel:'chrome', headless:true, ...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {})});
 const page=await browser.newPage({viewport:{width:1440,height:900}});page.setDefaultTimeout(7000);
 if (desktop) await page.addInitScript(() => {
   const native = window.officialFixture = { reads: [], cancelled: [], pending: new Map() };
   window.dshDesktop = {
     workbenchWriteToken: async () => 'workbench',
     officialDouyinSearch: (query, requestId) => {
       native.reads.push({query, requestId});
       return new Promise(resolve => native.pending.set(requestId, value => resolve({query, ...value})));
     },
     cancelOfficialDouyinSearch: async requestId => { native.cancelled.push(requestId); },
   };
 });
 page.on('pageerror',e=>errors.push(e.message));
 page.on('console',e=>{if(e.type()==='error' && !e.text().includes('503'))console.warn('console:',e.text().slice(0,180));});
 await page.route('**/*',r=>{const u=new URL(r.request().url());if(u.hostname!=='127.0.0.1'){external.push(u.hostname);return r.abort()}return r.continue()});
 const base='http://127.0.0.1:'+server.address().port+'/douyin-pipeline/';
 await page.goto(base+'#works');
 const frame=page.frameLocator('#explore-panel iframe');
 await frame.getByRole('tab',{name:'搜索用户'}).waitFor();
 await frame.getByText('本地会话已连接').waitFor({state:'attached'});
 const search=frame.getByRole('button',{name:'搜索',exact:true});
 const input=frame.getByRole('textbox').first();
 await input.fill('测试');await search.click();
 await frame.getByText('测试作者',{exact:true}).first().waitFor();
 const authorCard = frame.getByRole('button', {name:'查看用户：测试作者'});
 const failureMessage = '模拟采集器拒绝本次读取';
 const failure = {status:409, text:JSON.stringify({error:'fixture_search_failure', message:failureMessage})};
 const failureBanner = frame.getByText(failureMessage, {exact:true});
 const hotRequests = () => calls.filter(call => call.route === '/v1/creator/read').length;
 const initialHotRequests = hotRequests();
 const more = frame.getByRole('button', {name:'加载更多', exact:true});
 const failedPage = holdNextRead();
 await more.click();
 assert.ok((await failedPage.received).sessionId);
 failedPage.finish(failure);
 await failureBanner.waitFor();
 assert.equal(await authorCard.count(),1);
 await more.waitFor();

 // Submitting a typed link, a keyword or the same keyword again starts a fresh search.
 for (const term of ['https://www.douyin.com/video/'+id, '第二个关键词', '测试']) {
   const gate = holdNextRead();
   const oldCloses = calls.filter(call=>call.route==='/v1/explore/close').length;
   await input.fill(term);
   await search.click();
   const submitted = await gate.received;
   assert.equal(submitted.id || submitted.query,term.startsWith('https:') ? id : term);
   await authorCard.waitFor({state:'detached'});
   gate.finish(failure);
   await failureBanner.waitFor();
   assert.equal(await authorCard.count(),0);
   assert.equal(await frame.getByText('“测试”的用户',{exact:true}).count(),0);
   assert.equal(hotRequests(),initialHotRequests);
   assert.ok(calls.filter(call=>call.route==='/v1/explore/close').length>oldCloses);
   await input.fill('测试');await search.click();await authorCard.waitFor();
 }
 const canceled = holdNextRead();
 await input.fill('取消的搜索');await search.click();
 await canceled.received;
 await frame.getByRole('button', {name:'取消读取'}).click();
 await frame.getByText('已取消读取，可以重新搜索。', {exact:true}).waitFor();
 assert.equal(await authorCard.count(),0);
 assert.equal(hotRequests(),initialHotRequests);
 await input.fill('测试');await search.click();await authorCard.waitFor();
 canceled.finish(failure);
 assert.equal(await failureBanner.count(),0);

 await page.clock.install();
 const timedOut = holdNextRead();
 await input.fill('超时的搜索');await search.click();await timedOut.received;
 await page.clock.fastForward(50_050);
 await frame.getByText('读取超时，已停止等待，请稍后重试。', {exact:true}).waitFor();
 assert.equal(await authorCard.count(),0);
 assert.equal(hotRequests(),initialHotRequests);
 await input.fill('测试');await search.click();await authorCard.waitFor();
 timedOut.finish(result({kind:'users', sessionId:'timed-out-session', items:[{...author, name:'过时的用户'}]}));
 assert.equal(await frame.getByRole('button', {name:'查看用户：过时的用户'}).count(),0);
 await frame.getByText(/加载更多/).click();
 await page.waitForFunction(()=>Boolean(document.querySelector('#explore-panel iframe')));
 await frame.getByRole('tab',{name:'搜索内容'}).click();
 const initialOfficial = frame.getByRole('button',{name:'从抖音网页读取'});
 for (const invalid of ['', 'https://www.douyin.com/video/1234567890123456789', '1234567890123456789', '..']) {
   await input.fill(invalid);
   assert.equal(await initialOfficial.count(),0);
 }
 const upstreamBeforeDirect = calls.filter(call => call.route === '/v1/explore/read').length;
 await input.fill('  露营  ');
 let nativeBaseline=0;
 if (desktop) {
   await initialOfficial.waitFor();
   assert.equal(await page.evaluate(() => window.officialFixture.reads.length),0);
   await initialOfficial.click();
   const directCalls = await page.evaluate(() => {
     const state=window.officialFixture;
     const {requestId,query}=state.reads[0];
     state.pending.get(requestId)({status:'ok',items:[{id:'234567',title:'营地晨光',topics:['露营'],url:'https://www.douyin.com/video/234567'}]});
     return {count:state.reads.length,query};
   });
   assert.deepEqual(directCalls,{count:1,query:'露营'});
   await frame.getByRole('link',{name:'营地晨光'}).waitFor();
   await input.fill('星空');
   assert.equal(await frame.getByRole('link',{name:'营地晨光'}).count(),0);
   await initialOfficial.click();
   await input.fill('新搜索词');
   await page.waitForFunction(() => window.officialFixture.cancelled.includes(window.officialFixture.reads[1].requestId));
   await page.evaluate(() => {
     const state=window.officialFixture;
     state.pending.get(state.reads[1].requestId)({status:'ok',items:[{id:'234568',title:'星空的旧结果',topics:[],url:'https://www.douyin.com/video/234568'}]});
   });
   assert.equal(await frame.getByRole('link',{name:'星空的旧结果'}).count(),0);
   nativeBaseline=2;
 } else assert.equal(await initialOfficial.count(),0);
 assert.equal(calls.filter(call => call.route === '/v1/explore/read').length, upstreamBeforeDirect);
 for (const sourceCount of [0, 7]) {
   const readCount = () => calls.filter(call => call.route === '/v1/explore/read').length;
   const before = readCount();
   const empty = holdNextRead();
   await input.fill('露营');await search.click();await empty.received;
   empty.finish(result({kind:'videos', sessionId:'empty-session', items:[], hasMore:true, relevance:{sourceCount, keptCount:0}}));
   const label = sourceCount ? '已读取的 7 条作品均未匹配关键词' : '没有找到相关结果';
   await frame.getByText(label,{exact:true}).waitFor();
   await more.waitFor();
   assert.equal(readCount(),before+1);
   if (!sourceCount) {
     assert.equal(await frame.getByRole('button',{name:'从抖音网页读取'}).count(),0);
     assert.equal(await frame.getByRole('link',{name:'在抖音查看'}).count(),0);
   }
 }
 const official = frame.getByRole('button', {name:'从抖音网页读取'});
 const openOfficial = frame.getByRole('link', {name:'在抖音查看'});
 if (desktop) {
   assert.equal(await openOfficial.count(),0);
   assert.equal(await page.evaluate(() => window.officialFixture.reads.length),nativeBaseline);
   const complete = (index, value) => page.evaluate(({index,value}) => {
     const fixture = window.officialFixture;
     const call = fixture.reads[index];
     if (!call || call.query !== '露营') throw Error('unexpected official page request');
     fixture.pending.get(call.requestId)(value);
   }, {index:nativeBaseline+index,value});
   await official.click();
   await frame.getByRole('button',{name:'取消网页读取'}).click();
   await frame.getByText('已取消从抖音网页读取。',{exact:true}).waitFor();
   assert.equal(await page.evaluate(at => window.officialFixture.cancelled.includes(window.officialFixture.reads[at].requestId),nativeBaseline),true);
   await official.click();
   await complete(0, {status:'ok',items:[]});
   await complete(1, {status:'verification_required',items:[]});
   await frame.getByText('抖音网页要求验证，请按官方页面提示完成验证后再读取。',{exact:true}).waitFor();
   assert.equal(await page.evaluate(() => window.officialFixture.reads.length),nativeBaseline+2);
   await official.click();
   await complete(2, {status:'ok',items:[
     {id:'123456',title:'山间营地',topics:['露营装备'],url:'https://www.douyin.com/note/123456'},
     {id:'123457',title:'拉黑好友的操作',topics:['使用教程'],url:'https://www.douyin.com/video/123457'},
   ]});
   await frame.getByText('抖音网页读取 2 条作品，匹配 1 条',{exact:true}).waitFor();
   const found = frame.getByRole('link',{name:'山间营地',exact:true});
   assert.equal(await found.getAttribute('href'),'https://www.douyin.com/note/123456');
   await frame.getByText('#露营装备',{exact:true}).waitFor();
   assert.equal(await frame.getByText('拉黑好友的操作',{exact:true}).count(),0);
 } else {
   assert.equal(await official.count(),0);
   assert.equal(await openOfficial.getAttribute('href'),'https://www.douyin.com/search/'+encodeURIComponent('露营')+'?type=video');
 }
 const nextSnapshot = holdNextRead();
 await more.click();
 assert.equal((await nextSnapshot.received).sessionId,'empty-session');
 nextSnapshot.finish(result({kind:'videos', sessionId:'empty-session', items:[video], hasMore:false, relevance:{sourceCount:10, keptCount:1}}));
 await frame.getByRole('button',{name:'查看作品：搜索结果示例'}).waitFor();
 assert.equal(await frame.getByText('已读取的 7 条作品均未匹配关键词',{exact:true}).count(),0);
 assert.equal(await frame.getByRole('link',{name:'山间营地',exact:true}).count(),0);
 await input.fill('测试内容');await search.click();
 await frame.getByText('搜索结果示例',{exact:true}).first().click();
 await frame.getByText('作品详情',{exact:true}).first().waitFor();
 const firstDownload = frame.getByRole('button',{name:'下载视频',exact:true});
 await firstDownload.click();
 await frame.getByRole('button',{name:'取消',exact:true}).click();
 assert.equal(prepared.size,0);
 await firstDownload.click();
 await frame.getByLabel('下载清晰度').selectOption('720p');
 await frame.getByLabel('下载方式').selectOption('split');
 await frame.getByRole('button',{name:'开始下载'}).click();
 await frame.getByRole('button',{name:'下载失败，重试'}).waitFor();
 assert.equal(prepared.size,1);
 for (const [index,mode] of ['split','audio','video','combined'].entries()) {
   const button = frame.getByRole('button',{name:index ? '已下载，再下载一次' : '下载失败，重试'});
   await button.click();
   await frame.getByLabel('下载清晰度').selectOption('720p');
   await frame.getByLabel('下载方式').selectOption(mode);
   const expectedCount = desktop && mode === 'split' ? 2 : 1;
   const received = [];
   const all = Promise.withResolvers();
   const receive = file => { received.push(file); if (received.length === expectedCount) all.resolve(received); };
   page.on('download', receive);
   await frame.getByRole('button',{name:'开始下载'}).click();
   const outputs = await Promise.race([all.promise, new Promise((_, reject) => {
     const timer = setTimeout(() => reject(new Error('没有收到全部下载文件：' + mode)), 7000);timer.unref();
   })]);
   page.off('download',receive);
   const names=outputs.map(file=>file.suggestedFilename());
   if (desktop && mode === 'split') assert.deepEqual(names,['示例-画面.mp4','示例-音频.m4a']);
   else assert.ok(names[0].endsWith(mode==='split'?'.zip':mode==='audio'?'.m4a':'.mp4'));
   const request=calls.filter(x=>x.route==='/v1/downloads').at(-1);
   assert.equal(request.values.mode || 'combined',mode);
   assert.equal(request.values.quality,'720p');
   assert.equal(prepared.size,index+1);
   assert.equal(archived.at(-1).length,mode==='split'?2:1);
 }
 imagePost=true;
 await frame.getByRole('button',{name:'刷新',exact:true}).click();
 await frame.getByLabel('作品图片 1').first().waitFor({state:'attached'});
 const album = page.waitForEvent('download');
 await frame.getByRole('button',{name:'已下载，再下载一次'}).click();
 assert.equal((await album).suggestedFilename(),'图集.zip');
 assert.equal(prepared.size,5); assert.equal(readFiles.length,6);
 if (process.env.EXPLORE_SCREENSHOT) await page.screenshot({path:process.env.EXPLORE_SCREENSHOT});
 await page.getByRole('link',{name:'采集任务'}).first().click();
 await page.waitForTimeout(300);
 assert.equal(await page.locator('#explore-panel iframe').count(),0);
 await page.getByRole('link',{name:'作品搜索'}).first().click();
 await frame.getByRole('tab',{name:'搜索用户'}).waitFor();
 await page.locator('#douyin-account').click();await page.locator('#douyin-session-action').click();
 await frame.getByText('连接抖音，开始探索').waitFor();assert.equal(await search.getAttribute('aria-disabled'),'true');
 assert.ok(calls.some(x=>x.route==='/v1/explore/read'&&x.values.sessionId));
 assert.ok(calls.some(x=>x.route==='/v1/explore/close'));
 assert.equal(external.length,0);assert.deepEqual(errors,[]);
 console.log('Search failures, pagination failure, repeated submissions, cancellation, timeout, link search, original downloads, navigation cleanup and logout passed. No external requests.');
} catch(error){console.error('browserErrors',errors,'routes',calls.map(x=>[x.route,x.values?.kind]));throw error}
finally{await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
