import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
export const EXCEL_BYTES=2*1024*1024;
const fail=message=>Object.assign(new Error(message),{status:400,code:'invalid_excel'});
export async function parseExcelUpload({filename,contentBase64}, {timeoutMs=10000}={}) {
  if(typeof filename!=='string'||filename.length>180||!/^([^/\\]+)\.xlsx$/i.test(filename))throw fail('仅支持 .xlsx 文件，请将旧版 .xls 另存为 .xlsx');
  if(typeof contentBase64!=='string'||contentBase64.length>4*Math.ceil(EXCEL_BYTES/3)||!/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64))throw fail('Excel上传编码无效或文件超过2MiB');
  const bytes=Buffer.from(contentBase64,'base64');
  if(!bytes.length||bytes.length>EXCEL_BYTES||bytes.toString('base64')!==contentBase64)throw fail('Excel上传编码无效或文件超过2MiB');
  const parsed=await new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./excelWorker.mjs',import.meta.url),{workerData:bytes,resourceLimits:{maxOldGenerationSizeMb:256,maxYoungGenerationSizeMb:32}});
    const timer=setTimeout(()=>{void worker.terminate();reject(fail('Excel解析超时，请缩小文件后重试'));},timeoutMs);
    worker.once('message',msg=>{clearTimeout(timer);void worker.terminate();msg.ok?resolve(msg):reject(fail(msg.message));});
    worker.once('error',()=>{clearTimeout(timer);reject(fail('Excel解析失败，文件可能损坏或超过资源限制'));});
    worker.once('exit',code=>{clearTimeout(timer);if(code!==0)reject(fail('Excel解析进程已停止'));});
  });
  return {kind:'excel',filename,source:{sha256:createHash('sha256').update(bytes).digest('hex')},sheets:parsed.sheets};
}
export function selectExcelSheet(document,{sheet,headerRow}={}) {
  const selected=sheet?document.sheets.find(s=>s.name===sheet):document.sheets.find(s=>s.rows.length>0);
  if(!selected)throw fail('所选工作表不存在');
  // An omitted row selects the first populated row, so leading blank rows and
  // empty cover sheets do not prevent the user from reaching the mapping step.
  headerRow ??= selected.rows[0]?.rowNumber;
  if(!Number.isInteger(headerRow)||headerRow<1||headerRow>50)throw fail('表头行需要1–50的整数');
  const header=selected.rows.find(r=>r.rowNumber===headerRow);
  if(!header)throw fail('表头行为空，请选择有列名的表头行');
  const columns=Array.from({length:selected.columnCount},(_,i)=>{const key=`c${i+1}`,c=header.cells[key];return {key,label:c?.kind==='text'?c.value:`第${i+1}列`};});
  const rawRows=selected.rows.filter(r=>r.rowNumber>headerRow);
  if(rawRows.length>1000)throw fail('一次最多导入1000行，请拆分工作表');
  return {...document,sheet:selected.name,headerRow,columns,rawRows};
}
