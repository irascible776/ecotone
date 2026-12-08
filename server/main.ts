import express, { type Request, type Response } from 'express';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { createLiveWorld } from './api/live_world.js';
import { AtlasCache } from './api/atlas_cache.js';
import { currentOwner, hashPassword, passwordMatches, signIn, signOut } from './api/account_session.js';
import { FileAccounts, PostgreSqlAccounts } from './database/accounts.js';
import { WorkerWorlds, type WorldAccess } from './workers/worlds.js';
import { WorldRouter } from './workers/world_router.js';
import { readWorkerSecret, workerPath } from './workers/worker_messages.js';
import { createWorld } from '../game/world.js';
import { isSpecialistSkill, skills, startingRoles, startingSpecialistSkills, type AtlasWorld, type EcosystemSetup, type SessionOwner, type Skill, type StarterBotInput, type StartingRole, type StartingSpecialistSkill, type WorldOwner } from '../shared/protocol.js';

const legacyId = 'alder-basin';
const app = express();
const server = createServer(app);
const host = process.env.HOST ?? (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
const localOnly = host === '127.0.0.1' || host === '::1' || host === 'localhost';
const secureCookies = Boolean(process.env.RENDER) || process.env.SECURE_COOKIES === '1';
const port = Number(process.env.PORT ?? 4173);
const connectionString = process.env.DATABASE_URL;
const gatewayMode = process.argv.includes('--gateway');
if (gatewayMode && !connectionString) throw new Error('Gateway requires DATABASE_URL.');
const homeFolder = dirname(resolve(process.env.WORLD_FILE ?? '.local/world.json'));
const accounts = connectionString ? new PostgreSqlAccounts(connectionString) :
  new FileAccounts(resolve(process.env.ACCOUNT_FILE ?? join(homeFolder, 'accounts.json')),
    localOnly && process.env.ADOPT_LOCAL_WORLD === '1');
const directory = new Map<string, WorldOwner | undefined>([[legacyId, undefined]]);
const router = gatewayMode ? new WorldRouter(server, connectionString!, readWorkerSecret(), () => directory.keys()) : undefined;
const localWorlds = gatewayMode ? undefined : new WorkerWorlds(connectionString);
const worlds: WorldAccess = router ?? localWorlds!;
const atlasCache = router ? new AtlasCache(loadAtlas) : undefined;
const live = createLiveWorld(server, (id, viewer) => directory.has(id) ? worlds.subscribe(id, viewer) : undefined);
server.on('upgrade', (request, socket) => {
  if (request.url?.split('?')[0] !== '/live' && (!router || request.url !== workerPath)) socket.destroy();
});
let stopping = false;

async function provisionWorld(id: string) {
  if (localWorlds) await localWorlds.startWorld(id);
  else await router?.ensureWorld(id);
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
const allowWorldCreation = allowRequests(10, 60_000);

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

function parseEcosystemSetup(body: unknown): EcosystemSetup | undefined {
  if (!body || typeof body !== 'object') return;
  const { name, bots } = body as { name?: unknown; bots?: unknown };
  if (name !== undefined && (typeof name !== 'string' || name.trim().length > 40)) return;
  if (!Array.isArray(bots) || bots.length < 2 || bots.length > 6) return;
  const parsedBots: StarterBotInput[] = [];
  for (const item of bots) {
    if (!item || typeof item !== 'object') return;
    const candidate = item as { name?: unknown; sex?: unknown; skill?: unknown; additionalSkills?: unknown };
    if (candidate.name !== undefined && (typeof candidate.name !== 'string' || candidate.name.trim().length > 24)) return;
    if (candidate.sex !== 'male' && candidate.sex !== 'female') return;
    if (!startingRoles.includes(candidate.skill as StartingRole)) return;
    let additionalSkills: StartingSpecialistSkill[] | undefined;
    if (candidate.additionalSkills !== undefined) {
      if (!Array.isArray(candidate.additionalSkills) ||
          !candidate.additionalSkills.every(skill => startingSpecialistSkills.includes(skill as StartingSpecialistSkill))) return;
      additionalSkills = startingSpecialistSkills.filter(skill => skill !== candidate.skill && candidate.additionalSkills && (candidate.additionalSkills as unknown[]).includes(skill));
    }
    parsedBots.push({
      ...(candidate.name !== undefined && candidate.name.trim() ? { name: candidate.name.trim() } : {}),
      sex: candidate.sex,
      skill: candidate.skill as StartingRole,
      ...(additionalSkills?.length ? { additionalSkills } : {}),
    });
  }
  return { ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}), bots: parsedBots };
}

