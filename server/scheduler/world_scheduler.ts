import { gameDay } from "../../game/settings.js";
import { WorkerScheduler } from "./worker_scheduler.js";
import { advanceWorld, assignSkill, matchesSkillAssignment } from "../../game/actions.js";
import { publicWorld, type World } from "../../game/world.js";
import { type Skill, type SpecialistSkill } from "../../shared/protocol.js";
import type { WorldStore } from "../database/world_store.js";

export class WorldRuntime {
  private queue = Promise.resolve();
  private closed = false;
  private safeToSave = true;
  private nextCheckpoint: number;
  private readonly clockOrigin: number;
  private readonly checkpointMs = 10_000;

  constructor(private world: World, private readonly store: WorldStore, private readonly onWorldChange: () => void, private readonly scheduler = new WorkerScheduler(), private readonly onWorldUnavailable = () => {}) {
    this.clockOrigin=Date.now()-world.time;
    this.nextCheckpoint=Date.now()+this.checkpointMs;
  }
  summary() { return { population: this.world.bots.length, day: 1 + Math.floor(this.world.time / gameDay) }; }
  view() { return publicWorld(this.world,this.clockOrigin+this.world.time); }
  history(botId: string, before=Infinity) {
    return this.world.history.filter(entry=>entry.botId===botId && entry.id<before).slice(-40).reverse();
  }
  start(): void { this.scheduleWake(); }

  private runInOrder<T>(operation:()=>Promise<T>): Promise<T> {
    const result=this.queue.then(operation);
    this.queue=result.then(()=>{},()=>{});
    return result;
  }

  private runDueEvents(): void {
    const steps=advanceWorld(this.world,Date.now()-this.clockOrigin,250);
    if (steps) this.onWorldChange();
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
          await this.store.save(this.world);
        }
      }).catch(error=>this.handleSaveFailure(error)).finally(()=>this.scheduleWake());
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
      if (this.closed) throw new Error("The world is unavailable.");
      this.runDueEvents();
      const previous=this.world.ownerCommands[requestId];
      if (previous) return matchesSkillAssignment(previous, botId, skill, additionalSkills);
      const next=structuredClone(this.world);
      if (!assignSkill(next,requestId,botId,skill,additionalSkills)) return false;
      try { await this.store.save(next); }
      catch (error) {
        // An interrupted commit can have succeeded. Reload from storage before running again.
        this.handleSaveFailure(error);
        throw error;
      }
      this.world=next;
      this.onWorldChange();
      this.scheduleWake();
      return true;
    });
  }

  async stop(): Promise<void> {
    this.closed=true;
    this.scheduler.cancel(this.world.id);
    await this.queue;
    try {
      if (this.safeToSave) {
        this.runDueEvents();
        await this.store.save(this.world);
      }
    } finally { await this.store.close(); }
  }
}
