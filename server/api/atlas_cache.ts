import type { AtlasWorld } from '../../shared/protocol.js';

const atlasLifetimeMs = 5000;

export class AtlasCache {
  private generation = 0;
  private cached?: { worlds: AtlasWorld[]; expiresAt: number };
  private pending?: { generation: number; result: Promise<AtlasWorld[]> };

  constructor(
    private readonly loadAtlas: () => Promise<AtlasWorld[]>,
    private readonly now = () => performance.now(),
  ) {}

  invalidate() {
    this.generation++;
    this.cached = undefined;
  }

  async read(): Promise<AtlasWorld[]> {
    while (true) {
      if (this.cached && this.now() < this.cached.expiresAt) return this.cached.worlds;
      const refresh = this.pending ?? this.refreshAtlas();
      try {
        const worlds = await refresh.result;
        if (refresh.generation === this.generation) return worlds;
      } catch (error) {
        if (refresh.generation === this.generation) throw error;
      }
      // Registration can invalidate a running query. All waiting readers then share a fresh query.
    }
  }

  private refreshAtlas() {
    const generation = this.generation;
    const result = Promise.resolve().then(() => this.loadAtlas()).then(worlds => {
      if (generation === this.generation) this.cached = { worlds, expiresAt: this.now() + atlasLifetimeMs };
      return worlds;
    }).finally(() => { this.pending = undefined; });
    const refresh = { generation, result };
    this.pending = refresh;
    return refresh;
  }
}
