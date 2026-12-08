import type { HistoryEntry, WorldMessage, WorldView } from '../../shared/protocol.js';
import type { SkillChange } from './worlds.js';

export const workerPath = '/internal/worker';
export const workerMessageLimit = 1_000_000;

export type WorkerCommand =
  | { type: 'start' | 'stop' | 'view' | 'subscribe' | 'unsubscribe'; worldId: string }
  | { type: 'history'; worldId: string; botId: string; before?: number }
  | { type: 'changeSkill'; worldId: string; change: SkillChange };

export type WorkerLoad = {
  bots: Record<string, number>;
  lagP99Ms: number;
  rssMb: number;
  saves: number;
  leaseRenewals: number;
  avgSaveMs: number;
};

type WorkerResult = WorldView | HistoryEntry[] | boolean | undefined;
export type WorkerRequest = { requestId: number; command: WorkerCommand };
export type WorkerMessage =
  | { type: 'ready'; worlds: string[]; load?: WorkerLoad }
  | { type: 'telemetry'; load: WorkerLoad }
  | { type: 'draining' }
  | { type: 'result'; requestId: number; ok: true; value?: WorkerResult }
  | { type: 'result'; requestId: number; ok: false }
  | { type: 'world'; worldId: string; message: WorldMessage }
  | { type: 'closed'; worldId: string };

export function readWorkerSecret() {
  const secret = process.env.WORKER_SECRET;
  if (!secret || !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) throw new Error('Set WORKER_SECRET to a random secret of at least 32 characters.');
  return secret;
}

const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Parses comma-separated GATEWAY_URLS (falling back to GATEWAY_URL) into deduplicated WebSocket endpoints. */
export function parseGatewayTargets(gatewayUrlsEnv?: string, gatewayUrlEnv?: string): URL[] {
  const configured = (gatewayUrlsEnv ?? '').split(',').map(part => part.trim()).filter(Boolean);
  const rawList = configured.length ? configured : (gatewayUrlEnv?.trim() ? [gatewayUrlEnv.trim()] : []);
  if (!rawList.length) throw new Error('Workers require DATABASE_URL and GATEWAY_URL or GATEWAY_URLS.');
  const unique = new Map<string, URL>();
  for (const raw of rawList) {
    const target = new URL(workerPath, raw);
    if (target.protocol === 'https:') target.protocol = 'wss:';
    if (target.protocol === 'http:' && localHosts.has(target.hostname)) target.protocol = 'ws:';
    if (target.protocol !== 'wss:' && !(target.protocol === 'ws:' && localHosts.has(target.hostname))) {
      throw new Error('Use an HTTPS gateway URL outside local development.');
    }
    unique.set(target.href, target);
  }
  return [...unique.values()];
}
