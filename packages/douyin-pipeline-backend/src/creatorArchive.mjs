// 轻量 ZIP 读写：只依赖 node:zlib，用于 .creator.zip 项目归档的导入导出。
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const MAX_ENTRIES = 128;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 48 * 1024 * 1024;

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const day = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, day };
}

function safeName(name) {
  if (typeof name !== 'string' || !name || name.length > 180 || name.includes('\\') || name.startsWith('/')
    || name.split('/').some(part => !part || part === '.' || part === '..') || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new Error('归档条目名称无效。');
  }
  return name;
}

export function createZip(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > MAX_ENTRIES) throw new Error('归档条目数量无效。');
  const { time, day } = dosDateTime();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = safeName(entry.name);
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    if (data.length > MAX_ENTRY_BYTES) throw Object.assign(new Error('归档单个文件过大。'), { code: 'archive_too_large' });
    const compressed = deflateRawSync(data);
    const method = compressed.length < data.length ? 8 : 0;
    const body = method === 8 ? compressed : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBytes, body);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(CENTRAL, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x0800, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt16LE(time, 12);
    record.writeUInt16LE(day, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(body.length, 20);
    record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(nameBytes.length, 28);
    record.writeUInt16LE(0, 30);
    record.writeUInt16LE(0, 32);
    record.writeUInt16LE(0, 34);
    record.writeUInt16LE(0, 36);
    record.writeUInt32LE(0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, nameBytes);
    offset += local.length + nameBytes.length + body.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, ...central, end]);
}

export function readZip(buffer, { maxEntries = MAX_ENTRIES, maxTotalBytes = MAX_TOTAL_BYTES, maxEntryBytes = MAX_ENTRY_BYTES } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('归档文件无效。');
  const min = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === END) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('归档文件无效。');
  const count = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (count < 1 || count > maxEntries || cdOffset + cdSize > eocd) throw new Error('归档目录无效。');
  const result = new Map();
  let cursor = cdOffset;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL) throw new Error('归档目录无效。');
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compSize = buffer.readUInt32LE(cursor + 20);
    const uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen > buffer.length) throw new Error('归档目录无效。');
    const name = safeName(buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen));
    if (result.has(name)) throw new Error('归档条目重复。');
    if (uncompSize > maxEntryBytes || total + uncompSize > maxTotalBytes) {
      throw Object.assign(new Error('归档解压后体积超出限制。'), { code: 'archive_too_large' });
    }
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL) throw new Error('归档条目无效。');
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > buffer.length) throw new Error('归档条目无效。');
    const body = buffer.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(body);
    else if (method === 8) data = inflateRawSync(body, { maxOutputLength: maxEntryBytes });
    else throw new Error('归档压缩方式不受支持。');
    if (data.length !== uncompSize || crc32(data) !== crc) throw new Error('归档校验失败。');
    total += data.length;
    result.set(name, data);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return result;
}
