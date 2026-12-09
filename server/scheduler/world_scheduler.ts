import { gameDay } from "../../game/settings.js";
import { WorkerScheduler } from "./worker_scheduler.js";
import { advanceWorld, assignSkill, matchesSkillAssignment } from "../../game/actions.js";
import { publicWorld, type World } from "../../game/world.js";
import { type HistoryEntry, type Skill, type SpecialistSkill, type WorldView } from "../../shared/protocol.js";
import { historyMemoryLimit, type WorldStore } from "../database/world_store.js";

export type RuntimeMetrics = {
  saves: number;
  leaseRenewals: number;
  totalSaveMs: number;
  lastSaveMs: number;
  viewBuilds: number;
  totalViewMs: number;
};

export class WorldRuntime {
  private queue = Promise.resolve();
  private persistQueue = Promise.resolve();
  private checkpointInFlight = false;
  private closed = false;
  private safeToSave = true;
  private dirty = false;
  private cachedView?: { revision: number; view: WorldView };
  private nextCheckpoint: number;
  private readonly clockOrigin: number;
  readonly metrics: RuntimeMetrics = { saves: 0, leaseRenewals: 0, totalSaveMs: 0, lastSaveMs: 0, viewBuilds: 0, totalViewMs: 0 };

  constructor(private world: World, private readonly store: WorldStore, private readonly onWorldChange: () => void, private readonly scheduler = new WorkerScheduler(), private readonly onWorldUnavailable = () => {}, private readonly checkpointMs = 10_000) {
    this.clockOrigin=Date.now()-world.time;
    this.nextCheckpoint=Date.now()+this.checkpointMs;
  }
  summary() { return { population: this.world.bots.length, day: 1 + Math.floor(this.world.time / gameDay) }; }
  view(): WorldView {
    const serverTime = this.clockOrigin + this.world.time;
    if (this.cachedView?.revision === this.world.revision) {
      return { ...this.cachedView.view, serverTime };
    }
    const start = performance.now();
    const built = publicWorld(this.world, serverTime);
    this.metrics.viewBuilds++;
    this.metrics.totalViewMs += performance.now() - start;
    this.cachedView = { revision: this.world.revision, view: built };
    return built;
  }
  async history(botId: string, before = Infinity): Promise<HistoryEntry[]> {
    const page: HistoryEntry[] = [];
    for (let index = this.world.history.length - 1; index >= 0 && page.length < 40; index--) {
      const entry = this.world.history[index];
      if (entry.botId === botId && entry.id < before) page.push(entry);
    }
    if (page.length < 40 && this.store.history) {
      const oldestInMemory = this.world.history[0]?.id ?? Infinity;
      const dbUpper = Math.min(before, oldestInMemory);
      if (dbUpper > 0) {
        const older = await this.store.history(botId, dbUpper, 40 - page.length);
        page.push(...older);
      }
    }
    return page;
  }
  start(): void { this.scheduleWake(); }

  private runInOrder<T>(operation:()=>Promise<T>): Promise<T> {
    const result=this.queue.then(operation);
    this.queue=result.then(()=>{},()=>{});
    return result;
  }

  private runDueEvents(): void {
    const steps=advanceWorld(this.world,Date.now()-this.clockOrigin,250);
    if (steps) {
      this.dirty = true;
      this.cachedView = undefined;
      this.onWorldChange();
    }
  }

  private enqueueCheckpoint(): void {
    if (this.checkpointInFlight || this.closed) return;
    const shouldSave = this.dirty || !this.store.renewLease;
    const snapshot = shouldSave ? structuredClone(this.world) : undefined;
    this.checkpointInFlight = true;
    const job = this.persistQueue.then(async () => {
      if (!this.safeToSave) return;
      const start = performance.now();
      if (snapshot) {
        await this.store.save(snapshot);
        this.metrics.saves++;
        if (this.world.revision === snapshot.revision) this.dirty = false;
        if (this.world.history.length > historyMemoryLimit) {
          this.world.history.splice(0, this.world.history.length - historyMemoryLimit);
        }
      } else {
        await this.store.renewLease!();
        this.metrics.leaseRenewals++;
      }
      const elapsed = performance.now() - start;
      this.metrics.lastSaveMs = elapsed;
      this.metrics.totalSaveMs += elapsed;
    });
    this.persistQueue = job.catch(error => this.handleSaveFailure(error)).finally(() => {
      this.checkpointInFlight = false;
    });
  }

  private scheduleWake(): void {
    if (this.closed) return;
    const nextEvent=(this.world.events[0]?.due??Infinity)+this.clockOrigin;
    this.scheduler.wakeAt(this.world.id, Math.min(nextEvent, this.nextCheckpoint), () => {
      void this.runInOrder(async()=>{
        if (this.closed) return;
        this.runDueEvents();
        if (Date.now()>=this.nextCheckpoint) {
          this.nextCheckpoint=Date.now()+this.checkpointMs;
          this.enqueueCheckpoint();
        }
      }).finally(()=>this.scheduleWake());
    });
  }

  private handleSaveFailure(error: unknown): void {
    console.error("World could not be saved:",error);
    this.markUnavailable();
  }

  private markUnavailable() {
    this.safeToSave = false;
    if (this.closed) return;
    this.closed = true;
    this.scheduler.cancel(this.world.id);
    this.onWorldUnavailable();
  }

  changeSkill(requestId: string, botId: string, skill: Skill, additionalSkills?: SpecialistSkill[]): Promise<boolean> {
    return this.runInOrder(async()=>{
      await this.persistQueue;
      if (this.closed) throw new Error("The world is unavailable.");
      this.runDueEvents();
      const previous=this.world.ownerCommands[requestId];
      if (previous) return matchesSkillAssignment(previous, botId, skill, additionalSkills);
      const next=structuredClone(this.world);
      if (!assignSkill(next,requestId,botId,skill,additionalSkills)) return false;
      const start = performance.now();
      try { await this.store.save(next); }
      catch (error) {
        // An interrupted commit can have succeeded. Reload from storage before running again.
        this.handleSaveFailure(error);
        throw error;
      }
      this.metrics.saves++;
      this.metrics.lastSaveMs = performance.now() - start;
      this.metrics.totalSaveMs += this.metrics.lastSaveMs;
      this.world=next;
      this.dirty = false;
      this.cachedView = undefined;
      this.onWorldChange();
      this.scheduleWake();
      return true;
    });
  }

  async stop(): Promise<void> {
    this.closed=true;
    this.scheduler.cancel(this.world.id);
    await this.queue;
    await this.persistQueue;
    try {
      if (this.safeToSave) {
        this.runDueEvents();
        if (this.dirty || !this.store.renewLease) {
          await this.store.save(this.world);
          this.dirty = false;
        }
      }
    } finally { await this.store.close(); }
  }
}
