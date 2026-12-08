import { createHash, timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocketServer } from 'ws';
import type { World } from '../../game/world.js';
import type { HistoryEntry, WorldMessage, WorldView } from '../../shared/protocol.js';
import type { SubscribeToWorld } from '../api/live_world.js';
import { createWorldStores } from '../database/world_store.js';
import { WorkerConnection } from './worker_connection.js';
import { workerMessageLimit, workerPath, type WorkerMessage } from './worker_messages.js';
import type { SkillChange, WorldAccess } from './worlds.js';

type Viewer = Parameters<SubscribeToWorld>[1];
type WorldStream = { worker: WorkerConnection; viewers: Set<Viewer>; current?: WorldView };
const hash = (value: string) => createHash('sha256').update(value).digest();

export class WorldRouter implements WorldAccess {
  private readonly channel = new WebSocketServer({ noServer: true, maxPayload: workerMessageLimit });
  private readonly workers = new Map<string, WorkerConnection>();
  private readonly streams = new Map<string, WorldStream>();
  private readonly stores;
  private heartbeat?: NodeJS.Timeout;
  private placementTimer?: NodeJS.Timeout;
  private placement?: Promise<void>;
  private stopping = false;

  constructor(server: Server, connectionString: string, secret: string, private readonly worldIds: () => Iterable<string>) {
    this.stores = createWorldStores(connectionString);
    const authorization = hash('Bearer ' + secret);
    server.on('upgrade', (request, socket, head) => {
      if (request.url !== workerPath) return;
      const workerId = request.headers['x-ecotone-worker-id'];
      if (this.stopping || typeof workerId !== 'string' || !/^[a-f0-9-]{36}$/.test(workerId) ||
          !timingSafeEqual(hash(request.headers.authorization ?? ''), authorization)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      this.channel.handleUpgrade(request, socket, head, connection => {
        const previous = this.workers.get(workerId);
        if (previous) this.removeWorker(previous);
        const worker = new WorkerConnection(workerId, connection);
        this.workers.set(workerId, worker);
        connection.on('pong', () => { worker.alive = true; });
        connection.on('error', () => worker.disconnect());
        connection.on('close', () => this.removeWorker(worker));
        connection.on('message', data => {
          if (this.workers.get(workerId) !== worker) return;
          try { this.receive(worker, JSON.parse(data.toString()) as WorkerMessage); }
          catch { this.removeWorker(worker); }
        });
      });
    });
  }

  async open() {
    await this.stores.open();
    this.heartbeat = setInterval(() => {
      for (const worker of this.workers.values()) worker.checkHeartbeat();
    }, 10_000);
    this.placementTimer = setInterval(() => this.placeWorlds(), 1500);
  }

  readyWorkers() { return this.availableWorkers().length; }
  worldReady(id: string) { return Boolean(this.workerFor(id)); }
  summaries() { return this.stores.summaries(); }
  seedWorld(world: World) { return this.stores.seedWorld(world); }

  private availableWorkers() {
    return [...this.workers.values()].filter(worker => worker.worlds && !worker.draining);
  }

  private workerFor(worldId: string) {
    return this.availableWorkers().find(worker => worker.worlds?.has(worldId));
  }

  private requireWorker(worldId: string) {
    const worker = this.workerFor(worldId);
    if (!worker) throw new Error('World is unavailable.');
    return worker;
  }

  placeWorlds(): Promise<void> {
    if (this.stopping || !this.readyWorkers()) return Promise.resolve();
    if (this.placement) return this.placement;
    this.placement = this.assignWorlds()
      .catch(error => console.error('World placement:', error.message))
      .finally(() => { this.placement = undefined; });
    return this.placement;
  }

  async ensureWorld(worldId: string): Promise<void> {
    await this.placeWorlds();
    if (this.stopping || this.workerFor(worldId) || !this.readyWorkers()) return;
    const leases = await this.stores.activeLeases();
    if (leases.has(worldId)) return;
    const destination = this.workersByWorldCount()[0];
    if (!destination) return;
    await destination.request({ type: 'start', worldId }).catch(error => {
      console.error('Unable to start world:', worldId, error.message);
    });
  }

  private workersByWorldCount() {
    return this.availableWorkers().sort((left, right) => left.worlds!.size - right.worlds!.size);
  }

  private async assignWorlds() {
    const leases = await this.stores.activeLeases();
    let started = 0;
    for (const worldId of this.worldIds()) {
      if (this.stopping || started >= 8) return;
      if (leases.has(worldId) || this.workerFor(worldId)) continue;
      const destination = this.workersByWorldCount()[0];
      if (!destination) return;
      await destination.request({ type: 'start', worldId }).catch(error => {
        console.error('Unable to start world:', worldId, error.message);
      });
      started++;
    }

    const workers = this.workersByWorldCount();
    const destination = workers[0];
    const source = workers.at(-1);
    if (this.stopping || !source || !destination || source.worlds!.size - destination.worlds!.size < 2) return;
    const worldId = [...source.worlds!].find(id => leases.get(id) === source.id);
    if (!worldId) return;
    await source.request({ type: 'stop', worldId });
    if (!this.stopping && !destination.draining) await destination.request({ type: 'start', worldId });
  }

  private receive(worker: WorkerConnection, message: WorkerMessage) {
    switch (message.type) {
      case 'result': worker.receive(message); break;
      case 'ready': {
        worker.worlds = new Set(message.worlds);
        for (const [id, stream] of this.streams) {
          if (stream.worker === worker && !worker.worlds.has(id)) this.closeStream(id, stream);
        }
        this.placeWorlds();
        break;
      }
      case 'draining':
        worker.draining = true;
        this.closeWorkerStreams(worker);
        break;
      case 'world': {
        const stream = this.streams.get(message.worldId);
        if (stream?.worker === worker) this.receiveWorld(message.worldId, stream, message.message);
        break;
      }
      case 'closed': {
        const stream = this.streams.get(message.worldId);
        if (stream?.worker === worker) this.closeStream(message.worldId, stream);
        break;
      }
    }
  }

  private receiveWorld(id: string, stream: WorldStream, message: WorldMessage) {
    if (message.type === 'snapshot') stream.current = message.world;
    else {
      const current = stream.current;
      if (!current || current.revision !== message.baseRevision) { this.closeStream(id, stream); return; }
      const { tiles: changes, ...update } = message.world;
      const tiles = changes.length ? [...current.tiles] : current.tiles;
      for (const [index, tile] of changes) tiles[index] = tile;
      stream.current = { id, ...update, tiles };
    }
    for (const viewer of stream.viewers) viewer.send(message);
  }

  private closeStream(id: string, stream: WorldStream) {
    this.streams.delete(id);
    for (const viewer of stream.viewers) viewer.close();
    void stream.worker.request({ type: 'unsubscribe', worldId: id }).catch(() => {});
  }

  private closeWorkerStreams(worker: WorkerConnection) {
    for (const [id, stream] of this.streams) {
      if (stream.worker === worker) this.closeStream(id, stream);
    }
  }

  private removeWorker(worker: WorkerConnection) {
    if (this.workers.get(worker.id) === worker) this.workers.delete(worker.id);
    worker.disconnect();
    this.closeWorkerStreams(worker);
  }

  async view(id: string) { return await this.requireWorker(id).request({ type: 'view', worldId: id }) as WorldView; }
  async history(id: string, botId: string, before: number) {
    return await this.requireWorker(id).request({ type: 'history', worldId: id, botId,
      before: Number.isFinite(before) ? before : undefined }) as HistoryEntry[];
  }
  async changeSkill(id: string, change: SkillChange) {
    return await this.requireWorker(id).request({ type: 'changeSkill', worldId: id, change }) === true;
  }

  subscribe: SubscribeToWorld = (id, viewer) => {
    const worker = this.workerFor(id);
    if (!worker) return;
    let stream = this.streams.get(id);
    if (stream && stream.worker !== worker) { this.closeStream(id, stream); stream = undefined; }
    if (!stream) {
      const opened: WorldStream = { worker, viewers: new Set([viewer]) };
      this.streams.set(id, opened);
      stream = opened;
      void worker.request({ type: 'subscribe', worldId: id }).catch(() => {
        if (this.streams.get(id) === opened) this.closeStream(id, opened);
      });
    } else {
      stream.viewers.add(viewer);
      if (stream.current) viewer.send({ type: 'snapshot', world: stream.current });
    }
    const joined = stream;
    return () => {
      joined.viewers.delete(viewer);
      if (!joined.viewers.size && this.streams.get(id) === joined) this.closeStream(id, joined);
    };
  };

  async close() {
    this.stopping = true;
    clearInterval(this.heartbeat);
    clearInterval(this.placementTimer);
    for (const worker of this.workers.values()) this.removeWorker(worker);
    this.channel.close();
    await this.placement;
    await this.stores.close();
  }
}
