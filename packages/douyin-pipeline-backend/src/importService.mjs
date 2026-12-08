import { randomUUID } from 'node:crypto';
import { parseExcelUpload, selectExcelSheet } from './excelImport.mjs';
import { parseWorkLinks } from './linkParser.mjs';
const TTL=30*60_000;
const fail=(message,status=400,code='invalid_import')=>Object.assign(new Error(message),{status,code});
const nonempty=c=>c&&c.value!=null&&String(c.value).trim()!=='';
export function suggestMapping(columns,rows) {
  const compact=s=>String(s).toLowerCase().replace(/[\s_－-]/g,'');
  const id=columns.find(c=>['作品id','视频id','awemeid','workid'].includes(compact(c.label)));
  const url=columns.find(c=>['作品链接','分享链接','抖音链接','视频链接','链接','workurl','url'].includes(compact(c.label)))
    ?? columns.find(c=>rows.slice(0,20).some(r=>/https?:\/\//.test(String(r.cells[c.key]?.hyperlink??r.cells[c.key]?.value??''))));
  return {...(id?{workId:id.key}:{}),...(url?{workUrl:url.key}:{})};
}
export async function normalizeImportRows(rawRows,columns,mapping,{fetchImpl=fetch,now=()=>Date.now(),budgetMs=35000}={}) {
  if(rawRows.length>1000)throw fail('一次最多导入1000行，请按视图或文件拆分');
  const keys=new Set(columns.map(c=>c.key));
  if(!mapping||typeof mapping!=='object'||Array.isArray(mapping)||Object.keys(mapping).some(k=>!['workId','workUrl'].includes(k)))throw fail('字段映射无效');
  for(const value of Object.values(mapping))if(value!==''&&(typeof value!=='string'||!keys.has(value)))throw fail('映射列不存在');
  if(mapping.workId&&mapping.workId===mapping.workUrl)throw fail('作品ID与分享链接不能映射到同一列');
  const output=new Array(rawRows.length),cache=new Map(),deadline=now()+budgetMs;let cursor=0;
  const resolve=async value=>{
    if(!cache.has(value))cache.set(value,parseWorkLinks([value],{fetchImpl,beforeRequest:()=>{if(now()>deadline)throw Error('本轮链接解析时间预算已用尽，请分批重试');}}).then(x=>{const entry=x.entries[0];if(!entry?.id)throw Error(entry?.reason??'链接解析失败');return entry.id;}));
    return cache.get(value);
  };
  async function worker() {while(cursor<rawRows.length) {const i=cursor++,row=rawRows[i];try {
    const idCell=row.cells[mapping.workId],urlCell=row.cells[mapping.workUrl];
    for(const c of [idCell,urlCell])if(c&&['formula','error','date'].includes(c.kind))throw Error('映射列含公式、错误或日期，需改为原始文本或链接');
    let id=null,linked=null;
    if(nonempty(idCell)) {
      if(idCell.kind!=='text'||typeof idCell.value!=='string')throw Error('作品ID必须为文本；Excel数字可能已丢失长ID精度，请使用完整链接或重新提供文本ID');
      id=idCell.value.trim();if(!/^\d{5,30}$/.test(id))throw Error('作品ID应为5–30位数字文本，不支持科学计数法');
    }
    if(nonempty(urlCell)||urlCell?.hyperlink) {
      const link=urlCell.hyperlink??urlCell.value;
      if(typeof link!=='string'||link.length>4096)throw Error('分享链接需要有效文本');
      linked=await resolve(link);
    }
    if(id&&linked&&id!==linked)throw Error('作品ID与分享链接指向不同作品，请核对源行');
    const workId=id??linked;if(!workId)throw Error('未找到作品ID或分享链接，请选择正确的映射列');
    output[i]={rowNumber:row.rowNumber,...(row.recordId?{recordId:row.recordId}:{}),workId,url:`https://www.douyin.com/video/${workId}`,status:'valid'};
  }catch(error){output[i]={rowNumber:row.rowNumber,...(row.recordId?{recordId:row.recordId}:{}),status:'invalid',reason:error.message};}}}
  await Promise.all(Array.from({length:Math.min(4,rawRows.length)},worker));
  const seen=new Map();for(const row of output)if(row.workId){if(seen.has(row.workId)){row.status='duplicate';row.duplicateOf=seen.get(row.workId);row.reason='同一作品只提交一次采集，来源行保留';}else seen.set(row.workId,row.rowNumber);}
  return {rows:output,counts:{total:output.length,valid:output.filter(r=>r.status==='valid').length,invalid:output.filter(r=>r.status==='invalid').length,duplicates:output.filter(r=>r.status==='duplicate').length,uniqueWorks:seen.size}};
}
export class ImportService {
  constructor({db,runner,bitable,fetchImpl=fetch,now=()=>Date.now()}) {
    Object.assign(this,{db,runner,bitable,fetchImpl,now});
    db.db.exec(`CREATE TABLE IF NOT EXISTS import_batches(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,payload TEXT NOT NULL,artifact TEXT NOT NULL,job_id TEXT REFERENCES collect_jobs(job_id));`);
  }
  async #save(artifact,options={}) {
    const document=artifact.kind==='excel'?selectExcelSheet(artifact,options):artifact;
    const mapping=options.mapping??suggestMapping(document.columns,document.rawRows);
    const normalized=await normalizeImportRows(document.rawRows,document.columns,mapping,{fetchImpl:this.fetchImpl,now:this.now});
    const createdAt=new Date(this.now()).toISOString(),expiresAt=new Date(this.now()+TTL).toISOString();
    const preview={id:randomUUID(),kind:artifact.kind,filename:artifact.filename,status:'preview',createdAt,expiresAt,source:artifact.source,columns:document.columns,mapping,...normalized,
      ...(artifact.kind==='excel'?{sheets:artifact.sheets.map(s=>s.name),sheet:document.sheet,headerRow:document.headerRow}:{})};
    this.db.db.prepare('INSERT INTO import_batches VALUES(?,?,?,?,?,NULL)').run(preview.id,createdAt,expiresAt,JSON.stringify(preview),JSON.stringify(artifact));
    return preview;
  }
  excel(body){return parseExcelUpload(body).then(artifact=>this.#save(artifact,body));}
  async bitablePreview(body){const artifact=await this.bitable.readSource(body);return this.#save(artifact,body);}
  #stored(id){const row=this.db.db.prepare('SELECT * FROM import_batches WHERE id=?').get(id);if(!row)throw fail('导入预览不存在',404,'import_not_found');return row;}
  #alive(row){if(Date.parse(row.expires_at)<=this.now())throw fail('预览已过期，请重新读取文件或表格',410,'preview_expired');}
  async remap(id,options){const row=this.#stored(id);const old=JSON.parse(row.payload);if(old.jobDeleted)throw fail('关联任务已删除，请显式重新导入',409,'import_job_deleted');this.#alive(row);return this.#save(JSON.parse(row.artifact),{sheet:old.sheet,headerRow:old.headerRow,...options});}
  get(id){const row=this.#stored(id),preview=JSON.parse(row.payload);if(preview.jobDeleted){delete preview.jobId;delete preview.jobStatus;return {...preview,status:'committed'};}return {...preview,...(row.job_id?{status:'committed',jobId:row.job_id,jobStatus:this.db.getJob(row.job_id)?.status}:{})};}
  list(){return this.db.db.prepare('SELECT id FROM import_batches ORDER BY created_at DESC,id DESC LIMIT 50').all().map(({id})=>{const p=this.get(id);const {rows,columns,...brief}=p;return brief;});}
  getWritebackSource(id){const row=this.#stored(id);if(!row.job_id&&!JSON.parse(row.payload).jobDeleted)this.#alive(row);const p=this.get(id);if(p.kind!=='bitable')throw fail('Excel没有原表记录，请选择目标表按作品ID匹配');const artifact=JSON.parse(row.artifact);return {...p,rawRows:artifact.rawRows};}
  commit(id){return this.db.transaction(()=>{
    const row=this.#stored(id);if(JSON.parse(row.payload).jobDeleted)throw fail('关联任务已删除，不能重复提交；需要采集请显式重新导入',409,'import_job_deleted');if(row.job_id)return {id,jobId:row.job_id,queued:true,reused:true};
    this.#alive(row);const preview=JSON.parse(row.payload);const ids=[...new Set(preview.rows.filter(r=>r.status!=='invalid').map(r=>r.workId))];
    if(!ids.length)throw fail('没有有效作品可提交');
    for(const workId of ids)this.db.db.prepare('INSERT OR IGNORE INTO manual_work_sync(work_id) VALUES(?)').run(workId);
    const result=this.runner.startLinkImport(ids);if(!result.jobId)throw Error('采集队列没有返回任务ID');
    this.db.db.prepare('UPDATE import_batches SET job_id=? WHERE id=?').run(result.jobId,id);
    return {id,jobId:result.jobId,queued:true};
  });}
}
