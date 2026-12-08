export class WorkerScheduler {
  private readonly wakes = new Map<string, { at: number; run: () => void }>();
  private timer?: NodeJS.Timeout;
  private timerAt?: number;

  wakeAt(worldId: string, at: number, run: () => void): void {
    this.wakes.set(worldId, { at, run });
    this.arm();
  }
  cancel(worldId: string): void {
    this.wakes.delete(worldId);
    this.arm();
  }
  private arm(): void {
    let next = Infinity;
    for (const wake of this.wakes.values()) next = Math.min(next, wake.at);
    if (next === this.timerAt) return;
    clearTimeout(this.timer);
    this.timerAt = next;
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => {
      this.timerAt = undefined;
      const now = Date.now();
      const ready = [...this.wakes].filter(([, wake]) => wake.at <= now);
      for (const [worldId] of ready) this.wakes.delete(worldId);
      for (const [, wake] of ready) wake.run();
      this.arm();
    }, Math.max(0, next - Date.now()));
  }
}
