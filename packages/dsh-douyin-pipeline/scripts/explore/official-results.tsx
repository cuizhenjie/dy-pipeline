import React, { useEffect, useRef, useState } from 'react';
import { splitByRelevance } from 'workbench:relevance';

interface Work { id: string; title: string; topics: string[]; url: string }
type Result = { kind: 'idle' | 'reading' } | { kind: 'notice'; message: string } | { kind: 'results'; total: number; items: Work[] };
const messages = {
  login_required: '抖音网页要求登录，请在官方页面完成登录后再读取。',
  verification_required: '抖音网页要求验证，请按官方页面提示完成验证后再读取。',
  unavailable: '无法从当前抖音网页读取作品。',
  timeout: '读取抖音网页超时。',
  busy: '已有抖音网页读取窗口，请先完成或关闭该窗口。',
  cancelled: '已取消从抖音网页读取。',
};

export function desktopSearchKeyword(value: string): string | null {
  const keyword = value.trim();
  if (!window.frameElement?.exploreHost?.readOfficialPage || !keyword || keyword.length > 100) return null;
  if (/^(?:\.{1,2}|\d{15,30})$/u.test(keyword) || /[\u0000-\u001f\u007f]/u.test(keyword)) return null;
  if (/(?:[a-z][a-z\d+.-]*:\/\/|\bwww\.|\bdouyin\.com\/)/iu.test(keyword)) return null;
  return keyword;
}

// Keep official-page records separate from collector sessions and their pagination.
export function OfficialResults({ keyword }: { keyword: string }) {
  const host = window.frameElement?.exploreHost;
  const [result, setResult] = useState<Result>({ kind: 'idle' });
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const officialUrl = 'https://www.douyin.com/search/' + encodeURIComponent(keyword) + '?type=video';
  if (!host?.readOfficialPage) return <a className="official-link" href={officialUrl} target="_blank" rel="noopener noreferrer">在抖音查看</a>;
  async function read() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setResult({ kind: 'reading' });
    try {
      const page = await host.readOfficialPage(keyword, controller.signal);
      if (controller.signal.aborted) return;
      if (page?.query !== keyword) throw new Error('mismatched official page');
      if (page.status === 'ok' || page.status === 'empty') {
        if (!Array.isArray(page.items) || (page.status === 'empty' && page.items.length)) throw new Error('invalid page');
        const { kept } = splitByRelevance(page.items, keyword);
        setResult({ kind: 'results', total: page.items.length, items: kept });
      } else {
        setResult({ kind: 'notice', message: messages[page.status] || messages.unavailable });
      }
    } catch {
      if (!controller.signal.aborted) setResult({ kind: 'notice', message: messages.unavailable });
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }
  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setResult({ kind: 'notice', message: messages.cancelled });
  }
  return <section className="official-results" aria-label="抖音网页搜索结果">
    {result.kind === 'reading' ? <div role="status">正在读取抖音网页中的作品… <button type="button" onClick={cancel}>取消网页读取</button></div> : null}
    {result.kind === 'notice' ? <p role="status">{result.message}</p> : null}
    {result.kind === 'idle' || result.kind === 'notice' ? <button type="button" onClick={read}>从抖音网页读取</button> : null}
    {result.kind === 'results' ? <><p role="status">抖音网页读取 {result.total} 条作品，匹配 {result.items.length} 条</p>
      {result.items.length > 0 ? <ul>{result.items.map(work => {
        const url = work.url === `https://www.douyin.com/note/${work.id}` ? work.url : `https://www.douyin.com/video/${work.id}`;
        return <li key={work.id}><a href={url} target="_blank" rel="noopener noreferrer" onClick={event => { event.preventDefault(); host.openRecord(url); }}>{work.title || '查看抖音作品'}</a>
          {work.topics?.length ? <p>{work.topics.map(tag => '#' + tag.replace(/^#+/u, '')).join(' ')}</p> : null}</li>;
      })}</ul> : null}</> : null}
  </section>;
}
