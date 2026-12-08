import { useEffect, useState } from 'react';
import type { AtlasPage, AtlasWorld } from '../../shared/protocol.js';
import { worldLink } from './connection/accounts.js';

const pageSize = 12;

async function fetchWithRetry(url: string, signal: AbortSignal): Promise<Response> {
  try {
    const response = await fetch(url, { signal });
    if (response.status < 500 || signal.aborted) return response;
  } catch (error) {
    if (signal.aborted) throw error;
  }
  await new Promise(resolve => setTimeout(resolve, 350));
  return fetch(url, { signal });
}

export function useWorldMeta(worldId: string, enabled: boolean) {
  const [world, setWorld] = useState<AtlasWorld>();
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!enabled) { setWorld(undefined); setMissing(false); return; }
    const controller = new AbortController();
    setWorld(undefined);
    setMissing(false);
    void (async () => {
      try {
        const response = await fetchWithRetry('/api/atlas/' + encodeURIComponent(worldId), controller.signal);
        if (controller.signal.aborted) return;
        if (response.status === 404) { setMissing(true); return; }
        if (response.ok) setWorld(await response.json() as AtlasWorld);
      } catch { /* Live socket handles temporary disconnects cleanly. */ }
    })();
    return () => controller.abort();
  }, [worldId, enabled]);
  return { world, missing };
}

export function Atlas() {
  const [page, setPage] = useState(1);
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [data, setData] = useState<AtlasPage>();
  const [error, setError] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => { setQuery(input.trim()); setPage(1); }, 200);
    return () => clearTimeout(timer);
  }, [input]);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const search = new URLSearchParams({ page: String(page), limit: String(pageSize), ...(query ? { q: query } : {}) });
        const response = await fetchWithRetry('/api/atlas?' + search.toString(), controller.signal);
        if (!response.ok) throw new Error();
        const next = await response.json() as AtlasPage;
        if (!controller.signal.aborted) {
          setData(next);
          setError(false);
          if (next.page !== page) setPage(next.page);
        }
      } catch { if (!controller.signal.aborted) setError(true); }
    }
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [page, query]);

  return <section className="atlas" aria-labelledby="atlas_title">
    <div className="atlas_head">
      <div>
        <h1 id="atlas_title">World atlas</h1>
        <p className="atlas_subtitle">
          {data ? `${data.total} public ${data.total === 1 ? 'ecosystem' : 'ecosystems'} running live · Select any colony to spectate` :
            'Public ecosystems running live on the server · Select any colony to spectate'}
        </p>
      </div>
      <input
        className="atlas_search"
        type="search"
        value={input}
        onChange={event => setInput(event.target.value)}
        placeholder="Search colony or owner…"
        aria-label="Search colonies"
        maxLength={60}
      />
    </div>
    {!data && !error && <p role="status">Loading colonies…</p>}
    {error && <p role="status">Could not refresh the atlas. Reload to try again.</p>}
    {data && !data.worlds.length && <p role="status">{query ? `No colonies match “${query}”.` : 'No public colonies yet.'}</p>}
    <div className="atlas_grid">{data?.worlds.map(world => <a className="atlas_world" key={world.id} href={worldLink(world.id)}>
      <strong className="atlas_title_name">{world.name}</strong>
      <small>{world.population === undefined ? 'Connecting' : world.population + ' organisms · Day ' + world.day}</small>
      <small className="atlas_meta">{world.owner ? '@' + world.owner + ' · Read-only spectate' : 'Public demo · Read-only spectate'}</small>
    </a>)}</div>
    {data && data.totalPages > 1 && <nav className="atlas_pager" aria-label="Atlas pages">
      <button type="button" className="btn_secondary" disabled={data.page <= 1} onClick={() => setPage(current => Math.max(1, current - 1))}>Previous</button>
      <span className="atlas_page_info">Page {data.page} of {data.totalPages}</span>
      <button type="button" className="btn_secondary" disabled={data.page >= data.totalPages} onClick={() => setPage(current => Math.min(data.totalPages, current + 1))}>Next</button>
    </nav>}
  </section>;
}
