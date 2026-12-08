import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { parseExcelUpload, selectExcelSheet } from '../src/excelImport.mjs';

test('blank cover sheet and leading blank rows still reach mapping with exact IDs', async () => {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('空白封面');
  const sheet = book.addWorksheet('作品');
  sheet.getRow(2).values = ['作品ID', '分享链接'];
  sheet.getRow(3).values = ['7312345678901234567', 'https://www.douyin.com/video/7312345678901234567'];
  const document = await parseExcelUpload({filename: 'blank-first.xlsx', contentBase64: Buffer.from(await book.xlsx.writeBuffer()).toString('base64')});
  const selected = selectExcelSheet(document);
  assert.equal(selected.sheet, '作品');
  assert.equal(selected.headerRow, 2);
  assert.equal(selected.rawRows[0].cells.c1.value, '7312345678901234567');
  assert.throws(() => selectExcelSheet(document, {sheet:'作品', headerRow:1}), {code:'invalid_excel'});
});
