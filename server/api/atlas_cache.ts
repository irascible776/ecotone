import type { AtlasWorld } from '../../shared/protocol.js';

const atlasLifetimeMs = 5000;

export class AtlasCache<T = AtlasWorld[]> {
  private generation = 0;
  private cached?: { value: T; expiresAt: number };
  private pending?: { generation: number; result: Promise<T> };
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly loadAtlas: () => Promise<T>,
    private readonly now = () => performance.now(),
  ) {}

  invalidate() {
    this.generation++;
    this.cached = undefined;
  }

  metrics() {
    return { hits: this.hits, misses: this.misses };
  }

  async read(): Promise<T> {
    while (true) {
      if (this.cached && this.now() < this.cached.expiresAt) {
        this.hits++;
        return this.cached.value;
      }
      const refresh = this.pending ?? this.refreshAtlas();
      try {
        const value = await refresh.result;
        if (refresh.generation === this.generation) return value;
      } catch (error) {
        if (refresh.generation === this.generation) throw error;
      }
      // Registration can invalidate a running query. All waiting readers then share a fresh query.
    }
  }

  private refreshAtlas() {
    this.misses++;
    const generation = this.generation;
    const result = Promise.resolve().then(() => this.loadAtlas()).then(value => {
      if (generation === this.generation) this.cached = { value, expiresAt: this.now() + atlasLifetimeMs };
      return value;
    }).finally(() => { this.pending = undefined; });
    const refresh = { generation, result };
    this.pending = refresh;
    return refresh;
  }
}
