import { startCollectorVideoDownload, getCollectorVideoDownload } from 'source:service/localCollector';
import { zipVideoFiles } from 'source:service/batchVideoDownload';

async function pause(signal: AbortSignal) {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const done = () => { signal.removeEventListener('abort', cancel); resolve(); };
    const timer = setTimeout(done, 650);
    const cancel = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', cancel, { once: true });
  });
}
function save(blob: Blob, name: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url; link.download = name; link.rel = 'noopener';
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15_000);
}
export const isWorkbenchDesktop = () => Boolean(window.frameElement?.exploreHost?.desktop);
export async function saveSingleDownload({ connection, record, mode, quality, signal, onStatus, host, prepared }) {
  const timeout = AbortSignal.timeout(15 * 60_000);
  const active = AbortSignal.any([signal, timeout]);
  const retryKey = JSON.stringify([record.id, mode, quality]);
  let job = prepared.get(retryKey) || await startCollectorVideoDownload(connection.baseUrl, connection.token, record.url, active, false, true, mode, quality);
  while (job.status === 'queued' || job.status === 'running') {
    onStatus(job.status);
    await pause(active);
    job = await getCollectorVideoDownload(connection.baseUrl, connection.token, job.id, active);
  }
  if (job.status !== 'complete') throw new Error(job.error || '采集助手下载失败，请重试。');
  if ((job.mode || 'combined') !== mode) throw new Error('采集助手返回的下载方式与所选方式不符，请检查版本。');
  // A retry after a local save/archiving error must reuse the already prepared collector files.
  prepared.set(retryKey, job);
  onStatus('running');
  let archive;
  try { archive = await host.archive(job.id, active); }
  catch (error) {
    if (['explore_download_unavailable','explore_resource_expired'].includes(error.code)) prepared.delete(retryKey);
    throw error;
  }
  if (!archive.length || (mode === 'split' && archive.length !== 2)) throw new Error('素材库返回的文件不完整，请重试。');
  if (archive[0].status !== 'completed') {
    let state = archive[0];
    while (state.status === 'queued' || state.status === 'running') {
      await pause(active);
      state = await host.archiveState(state.download_id, active);
    }
    if (state.status !== 'completed') throw new Error(state.error || '素材归档失败，请前往素材库查看原因。');
  }
  const files = [];
  for (const item of archive) {
    active.throwIfAborted();
    if (!/^[a-f0-9-]{36}$/.test(item.download_id)) throw new Error('素材文件编号无效。');
    const response = await fetch('/douyin-pipeline/api/downloads/' + item.download_id + '/file', { signal: active, credentials:'same-origin', redirect:'error' });
    if (!response.ok) throw new Error('素材文件读取失败，可在素材库重新保存。');
    const name = job.fileNames?.[files.length] || (files.length === 0 && job.fileName) || item.file_name || '抖音作品';
    files.push({ fileName: name, blob: await response.blob() });
  }
  active.throwIfAborted();
  if (files.length > 1 && !isWorkbenchDesktop()) {
    const zipped = await zipVideoFiles(files);
    active.throwIfAborted();
    save(zipped, (job.fileName || '抖音作品').replace(/-画面\.mp4$/u, '') + '-音画分离.zip');
  } else {
    for (const file of files) save(file.blob, file.fileName);
  }
  prepared.delete(retryKey);
  host.notify('下载文件已保存至素材库。');
}
