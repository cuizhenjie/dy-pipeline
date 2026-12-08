import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ExploreWorkspace } from 'source:workspace/ExploreWorkspace';
import { ensureThemeStyles } from 'source:workspace/workspaceTheme';

import { SingleDownloadDialog, defaultDownloadOptions } from 'source:workspace/DownloadOptionsPicker';
import { saveSingleDownload } from './single-download';

const frame = window.frameElement;
const host = frame?.exploreHost;
const root = createRoot(document.getElementById('explore'));
document.documentElement.dataset.style = 'minimal';
ensureThemeStyles();
function Workspace({ session }) {
  const [downloads, setDownloads] = useState({});
  const connection = React.useMemo(() => session.state === 'connected' ? { baseUrl: 'workbench-' + session.workspaceKey, token: session.workspaceKey } : null, [session.state, session.workspaceKey]);
  const [choice, setChoice] = useState(null);
  const active = useRef(new Map());
  const prepared = useRef(new Map());
  useEffect(() => () => { active.current.forEach(task => task.abort()); }, []);
  async function begin(record, options) {
    if (!connection || active.current.has(record.id)) return;
    const controller = new AbortController();
    active.current.set(record.id, controller);
    const status = value => {
      if (!controller.signal.aborted) setDownloads(previous => ({ ...previous, [record.id]: value }));
    };
    status('queued');
    try {
      await saveSingleDownload({ connection, record, ...options, signal:controller.signal, onStatus:status, host, prepared:prepared.current });
      status('complete');
    } catch (error) {
      if (!controller.signal.aborted) {
        status('failed');
        host.notify(error.name === 'TimeoutError' ? '下载等待超时，请重试或在素材库查看进度。' : error.message || '下载失败，请重试。');
      }
    } finally { active.current.delete(record.id); }
  }
  async function choose(record) {
    if (active.current.has(record.id)) return;
    if (record.mediaType === 'image') await begin(record, defaultDownloadOptions);
    else setChoice(record);
  }
  return <><ExploreWorkspace connection={connection} accountId={session.accountId || null} onDownloadRecord={choose} downloadStates={downloads}
    onOpenSettings={() => host.login()} onOpenRecord={async url => host.openRecord(url)} />
    {choice && <SingleDownloadDialog title={choice.title} onClose={() => setChoice(null)} onDownload={options => {
      setChoice(null); void begin(choice, options);
    }} />}</>;
}
if (host) {
  frame.setExploreSession = session => root.render(<Workspace key={session.workspaceKey} session={session} />);
  frame.stopExplore = () => { root.unmount(); delete frame.setExploreSession; delete frame.stopExplore; };
  frame.setExploreSession(host.session());
} else {
  root.render(<p>请从抖音工作台的「采集 → 作品搜索」进入。</p>);
}
