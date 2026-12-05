import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDb} from '../src/db.mjs';
import {ImportService} from '../src/importService.mjs';

test('committed source rows survive preview TTL for long collection jobs; uncommitted sources expire', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'source-retention-')),db=openDb(dir);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  let now=Date.now();
  const rawRows=[{rowNumber:1,recordId:'recOne',cells:{link:{kind:'text',value:'https://www.douyin.com/video/7312345678901234567'}}}];
  const service=new ImportService({db,now:()=>now,runner:{startLinkImport:()=>({jobId:db.insertJob('link_import','test','queued',{})})},bitable:{readSource:async()=>({kind:'bitable',source:{appToken:'app',tableId:'tbl'},columns:[{key:'link',label:'分享链接'}],rawRows})}});
  const committed=await service.bitablePreview({}),pending=await service.bitablePreview({});
  service.commit(committed.id);
  now+=3600000;
  assert.deepEqual(service.getWritebackSource(committed.id).rawRows,rawRows);
  assert.throws(()=>service.getWritebackSource(pending.id),{code:'preview_expired'});
});
