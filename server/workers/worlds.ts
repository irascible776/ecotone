import { advanceWorld } from '../../game/actions.js';
import type { World } from '../../game/world.js';
import type { HistoryEntry, Skill, SpecialistSkill, WorldView } from '../../shared/protocol.js';
import { WorldFeed, type SubscribeToWorld } from '../api/live_world.js';
import { createWorldStores } from '../database/world_store.js';
import { WorkerScheduler } from '../scheduler/worker_scheduler.js';
import { WorldRuntime } from '../scheduler/world_scheduler.js';

export type SkillChange = { requestId: string; botId: string; skill: Skill; additionalSkills?: SpecialistSkill[] };
export type WorldAccess = {
  view(id: string): Promise<WorldView>;
  history(id: string, botId: string, before: number): Promise<HistoryEntry[]>;
  changeSkill(id: string, change: SkillChange): Promise<boolean>;
  subscribe: SubscribeToWorld;
};
type RunningWorld = { runtime: WorldRuntime; feed: WorldFeed };

export class WorkerWorlds implements WorldAccess {
  private readonly stores;
  private readonly scheduler = new WorkerScheduler();
  private readonly worlds = new Map<string, RunningWorld>();
  private readonly opening = new Map<string, Promise<void>>();
  private readonly closing = new Map<string, Promise<void>>();
  private stopping = false;

  constructor(connectionString?: string, workerId?: string, private readonly worldsChanged = () => {}) {
    this.stores = createWorldStores(connectionString, workerId);
  }

  open() { return this.stores.open(); }
  checkDatabaseConnection() { return this.stores.checkConnection(); }
  seedWorld(world: World) { return this.stores.seedWorld(world); }
  worldIds() { return [...this.worlds.keys()]; }
  summary(id: string) { return this.worlds.get(id)?.runtime.summary(); }
  telemetry() {
    const bots: Record<string, number> = {};
    let saves = 0;
    let leaseRenewals = 0;
    let totalSaveMs = 0;
    for (const [id, entry] of this.worlds) {
      bots[id] = entry.runtime.summary().population;
      saves += entry.runtime.metrics.saves;
      leaseRenewals += entry.runtime.metrics.leaseRenewals;
      totalSaveMs += entry.runtime.metrics.totalSaveMs;
    }
    return {
      worlds: this.worlds.size,
      bots,
      saves,
      leaseRenewals,
      avgSaveMs: saves ? Number((totalSaveMs / saves).toFixed(2)) : 0,
    };
  }

  async startWorld(id: string): Promise<void> {
    if (this.stopping) throw new Error('Worker is stopping.');
    const closing = this.closing.get(id);
    if (closing) await closing;
    if (this.stopping) throw new Error('Worker is stopping.');
    if (this.worlds.has(id)) return;
    const existing = this.opening.get(id);
    if (existing) return existing;
    const store = this.stores.forWorld(id);
    const opening = (async () => {
      try {
        const world = await store.load();
        advanceWorld(world, world.time);
        await store.save(world);
        if (this.stopping) throw new Error('Worker is stopping.');
        const feed = new WorldFeed(() => this.worlds.get(id)?.runtime.view());
        const runtime = new WorldRuntime(world, store, () => feed.notify(), this.scheduler, () => {
          void this.stopWorld(id).catch(error => console.error('Unable to release world:', id, error));
        });
        this.worlds.set(id, { runtime, feed });
        runtime.start();
        this.worldsChanged();
      } catch (error) { await store.close(); throw error; }
    })().finally(() => this.opening.delete(id));
    this.opening.set(id, opening);
    return opening;
  }

  async stopWorld(id: string): Promise<void> {
    const opening = this.opening.get(id);
    if (opening) await opening.catch(() => {});
    const existing = this.closing.get(id);
    if (existing) return existing;
    const world = this.worlds.get(id);
    if (!world) return;
    this.worlds.delete(id);
    world.feed.close();
    this.worldsChanged();
    const closing = world.runtime.stop().finally(() => this.closing.delete(id));
    this.closing.set(id, closing);
    return closing;
  }

  private requireWorld(id: string) {
    const world = this.worlds.get(id);
    if (!world) throw new Error('World is unavailable.');
    return world.runtime;
  }

  async view(id: string) { return this.requireWorld(id).view(); }
  async history(id: string, botId: string, before: number) { return this.requireWorld(id).history(botId, before); }
  async changeSkill(id: string, change: SkillChange) {
    return this.requireWorld(id).changeSkill(change.requestId, change.botId, change.skill, change.additionalSkills);
  }
  subscribe: SubscribeToWorld = (id, viewer) => this.worlds.get(id)?.feed.subscribe(viewer);

  async close() {
    this.stopping = true;
    await Promise.allSettled(this.opening.values());
    const stopped = await Promise.allSettled([...this.closing.values(), ...this.worldIds().map(id => this.stopWorld(id))]);
    await this.stores.close();
    const failure = stopped.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
