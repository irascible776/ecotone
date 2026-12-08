import { WebSocket, WebSocketServer } from 'ws';
import type { Server } from 'node:http';
import type { Tile, WorldMessage, WorldView } from '../../shared/protocol.js';
import { forwardedClientIp } from './rate_limit.js';

type Viewer = { send: (message: WorldMessage) => void; close: () => void };
export type SubscribeToWorld = (worldId: string, viewer: Viewer) => (() => void) | undefined;
export type AsyncSubscribeToWorld = (worldId: string, viewer: Viewer) => (() => void) | undefined | Promise<(() => void) | undefined>;

export type LiveWorldMetrics = {
  activeViewers: number;
  activeRooms: number;
  snapshotsSent: number;
  updatesSent: number;
  snapshotBytes: number;
  deltaBytes: number;
  droppedSlowViewers: number;
};

export function tileEqual(a: Tile, b: Tile): boolean {
  if (a === b) return true;
  if (a.ground !== b.ground || a.tree !== b.tree || a.berries !== b.berries || a.building !== b.building) return false;
  const fa = a.field;
  const fb = b.field;
  if (fa === fb) return true;
  if (!fa || !fb) return false;
  return fa.fertility === fb.fertility && fa.readyAt === fb.readyAt &&
    fa.plantedFertility === fb.plantedFertility && fa.fallowSince === fb.fallowSince && fa.home === fb.home;
}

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
      for (let index = 0; index < world.tiles.length; index++) {
        const tile = world.tiles[index];
        if (!tileEqual(tile, previous.tiles[index])) tiles.push([index, tile]);
      }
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

export type LiveWorldOptions = {
  trustProxy?: boolean;
  pingIntervalMs?: number;
};

export function createLiveWorld(
  server: Server,
  subscribe: AsyncSubscribeToWorld,
  allowUpgrade?: (ip: string) => boolean,
  options: LiveWorldOptions = {},
) {
  const channel = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const roomSizes = new Map<string, number>();
  const encoded = new WeakMap<WorldMessage, string>();
  const alive = new WeakSet<WebSocket>();
  const stats = { snapshotsSent: 0, updatesSent: 0, snapshotBytes: 0, deltaBytes: 0, droppedSlowViewers: 0 };
  const trustProxy = options.trustProxy ?? false;
  const pingIntervalMs = options.pingIntervalMs ?? 15_000;
  const heartbeat = pingIntervalMs > 0 ? setInterval(() => {
    for (const client of channel.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (!alive.has(client)) {
        client.terminate();
        continue;
      }
      alive.delete(client);
      client.ping();
    }
  }, pingIntervalMs) : undefined;
  heartbeat?.unref();

  server.on('upgrade', (request, socket, head) => {
    let url: URL;
    try { url = new URL(request.url ?? '/', 'http://localhost'); }
    catch { socket.destroy(); return; }
    if (url.pathname !== '/live') return;
    const clientIp = forwardedClientIp(request.socket.remoteAddress, request.headers['x-forwarded-for'], trustProxy);
    if (allowUpgrade && !allowUpgrade(clientIp)) { socket.destroy(); return; }
    if (channel.clients.size >= 160) { socket.destroy(); return; }
    channel.handleUpgrade(request, socket, head, client => {
      alive.add(client);
      const worldId = url.searchParams.get('world') ?? 'alder-basin';
      const viewers = roomSizes.get(worldId) ?? 0;
      client.on('pong', () => alive.add(client));
      client.on('error', () => client.terminate());
      client.on('message', () => client.close(1008, 'Live viewing is read-only'));
      if (viewers >= 40) { client.close(1013, 'World viewer limit reached'); return; }
      let closed = false;
      let joinedRoom = false;
      let unsubscribe: (() => void) | undefined;
      client.once('close', () => {
        closed = true;
        if (unsubscribe) { unsubscribe(); unsubscribe = undefined; }
        if (joinedRoom) {
          joinedRoom = false;
          const remaining = (roomSizes.get(worldId) ?? 1) - 1;
          if (remaining) roomSizes.set(worldId, remaining);
          else roomSizes.delete(worldId);
        }
      });
      void Promise.resolve(subscribe(worldId, {
        send(message) {
          if (client.bufferedAmount > 256_000) {
            stats.droppedSlowViewers++;
            client.terminate();
            return;
          }
          if (client.readyState !== WebSocket.OPEN) return;
          let payload = encoded.get(message);
          if (!payload) {
            payload = JSON.stringify(message);
            encoded.set(message, payload);
          }
          if (message.type === 'snapshot') {
            stats.snapshotsSent++;
            stats.snapshotBytes += payload.length;
          } else {
            stats.updatesSent++;
            stats.deltaBytes += payload.length;
          }
          client.send(payload);
        },
        close: () => client.close(1012, 'Reconnect to refresh the world'),
      })).then(sub => {
        if (!sub || closed) {
          if (sub) sub();
          else if (!closed) client.close(1013, 'World unavailable');
          return;
        }
        const currentViewers = roomSizes.get(worldId) ?? 0;
        if (currentViewers >= 40) {
          sub();
          client.close(1013, 'World viewer limit reached');
          return;
        }
        unsubscribe = sub;
        joinedRoom = true;
        roomSizes.set(worldId, currentViewers + 1);
      }, () => {
        if (!closed) client.close(1013, 'World unavailable');
      });
    });
  });
  return {
    metrics(): LiveWorldMetrics {
      return {
        activeViewers: channel.clients.size,
        activeRooms: roomSizes.size,
        ...stats,
      };
    },
    close() {
      if (heartbeat) clearInterval(heartbeat);
      for (const client of channel.clients) client.terminate();
      channel.close();
    },
  };
}
