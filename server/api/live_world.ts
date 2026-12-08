import { WebSocket, WebSocketServer } from 'ws';
import type { Server } from 'node:http';
import type { Tile, WorldMessage, WorldView } from '../../shared/protocol.js';

type Viewer = { send: (message: WorldMessage) => void; close: () => void };
export type SubscribeToWorld = (worldId: string, viewer: Viewer) => (() => void) | undefined;

export class WorldFeed {
  private readonly viewers = new Set<Viewer>();
  private current?: WorldView;
  private flushTimer?: NodeJS.Timeout;

  constructor(private readonly readWorld: () => WorldView | undefined) {}

  subscribe(viewer: Viewer): (() => void) | undefined {
    if (!this.viewers.size) this.current = this.readWorld();
    if (!this.current) return;
    this.viewers.add(viewer);
    viewer.send({ type: 'snapshot', world: this.current });
    return () => {
      this.viewers.delete(viewer);
      if (!this.viewers.size) {
        this.current = undefined;
        clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
      }
    };
  }

  notify() {
    if (!this.viewers.size || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      const previous = this.current;
      const world = this.readWorld();
      if (!previous || !world || world.revision === previous.revision) return;
      const tiles: [number, Tile][] = [];
      world.tiles.forEach((tile, index) => {
        if (JSON.stringify(tile) !== JSON.stringify(previous.tiles[index])) tiles.push([index, tile]);
      });
      const { id: _id, ...update } = world;
      const message: WorldMessage = { type: 'update', baseRevision: previous.revision, world: { ...update, tiles } };
      this.current = world;
      for (const viewer of this.viewers) viewer.send(message);
    }, 100);
  }

  close() {
    clearTimeout(this.flushTimer);
    for (const viewer of this.viewers) viewer.close();
    this.viewers.clear();
    this.current = undefined;
  }
}

export function createLiveWorld(server: Server, subscribe: SubscribeToWorld) {
  const channel = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const roomSizes = new Map<string, number>();
  const encoded = new WeakMap<WorldMessage, string>();
  server.on('upgrade', (request, socket, head) => {
    let url: URL;
    try { url = new URL(request.url ?? '/', 'http://localhost'); }
    catch { socket.destroy(); return; }
    if (url.pathname !== '/live') return;
    if (channel.clients.size >= 160) { socket.destroy(); return; }
    channel.handleUpgrade(request, socket, head, client => {
      const worldId = url.searchParams.get('world') ?? 'alder-basin';
      const viewers = roomSizes.get(worldId) ?? 0;
      client.on('error', () => client.terminate());
      client.on('message', () => client.close(1008, 'Live viewing is read-only'));
      if (viewers >= 40) { client.close(1013, 'World viewer limit reached'); return; }
      const unsubscribe = subscribe(worldId, {
        send(message) {
          if (client.bufferedAmount > 256_000) { client.terminate(); return; }
          if (client.readyState !== WebSocket.OPEN) return;
          const payload = encoded.get(message) ?? JSON.stringify(message);
          encoded.set(message, payload);
          client.send(payload);
        },
        close: () => client.close(1012, 'Reconnect to refresh the world'),
      });
      if (!unsubscribe) { client.close(1013, 'World unavailable'); return; }
      roomSizes.set(worldId, viewers + 1);
      client.once('close', () => {
        unsubscribe();
        const remaining = (roomSizes.get(worldId) ?? 1) - 1;
        if (remaining) roomSizes.set(worldId, remaining);
        else roomSizes.delete(worldId);
      });
    });
  });
  return {
    close() {
      for (const client of channel.clients) client.terminate();
      channel.close();
    },
  };
}