app.get('/health', (_request, response) => {
  response.json({ ok: true, worldReady: router ? router.worldReady(legacyId) : localWorlds?.worldIds().includes(legacyId),
    ...(router && { workers: router.readyWorkers() }) });
});
app.get('/api/session', async (request, response) => { response.json({ owner: await currentOwner(accounts, request) ?? null }); });
app.post('/api/accounts', async (request, response) => {
  if (!allowRegistration(request.ip ?? 'unknown')) { response.sendStatus(429); return; }
  const input = credentials(request);
  if (!input) { response.sendStatus(400); return; }
  const deferWorld = request.body?.deferWorld === true;
  if (deferWorld) {
    const account = await accounts.register({ username: input.username, passwordHash: await hashPassword(input.password), worldId: null });
    if (!account) { response.sendStatus(409); return; }
    const owner: SessionOwner = { username: account.username, worldId: null };
    await signIn(accounts, request, response, owner.username, secureCookies);
    response.status(201).json({ owner });
    return;
  }
  const account = await accounts.register({ username: input.username, passwordHash: await hashPassword(input.password), worldId: 'world-' + randomUUID() });
  if (!account || !account.worldId) { response.sendStatus(409); return; }
  const owner: WorldOwner = { username: account.username, worldId: account.worldId };
  directory.set(owner.worldId, owner);
  atlasCache?.invalidate();
  await provisionWorld(owner.worldId);
  await signIn(accounts, request, response, owner.username, secureCookies);
  response.status(201).json({ owner });
});
app.post('/api/worlds', async (request, response) => {
  if (!allowWorldCreation(request.ip ?? 'unknown')) { response.sendStatus(429); return; }
  const owner = await currentOwner(accounts, request);
  if (!owner) { response.sendStatus(401); return; }
  if (owner.worldId) { response.sendStatus(409); return; }
  const setup = parseEcosystemSetup(request.body);
  if (!setup) { response.sendStatus(400); return; }
  const assigned = await accounts.assignWorld(owner.username, 'world-' + randomUUID(), setup.name);
  if (!assigned) { response.sendStatus(409); return; }
  const world = createWorld(assigned.worldId, setup);
  await (localWorlds ? localWorlds.seedWorld(world) : router!.seedWorld(world));
  directory.set(assigned.worldId, assigned);
  atlasCache?.invalidate();
  await provisionWorld(assigned.worldId);
  response.status(201).json({ owner: assigned });
});
app.post('/api/session', async (request, response) => {
  if (!allowSignIn(request.ip ?? 'unknown')) { response.sendStatus(429); return; }
  const input = credentials(request);
  if (!input) { response.sendStatus(400); return; }
  const account = await accounts.findAccount(input.username);
  if (!await passwordMatches(input.password, account?.passwordHash) || !account) { response.sendStatus(401); return; }
  const owner: SessionOwner = account.worldName ?
    { username: account.username, worldId: account.worldId, worldName: account.worldName } :
    { username: account.username, worldId: account.worldId };
  if (owner.worldId) await provisionWorld(owner.worldId);
  await signIn(accounts, request, response, owner.username, secureCookies);
  response.json({ owner });
});
app.delete('/api/session', async (request, response) => {
  await signOut(accounts, request, response, secureCookies);
  response.sendStatus(204);
});

async function loadAtlas(): Promise<AtlasWorld[]> {
  const summaries = await router?.summaries();
  return [...directory].map(([id, owner]) => ({
    id, name: owner?.worldName ?? (owner ? owner.username + "’s colony" : 'Alder Basin'), owner: owner?.username,
    ...(summaries?.get(id) ?? localWorlds?.summary(id)),
  }));
}

app.get('/api/atlas', async (_request, response) => {
  response.json(await (atlasCache ? atlasCache.read() : loadAtlas()));
});

async function worldFor(request: Request, response: Response): Promise<string | undefined> {
  const id = String(request.params.worldId ?? legacyId);
  if (!directory.has(id)) { response.sendStatus(404); return; }
  if (localWorlds) await localWorlds.startWorld(id);
  return id;
}
app.get(['/api/world', '/api/worlds/:worldId'], async (request, response) => {
  const id = await worldFor(request, response);
  if (id) response.json(await worlds.view(id));
});
app.get(['/api/bots/:id/history', '/api/worlds/:worldId/bots/:id/history'], async (request, response) => {
  const before = request.query.before === undefined ? Infinity : Number(request.query.before);
  if (!(before > 0)) { response.sendStatus(400); return; }
  const id = await worldFor(request, response);
  if (id) response.json(await worlds.history(id, String(request.params.id), before));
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
  const id = await worldFor(request, response);
  if (!id) return;
  try {
    if (!await worlds.changeSkill(id, { requestId, botId: String(request.params.id), skill, additionalSkills })) { response.sendStatus(409); return; }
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
  const outcomes = await Promise.allSettled([localWorlds?.close(), router?.close(), accounts.close()]);
  for (const result of outcomes) {
    if (result.status === 'rejected') { console.error('Unable to close Ecotone cleanly:', result.reason); code = 1; }
  }
  process.exit(code);
}
process.once('SIGINT', () => { void shutdown(); });
process.once('SIGTERM', () => { void shutdown(); });

async function boot() {
  await accounts.open();
  for (const owner of await accounts.listWorlds()) directory.set(owner.worldId, owner);
  await router?.open();
  if (localWorlds) {
    await localWorlds.open();
    await localWorlds.startWorld(legacyId);
    for (const id of directory.keys()) {
      if (id !== legacyId) await localWorlds.startWorld(id).catch(error => console.error('Unable to restore world', id, error));
    }
  }
  if (!stopping) server.listen(port, host, () => console.log('Ecotone listening at http://' + host + ':' + port));
}
void boot().catch(error => { console.error('Unable to start Ecotone:', error); void shutdown(1); });
