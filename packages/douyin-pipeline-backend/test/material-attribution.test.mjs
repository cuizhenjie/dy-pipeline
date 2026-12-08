import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db.mjs'
import { DownloadService } from '../src/downloadService.mjs'
import { CollectorClient } from '../src/collector.mjs'
import { materialPage } from '../src/materialLibrary.mjs'

const workId = '7000000001234567890'
const otherWorkId = '7000000001234567891'
const sourceUrl = `https://www.douyin.com/video/${workId}`
const stamp = '2026-12-07T00:00:00.000Z'

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'material-attribution-'))
  const db = openDb(dataDir)
  let fetches = 0
  const service = new DownloadService({
    db, config: { dataDir },
    fetchImpl: async () => { fetches++; throw new Error('本用例不应触发真实下载') },
  })
  t.after(async () => {
    await service.idle()
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { db, service, dataDir, fetches: () => fetches }
}

function addWork(db, id, caption = '测试作品') {
  db.db.prepare(`INSERT INTO works (aweme_id,url,author_nickname,caption,source,keyword,first_collected_at,last_collected_at)
    VALUES (?,?,?,?,?,?,?,?)`).run(id, `https://www.douyin.com/video/${id}`, '测试作者', caption, 'internal', '测试', stamp, stamp)
}

const allMaterials = (db) => materialPage(db.db, { kind: 'all', status: 'all', limit: 50, offset: 0 })

test('作品下载入队时即按视频建档，素材库立刻归到视频分类并能按作品 ID 搜到', async t => {
  const { db, service } = await fixture(t)
  addWork(db, workId)
  const row = await service.enqueue({ workId })
  assert.equal(row.status, 'queued')
  assert.equal(row.mime_type, 'video/mp4')
  assert.equal(row.file_name, `${workId}-抖音视频.mp4`)
  const videos = materialPage(db.db, { kind: 'video', status: 'all', limit: 50, offset: 0 })
  assert.equal(videos.total, 1)
  assert.equal(videos.items[0].kind, 'video')
  const hit = materialPage(db.db, { kind: 'all', status: 'all', q: workId, limit: 50, offset: 0 })
  assert.equal(hit.total, 1)
  assert.equal(hit.items[0].work_id, workId)
  await service.idle()
})

test('同一作品重复下载只留一条素材记录', async t => {
  const { db, service } = await fixture(t)
  addWork(db, workId)
  const first = await service.enqueue({ workId })
  const second = await service.enqueue({ workId })
  assert.equal(second.download_id, first.download_id)
  await service.idle()
  assert.equal((await allMaterials(db)).total, 1)
  assert.equal(db.latestDownloadByWork(workId).status, 'failed')
})

test('已归入素材库且文件仍在时不再重复下载', async t => {
  const { db, service, dataDir, fetches } = await fixture(t)
  addWork(db, workId)
  const file = path.join(dataDir, 'done.mp4')
  await writeFile(file, 'frames')
  db.insertDownload({ work_id: workId, source_url: sourceUrl, channel: 'auto', status: 'completed',
    file_path: file, file_name: 'done.mp4', mime_type: 'video/mp4', bytes: 5 })
  const row = await service.enqueue({ workId })
  assert.equal(row.status, 'completed')
  assert.equal(row.file_path, file)
  await service.idle()
  assert.equal(fetches(), 0)
  assert.equal((await allMaterials(db)).total, 1)
})

test('上次失败的下载复用同一条记录重排，不新建第二条', async t => {
  const { db, service } = await fixture(t)
  addWork(db, workId)
  const first = await service.enqueue({ workId })
  await service.idle()
  assert.equal(db.latestDownloadByWork(workId).status, 'failed')
  const again = await service.enqueue({ workId })
  assert.equal(again.download_id, first.download_id)
  assert.equal(again.status, 'queued')
  assert.equal(again.error, null)
  assert.equal((await allMaterials(db)).total, 1)
})

test('已归入但本地文件被删掉时复用同一条记录重排', async t => {
  const { db, service, dataDir } = await fixture(t)
  addWork(db, workId)
  const file = path.join(dataDir, 'gone.mp4')
  await writeFile(file, 'frames')
  const created = db.insertDownload({ work_id: workId, source_url: sourceUrl, channel: 'auto', status: 'completed',
    file_path: file, file_name: 'gone.mp4', mime_type: 'video/mp4', bytes: 5 })
  await rm(file)
  const row = await service.enqueue({ workId })
  assert.equal(row.download_id, created.download_id)
  assert.equal(row.status, 'queued')
  assert.equal(row.file_path, null)
  assert.equal((await allMaterials(db)).total, 1)
})

test('本地文件被删后作品行不再显示已归入，素材库同步显示文件缺失', async t => {
  const { db, dataDir } = await fixture(t)
  addWork(db, workId)
  const file = path.join(dataDir, 'gone.mp4')
  await writeFile(file, 'frames')
  db.insertDownload({ work_id: workId, source_url: sourceUrl, channel: 'auto', status: 'completed',
    file_path: file, file_name: 'gone.mp4', mime_type: 'video/mp4', bytes: 5 })
  const before = db.listWorks({ limit: 10, offset: 0 }).find(row => row.aweme_id === workId)
  assert.equal(before.download.available, true)
  await rm(file)
  const after = db.listWorks({ limit: 10, offset: 0 }).find(row => row.aweme_id === workId)
  assert.equal(after.download.available, false)
  assert.equal(after.download.status, 'completed')
  const page = materialPage(db.db, { kind: 'all', status: 'all', q: workId, limit: 10, offset: 0 })
  assert.equal(page.items[0].available, false)
})

test('真实下载完成后落到素材库并归为视频', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'material-attribution-dl-'))
  const db = openDb(dataDir)
  const sampleMp4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x01, 0x02, 0x03])
  const mockDdr = createServer((req, res) => {
    if (req.url === '/v1/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, version: 1 })); return; }
    if (req.url === '/v1/pairing-code') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: '1234' })); return; }
    if (req.url === '/v1/pair') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ token: 'tok-ddr' })); return; }
    if (req.method === 'POST' && req.url === '/v1/downloads') { res.writeHead(202, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ job: { id: 'ddr-job-1', status: 'running' } })); return; }
    if (req.url === '/v1/downloads/ddr-job-1') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ job: { id: 'ddr-job-1', status: 'complete' } })); return; }
    if (req.url === '/v1/downloads/ddr-job-1/file?index=0') { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end(sampleMp4); return; }
    res.writeHead(404); res.end();
  })
  await new Promise(resolve => mockDdr.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { mockDdr.closeAllConnections?.(); mockDdr.close(resolve) }))
  const collector = new CollectorClient({
    baseUrl: `http://127.0.0.1:${mockDdr.address().port}`, requestDelayMs: 0, searchMaxPages: 1,
    commentsMaxPages: 1, repliesMaxPagesPerComment: 1, maxCommentsWithReplies: 1, maxWorksPerKeyword: 5,
  })
  const service = new DownloadService({ db, config: { dataDir }, collector })
  t.after(async () => { await service.idle(); db.close(); await rm(dataDir, { recursive: true, force: true }) })
  addWork(db, workId)
  const row = await service.enqueue({ workId })
  await service.waitFor(row.download_id)
  const done = service.get(row.download_id)
  assert.equal(done.status, 'completed')
  assert.equal(done.channel, 'ddr')
  assert.equal(done.mime_type, 'video/mp4')
  assert.ok(done.file_path && existsSync(done.file_path))
  assert.deepEqual(await readFile(done.file_path), sampleMp4)
  const page = materialPage(db.db, { kind: 'video', status: 'all', limit: 10, offset: 0 })
  assert.equal(page.total, 1)
  assert.equal(page.items[0].available, true)
  const work = db.listWorks({ limit: 5, offset: 0 }).find(row => row.aweme_id === workId)
  assert.equal(work.download.status, 'completed')
  assert.equal(work.download.available, true)
})

test('作品行附带最新一条下载状态，多条记录时取最新', async t => {
  const { db, service } = await fixture(t)
  addWork(db, workId)
  addWork(db, otherWorkId)
  const first = await service.enqueue({ workId })
  await service.idle()
  db.insertDownload({ work_id: workId, source_url: sourceUrl, channel: 'auto', status: 'queued', file_name: 'later.mp4' })
  const rows = db.listWorks({ limit: 10, offset: 0 })
  const target = rows.find(row => row.aweme_id === workId)
  const other = rows.find(row => row.aweme_id === otherWorkId)
  assert.equal(target.download.status, 'queued')
  assert.equal(target.download.download_id, db.latestDownloadByWork(workId).download_id)
  assert.notEqual(target.download.download_id, first.download_id)
  assert.equal(other.download, undefined)
  assert.equal(db.getWork(workId).download.status, 'queued')
})
