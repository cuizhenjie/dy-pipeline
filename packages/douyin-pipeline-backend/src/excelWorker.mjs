import { parentPort, workerData } from 'node:worker_threads';
import { inflateRawSync } from 'node:zlib';
import ExcelJS from 'exceljs';
const MAX = 20 * 1024 * 1024;
function verifyZip(input) {
  const b = Buffer.from(input);
  const end = b.lastIndexOf(Buffer.from([0x50,0x4b,0x05,0x06]));
  if (end < 0 || end + 22 > b.length || end + 22 + b.readUInt16LE(end + 20) !== b.length) throw Error('无效的 XLSX ZIP 文件');
  const count = b.readUInt16LE(end + 10), size = b.readUInt32LE(end + 12), offset = b.readUInt32LE(end + 16);
  if (b.readUInt16LE(end+4) || b.readUInt16LE(end+6) || b.readUInt16LE(end+8)!==count || !count || count>1000 || offset+size!==end) throw Error('不支持多卷、ZIP64或过多ZIP条目的工作簿');
  let pos=offset, total=0;const names=new Set();
  for(let i=0;i<count;i++) {
    if(pos+46>end || b.readUInt32LE(pos)!==0x02014b50) throw Error('工作簿目录损坏');
    const flags=b.readUInt16LE(pos+8), method=b.readUInt16LE(pos+10), compressed=b.readUInt32LE(pos+20), expanded=b.readUInt32LE(pos+24), nl=b.readUInt16LE(pos+28), el=b.readUInt16LE(pos+30), cl=b.readUInt16LE(pos+32), local=b.readUInt32LE(pos+42);
    const name=b.subarray(pos+46,pos+46+nl).toString('utf8');
    if(pos+46+nl+el+cl>end || flags&1 || ![0,8].includes(method) || expanded>MAX || names.has(name) || /(^\/|\\|(^|\/)\.\.(\/|$)|vbaProject\.bin)/i.test(name)) throw Error('工作簿包含不支持或不安全的ZIP条目');
    names.add(name);
    if(local+30>offset || b.readUInt32LE(local)!==0x04034b50 || b.readUInt16LE(local+8)!==method || b.readUInt16LE(local+6)&1) throw Error('工作簿条目损坏');
    const start=local+30+b.readUInt16LE(local+26)+b.readUInt16LE(local+28);
    if(start+compressed>offset) throw Error('工作簿条目范围异常');
    const bytes=method===0?b.subarray(start,start+compressed):inflateRawSync(b.subarray(start,start+compressed),{maxOutputLength:MAX-total+1});
    if(bytes.length!==expanded || (total+=bytes.length)>MAX) throw Error('工作簿解压后超过20MiB');
    pos+=46+nl+el+cl;
  }
  if(pos!==end || !names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) throw Error('文件不是有效的 XLSX 工作簿');
  return b;
}
try {
  const data=verifyZip(workerData);
  const book=new ExcelJS.Workbook();await book.xlsx.load(data);
  if(!book.worksheets.length || book.worksheets.length>20) throw Error('工作簿需要1–20个工作表');
  let totalText=0, scanned=0;
  const text=value=>{const s=String(value??'');totalText+=s.length;if(s.length>4096||totalText>2*1024*1024)throw Error('单元格文字或总文本超过导入限制');return s;};
  const cellValue=value=>{
    if(value==null)return {kind:'empty',value:null};
    if(typeof value==='number')return {kind:'number',value};
    if(typeof value==='string')return {kind:'text',value:text(value)};
    if(value instanceof Date)return {kind:'date',value:value.toISOString()};
    if(typeof value==='object') {
      if(value.formula!==undefined||value.sharedFormula!==undefined)return {kind:'formula',value:text(value.formula??value.sharedFormula)};
      if(value.hyperlink)return {kind:'link',value:text(value.text),hyperlink:text(value.hyperlink)};
      if(value.richText)return {kind:'text',value:text(value.richText.map(x=>x.text??'').join(''))};
      if(value.error)return {kind:'error',value:text(value.error)};
    }
    return {kind:'text',value:text(value)};
  };
  const sheets=book.worksheets.map(sheet=>{
    if(sheet.rowCount>1050 || sheet.columnCount>50 || (scanned+=sheet.rowCount)>5000)throw Error('工作表最多1050物理行/50列，整本最多5000物理行；请删除多余格式和空白范围后重试');
    const rows=[];
    sheet.eachRow({includeEmpty:false},row=>{const cells={};row.eachCell({includeEmpty:false},(cell,n)=>{cells[`c${n}`]=cellValue(cell.value)});rows.push({rowNumber:row.number,cells});});
    return {name:sheet.name,rows,columnCount:sheet.columnCount};
  });
  parentPort.postMessage({ok:true,sheets});
} catch(error) {parentPort.postMessage({ok:false,message:error.message});}
