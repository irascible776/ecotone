import { WebSocket, WebSocketServer } from 'ws';
import type { Server } from 'node:http';
import type { Tile, WorldMessage, WorldView } from '../../shared/protocol.js';
import type { WorldRuntime } from '../scheduler/world_scheduler.js';

type Room = { clients: Set<WebSocket>; previous: WorldView; pending?: NodeJS.Timeout };

export function createLiveWorld(server: Server, findRuntime: (worldId: string) => WorldRuntime | undefined) {
  const channel = new WebSocketServer({ server, path: '/live', maxPayload: 1024 });
  const rooms = new Map<string, Room>();

  function send(client: WebSocket, message: string) {
    if (client.readyState !== WebSocket.OPEN) return;
    if (client.bufferedAmount > 256_000) { client.close(1013, 'Reconnect to refresh the world'); return; }
    client.send(message);
  }
  function flush(worldId: string, room: Room) {
    room.pending = undefined;
    const world = findRuntime(worldId)?.view();
    if (!world || world.revision === room.previous.revision) return;
    const tiles: [number, Tile][] = [];
    world.tiles.forEach((tile, index) => {
      if (JSON.stringify(tile) !== JSON.stringify(room.previous.tiles[index])) tiles.push([index, tile]);
    });
    const { id: _id, ...update } = world;
    const message: WorldMessage = { type: 'update', baseRevision: room.previous.revision, world: { ...update, tiles } };
    const encoded = JSON.stringify(message);
    for (const client of room.clients) send(client, encoded);
    room.previous = world;
  }
  channel.on('connection', (client, request) => {
    client.on('error', () => client.terminate());
    const worldId = new URL(request.url ?? '/live', 'http://localhost').searchParams.get('world') ?? 'alder-basin';
    const world = findRuntime(worldId)?.view();
    if (!world) { client.close(1008, 'World unavailable'); return; }
    if (channel.clients.size > 160) { client.close(1013, 'Too many viewers'); return; }
    let room = rooms.get(worldId);
    if (!room) {
      room = { clients: new Set(), previous: world };
      rooms.set(worldId, room);
    } else {
      if (room.clients.size >= 40) { client.close(1013, 'World viewer limit reached'); return; }
      clearTimeout(room.pending);
      flush(worldId, room);
    }
    room.clients.add(client);
    send(client, JSON.stringify({ type: 'snapshot', world: room.previous } satisfies WorldMessage));
    client.on('message', () => { client.close(1008, 'Live viewing is read-only'); });
    client.on('close', () => {
      room.clients.delete(client);
      if (room.clients.size === 0) { clearTimeout(room.pending); rooms.delete(worldId); }
    });
  });
  return {
    notify(worldId: string) {
      const room = rooms.get(worldId);
      if (room && !room.pending) room.pending = setTimeout(() => flush(worldId, room), 100);
    },
    close() {
      for (const room of rooms.values()) clearTimeout(room.pending);
      for (const client of channel.clients) client.terminate();
      channel.close();
    },
  };
}
