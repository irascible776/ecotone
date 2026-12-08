import express, { type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { createLiveWorld } from './api/live_world.js';
import { currentOwner, hashPassword, passwordMatches, signIn, signOut } from './api/account_session.js';
import { FileAccounts, PostgreSqlAccounts } from './database/accounts.js';
import { createWorldStores } from './database/world_store.js';
import { advanceWorld } from '../game/actions.js';
import { WorldRuntime } from './scheduler/world_scheduler.js';
import { WorkerScheduler } from './scheduler/worker_scheduler.js';
import { isSpecialistSkill, skills, type AtlasWorld, type Skill, type WorldOwner } from '../shared/protocol.js';

const legacyId = 'alder-basin';
const app = express();
const server = createServer(app);
const host = process.env.HOST ?? (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
const localOnly = host === '127.0.0.1' || host === '::1' || host === 'localhost';
const secureCookies = Boolean(process.env.RENDER) || process.env.SECURE_COOKIES === '1';
const port = Number(process.env.PORT ?? 4173);
const connectionString = process.env.DATABASE_URL;
const homeFolder = dirname(resolve(process.env.WORLD_FILE ?? '.local/world.json'));
const accounts = connectionString ? new PostgreSqlAccounts(connectionString) :
  new FileAccounts(resolve(process.env.ACCOUNT_FILE ?? join(homeFolder, 'accounts.json')),
    localOnly && process.env.ADOPT_LOCAL_WORLD === '1');
const stores = createWorldStores(connectionString);
const scheduler = new WorkerScheduler();
const worlds = new Map<string, WorldRuntime>();
const directory = new Map<string, WorldOwner | undefined>([[legacyId, undefined]]);
const opening = new Map<string, Promise<WorldRuntime>>();
const live = createLiveWorld(server, id => worlds.get(id));
let stopping = false;

function openWorld(id: string): Promise<WorldRuntime> {
  const runtime = worlds.get(id);
  if (runtime) return Promise.resolve(runtime);
  const existing = opening.get(id);
  if (existing) return existing;
  const store = stores.forWorld(id);
  const load = store.load().then(async world => {
    if (stopping) throw new Error('Ecotone is closing.');
    advanceWorld(world, world.time);
    await store.save(world);
    if (stopping) throw new Error('Ecotone is closing.');
    const runtime = new WorldRuntime(world, store, () => live.notify(id), scheduler);
    worlds.set(id, runtime);
    runtime.start();
    return runtime;
  }).catch(async error => { await store.close(); throw error; }).finally(() => opening.delete(id));
  opening.set(id, load);
  return load;
}

function allowRequests(limit: number, windowMs: number) {
  const buckets = new Map<string, { until: number; hits: number }>();
  return (ip: string) => {
    const now = Date.now();
    let bucket = buckets.get(ip);
    if (!bucket || bucket.until <= now) {
      if (buckets.size >= 2048) for (const [key, entry] of buckets) if (entry.until <= now) buckets.delete(key);
      if (buckets.size >= 2048 && !buckets.has(ip)) return false;
      bucket = { until: now + windowMs, hits: 0 };
      buckets.set(ip, bucket);
    }
    return ++bucket.hits <= limit;
  };
}
const allowApi = allowRequests(100, 10_000);
const allowSignIn = allowRequests(10, 60_000);
const allowRegistration = allowRequests(5, 60_000);

if (process.env.RENDER) app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use('/api', (request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  if (!allowApi(request.ip ?? 'unknown')) { response.sendStatus(429); return; }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    const origin = request.get('origin');
    if (origin && origin !== request.protocol + '://' + request.get('host')) { response.sendStatus(403); return; }
  }
  next();
});
app.use(express.json({ limit: '8kb' }));

function credentials(request: Request): { username: string; password: string } | undefined {
  const { username, password } = request.body ?? {};
  if (typeof username !== 'string' || typeof password !== 'string' || password.length < 8 || password.length > 128) return;
  const handle = username.trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{2,23}$/.test(handle)) return { username: handle, password };
}

