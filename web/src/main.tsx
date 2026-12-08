import { lazy, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { SessionOwner } from '../../shared/protocol.js';
import { AccountNav } from './connection/accounts.js';
import { useLiveWorld } from './connection/live_world.js';
import { BotInspector } from './bot_inspector/bot_inspector.js';
import { Atlas, useAtlas } from './atlas.js';
import { LandingPage } from './landing/landing_page.js';
import './style.css';

const WorldMap = lazy(() => import('./map/world_map.js').then(module => ({ default: module.WorldMap })));

function WorldScreen({ id, name, canEdit }: { id: string; name: string; canEdit: boolean }) {
  const { world, connected } = useLiveWorld(id);
  const [selected, setSelected] = useState('bot-1');
  const active = world?.bots.some(bot => bot.id === selected) ? selected : world?.bots[0]?.id ?? '';
  const hours = Math.floor((world?.time ?? 0) / 60_000);
  return <>
    <header className="top">
      <div className="brand"><div className="brand-mark" aria-hidden="true">E</div>
        <div><p>{canEdit ? 'Your colony' : 'Live spectator'}</p><h1>{name}</h1></div></div>
      <dl className="stock">
        <div><dt>Game time</dt><dd>Day {1 + Math.floor(hours / 24)} · {String(hours % 24).padStart(2, '0')}:00</dd></div>
        <div><dt>Population</dt><dd>{world?.bots.length ?? '—'}</dd></div>
        {world && <div><dt>Housing</dt><dd>{world.bots.length} / {world.housing.beds} beds</dd></div>}
        <div><dt>Hall food</dt><dd>{world?.stock.food ?? '—'}</dd></div>
        <div><dt>Hall wood</dt><dd data-testid="world-wood">{world?.stock.wood ?? '—'}</dd></div>
        <div><dt>Hall compost</dt><dd>{world?.stock.compost ?? '—'}</dd></div>
        {world?.market && <div><dt>Market food</dt><dd>{world.market.food}</dd></div>}
      </dl>
    </header>
    {!connected && <p className="connection" role="status">{world ? 'Reconnecting to the world…' : 'Connecting to the world…'}</p>}
    {world && <div className="layout">
      <section className="world-area" aria-label="Colony map">
        <Suspense fallback={<div className="map"><p>Loading the colony map…</p></div>}>
          <WorldMap world={world} selected={active} onSelect={setSelected} />
        </Suspense>
        <div className="legend"><span>40 × 40 tiles</span><span>Click a bot to inspect it</span></div>
      </section>
      <BotInspector key={active} bots={world.bots} selected={active} history={world.history} select={setSelected} worldId={world.id} canEdit={canEdit} />
    </div>}
  </>;
}

function Ecotone() {
  const params = new URLSearchParams(location.search);
  const isAtlas = params.get('view') === 'atlas';
  const requestedWorld = params.get('world');
  const isLanding = !isAtlas && requestedWorld === null;
  const worldId = requestedWorld ?? 'alder-basin';
  const [owner, setOwner] = useState<SessionOwner | null>(null);
  const { worlds, error } = useAtlas(isAtlas);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/session', { signal: controller.signal });
        if (response.ok && !controller.signal.aborted) setOwner((await response.json() as { owner: SessionOwner | null }).owner);
      } catch { /* Public viewing remains available if the session cannot load. */ }
    })();
    return () => controller.abort();
  }, []);
  const entry = worlds?.find(world => world.id === worldId);
  const worldName = entry?.name ?? (worldId === 'alder-basin' ? 'Alder Basin' : 'Colony');
  useEffect(() => {
    document.title = isLanding ? 'Ecotone' : isAtlas ? 'Ecotone · World atlas' : 'Ecotone · ' + worldName;
  }, [isLanding, isAtlas, worldName]);
  return <main className={isLanding ? 'landing_shell' : 'shell'}>
    {!isLanding && <AccountNav owner={owner} activeView={isAtlas ? 'atlas' : owner?.worldId === worldId ? 'world' : undefined} />}
    {isLanding ? <LandingPage owner={owner} worlds={worlds} onOwnerChange={setOwner} /> :
      isAtlas ? <Atlas worlds={worlds} error={error} /> : worlds && !entry ?
      <p role="status">World not found. <a href="/?view=atlas">Open the atlas</a>.</p> :
      <WorldScreen id={worldId} name={worldName} canEdit={owner?.worldId === worldId} />}
  </main>;
}

createRoot(document.getElementById('root')!).render(<Ecotone />);
