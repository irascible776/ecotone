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
  summaries(limit?: number, offset = 0, search?: string) { return this.stores.summaries(limit, offset, search); }
  summariesFor(ids: string[]) { return this.stores.summariesFor(ids); }
  seedWorld(world: World) { return this.stores.seedWorld(world); }
  telemetry() {
    return this.availableWorkers().map(worker => ({
      id: worker.id,
      worlds: worker.worlds?.size ?? 0,
      score: Number(this.workerScore(worker).toFixed(2)),
      ...(worker.load ?? {}),
    }));
  }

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
    const destination = this.workersByLoad()[0];
    if (!destination) return;
    destination.pendingStarts.add(worldId);
    await destination.request({ type: 'start', worldId }).catch(error => {
      console.error('Unable to start world:', worldId, error.message);
    }).finally(() => { destination.pendingStarts.delete(worldId); });
  }

  private worldCost(worldId: string, worker: WorkerConnection): number {
    const bots = worker.load?.bots[worldId] ?? 4;
    const viewers = this.streams.get(worldId)?.viewers.size ?? 0;
    return 1 + bots * 0.25 + viewers * 1.5;
  }

  private workerScore(worker: WorkerConnection): number {
    let score = worker.pendingStarts.size * 2;
    for (const id of worker.worlds ?? []) score += this.worldCost(id, worker);
    const lag = worker.load?.lagP99Ms ?? 0;
    if (lag > 40) score += (lag - 40) * 0.1;
    return score;
  }

  private workersByLoad() {
    return this.availableWorkers().sort((left, right) => this.workerScore(left) - this.workerScore(right));
  }

  private async assignWorlds() {
    const leases = await this.stores.activeLeases();
    let started = 0;
    for (const worldId of this.worldIds()) {
      if (this.stopping || started >= 8) return;
      if (leases.has(worldId) || this.workerFor(worldId)) continue;
      const destination = this.workersByLoad()[0];
      if (!destination) return;
      destination.pendingStarts.add(worldId);
      await destination.request({ type: 'start', worldId }).catch(error => {
        console.error('Unable to start world:', worldId, error.message);
      }).finally(() => { destination.pendingStarts.delete(worldId); });
      started++;
    }

    const workers = this.workersByLoad();
    const destination = workers[0];
    const source = workers.at(-1);
    if (this.stopping || !source || !destination || source === destination || source.worlds!.size <= 1) return;
    const sourceScore = this.workerScore(source);
    const destScore = this.workerScore(destination);
    const countGap = source.worlds!.size - destination.worlds!.size;
    const scoreGap = sourceScore - destScore;
    if (countGap < 2 && scoreGap < 4) return;

    const leased = [...source.worlds!].filter(id => leases.get(id) === source.id);
    if (!leased.length) return;
    leased.sort((first, second) => {
      const firstWatched = (this.streams.get(first)?.viewers.size ?? 0) > 0 ? 1 : 0;
      const secondWatched = (this.streams.get(second)?.viewers.size ?? 0) > 0 ? 1 : 0;
      if (firstWatched !== secondWatched) return firstWatched - secondWatched;
      const firstAfter = Math.abs((sourceScore - this.worldCost(first, source)) - (destScore + this.worldCost(first, source)));
      const secondAfter = Math.abs((sourceScore - this.worldCost(second, source)) - (destScore + this.worldCost(second, source)));
      return firstAfter - secondAfter;
    });
    const worldId = leased[0];
    const moveCost = this.worldCost(worldId, source);
    if (countGap < 2 && Math.abs((sourceScore - moveCost) - (destScore + moveCost)) >= scoreGap) return;
    await source.request({ type: 'stop', worldId });
    if (!this.stopping && !destination.draining) {
      destination.pendingStarts.add(worldId);
      await destination.request({ type: 'start', worldId }).finally(() => { destination.pendingStarts.delete(worldId); });
    }
  }

  private receive(worker: WorkerConnection, message: WorkerMessage) {
    switch (message.type) {
      case 'result': worker.receive(message); break;
      case 'telemetry': worker.load = message.load; break;
      case 'ready': {
        worker.worlds = new Set(message.worlds);
        if (message.load) worker.load = message.load;
        for (const id of worker.worlds) worker.pendingStarts.delete(id);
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
