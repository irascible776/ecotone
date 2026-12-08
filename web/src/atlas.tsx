import { useEffect, useState } from 'react';
import type { AtlasWorld } from '../../shared/protocol.js';
import { worldLink } from './connection/accounts.js';

export function useAtlas(refresh: boolean) {
  const [worlds, setWorlds] = useState<AtlasWorld[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/atlas', { signal: controller.signal });
        if (!response.ok) throw new Error();
        const entries = await response.json() as AtlasWorld[];
        if (!controller.signal.aborted) { setWorlds(entries); setError(false); }
      } catch { if (!controller.signal.aborted) setError(true); }
    }
    void load();
    const timer = refresh ? setInterval(() => void load(), 15_000) : undefined;
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh]);
  return { worlds, error };
}

export function Atlas({ worlds, error }: { worlds?: AtlasWorld[]; error: boolean }) {
  return <section className="atlas" aria-labelledby="atlas_title">
    <div className="atlas_head">
      <div>
        <h1 id="atlas_title">World atlas</h1>
        <p className="atlas_subtitle">Public ecosystems running live on the server · Select any colony to spectate</p>
      </div>
    </div>
    {!worlds && !error && <p role="status">Loading colonies…</p>}
    {error && <p role="status">Could not refresh the atlas. Reload to try again.</p>}
    <div className="atlas_grid">{worlds?.map(world => <a className="atlas_world" key={world.id} href={worldLink(world.id)}>
      <strong className="atlas_title_name">{world.name}</strong>
      <small>{world.population === undefined ? 'Connecting' : world.population + ' organisms · Day ' + world.day}</small>
      <small className="atlas_meta">{world.owner ? '@' + world.owner + ' · Read-only spectate' : 'Public demo · Read-only spectate'}</small>
    </a>)}</div>
  </section>;
}