app.get('/health', (_request, response) => { response.json({ ok: true, worldReady: worlds.has(legacyId) }); });
app.get('/api/session', async (request, response) => { response.json({ owner: await currentOwner(accounts, request) ?? null }); });
app.post('/api/accounts', async (request, response) => {
  if (!allowRegistration(request.ip ?? 'unknown')) { response.sendStatus(429); return; }
  const input = credentials(request);
  if (!input) { response.sendStatus(400); return; }
  const account = await accounts.register({ username: input.username, passwordHash: await hashPassword(input.password), worldId: 'world-' + randomUUID() });
  if (!account) { response.sendStatus(409); return; }
  const owner = { username: account.username, worldId: account.worldId };
  directory.set(owner.worldId, owner);
  await openWorld(owner.worldId);
  await signIn(accounts, request, response, owner.username, secureCookies);
  response.status(201).json({ owner });
});
app.post('/api/session', async (request, response) => {
  if (!allowSignIn(request.ip ?? 'unknown')) { response.sendStatus(429); return; }
  const input = credentials(request);
  if (!input) { response.sendStatus(400); return; }
  const account = await accounts.findAccount(input.username);
  if (!await passwordMatches(input.password, account?.passwordHash) || !account) { response.sendStatus(401); return; }
  const owner = { username: account.username, worldId: account.worldId };
  await openWorld(owner.worldId);
  await signIn(accounts, request, response, owner.username, secureCookies);
  response.json({ owner });
});
app.delete('/api/session', async (request, response) => {
  await signOut(accounts, request, response, secureCookies);
  response.sendStatus(204);
});

app.get('/api/atlas', (_request, response) => {
  const atlas: AtlasWorld[] = [...directory].map(([id, owner]) => ({
    id, name: owner ? owner.username + "’s colony" : 'Alder Basin', owner: owner?.username, ...worlds.get(id)?.summary(),
  }));
  response.json(atlas);
});

async function worldFor(request: Request, response: Response): Promise<WorldRuntime | undefined> {
  const id = String(request.params.worldId ?? legacyId);
  if (!directory.has(id)) { response.sendStatus(404); return; }
  try { return await openWorld(id); }
  catch { response.sendStatus(503); }
}
app.get(['/api/world', '/api/worlds/:worldId'], async (request, response) => {
  const runtime = await worldFor(request, response);
  if (runtime) response.json(runtime.view());
});
app.get(['/api/bots/:id/history', '/api/worlds/:worldId/bots/:id/history'], async (request, response) => {
  const before = request.query.before === undefined ? Infinity : Number(request.query.before);
  if (!(before > 0)) { response.sendStatus(400); return; }
  const runtime = await worldFor(request, response);
  if (runtime) response.json(runtime.history(String(request.params.id), before));
});
app.post(['/api/bots/:id/skill', '/api/worlds/:worldId/bots/:id/skill'], async (request, response) => {
  const owner = await currentOwner(accounts, request);
  if (!owner) { response.sendStatus(401); return; }
  if (owner.worldId !== String(request.params.worldId ?? legacyId)) { response.sendStatus(403); return; }
  const { skill, requestId, additionalSkills } = request.body ?? {};
  if (!skills.includes(skill as Skill) || typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId) ||
      (additionalSkills !== undefined && (!Array.isArray(additionalSkills) || !additionalSkills.every(isSpecialistSkill)))) {
    response.sendStatus(400); return;
  }
  const runtime = await worldFor(request, response);
  if (!runtime) return;
  try {
    if (!await runtime.changeSkill(requestId, String(request.params.id), skill, additionalSkills)) { response.sendStatus(409); return; }
    response.json({ ok: true });
  } catch { response.sendStatus(503); }
});
app.use(express.static(resolve('dist/web')));
app.use((error: { status?: number }, _request: Request, response: Response, _next: express.NextFunction) => {
  const status = error.status === 400 || error.status === 413 ? error.status : 503;
  response.sendStatus(status);
});

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  live.close();
  server.close();
  await Promise.allSettled(opening.values());
  const outcomes = await Promise.allSettled([...worlds.values()].map(runtime => runtime.stop()));
  const storesClosed = await Promise.allSettled([stores.close(), accounts.close()]);
  for (const result of [...outcomes, ...storesClosed]) {
    if (result.status === 'rejected') { console.error('Unable to close Ecotone cleanly:', result.reason); code = 1; }
  }
  process.exit(code);
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });

async function boot() {
  await accounts.open();
  for (const owner of await accounts.listWorlds()) directory.set(owner.worldId, owner);
  await openWorld(legacyId);
  for (const id of directory.keys()) {
    if (id !== legacyId) await openWorld(id).catch(error => console.error('Unable to restore world', id, error));
  }
  if (!stopping) server.listen(port, host, () => console.log('Ecotone listening at http://' + host + ':' + port));
}
void boot().catch(error => { console.error('Unable to start Ecotone:', error); void shutdown(1); });
