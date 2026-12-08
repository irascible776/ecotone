import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { WorkerWorlds } from './workers/worlds.js';
import { readWorkerSecret, workerMessageLimit, workerPath, type WorkerCommand, type WorkerLoad, type WorkerMessage, type WorkerRequest } from './workers/worker_messages.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !process.env.GATEWAY_URL) throw new Error('Workers require DATABASE_URL and GATEWAY_URL.');
const gateway = new URL(workerPath, process.env.GATEWAY_URL);
if (gateway.protocol === 'https:') gateway.protocol = 'wss:';
if (gateway.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(gateway.hostname)) gateway.protocol = 'ws:';
if (gateway.protocol !== 'wss:' && !(gateway.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(gateway.hostname))) {
  throw new Error('Use an HTTPS gateway URL outside local development.');
}

const workerId = randomUUID();
const secret = readWorkerSecret();
let currentConnection: WebSocket | undefined;
let reconnect: NodeJS.Timeout | undefined;
let stopping = false;
let reconnectDelay = 1000;
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

function readLoad(resetDelay = false): WorkerLoad {
  const stats = worlds.telemetry();
  const p99 = Number.isFinite(loopDelay.percentile(99)) ? Number((loopDelay.percentile(99) / 1e6).toFixed(2)) : 0;
  if (resetDelay) loopDelay.reset();
  return {
    ...stats,
    lagP99Ms: p99,
    rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  };
}

const worlds = new WorkerWorlds(databaseUrl, workerId, () => {
  if (!stopping && currentConnection) send(currentConnection, { type: 'ready', worlds: worlds.worldIds(), load: readLoad() });
});

function send(connection: WebSocket, message: WorkerMessage) {
  if (connection.readyState !== WebSocket.OPEN) return;
  if (connection.bufferedAmount > workerMessageLimit) { connection.terminate(); return; }
  connection.send(JSON.stringify(message));
}

function executeCommand(connection: WebSocket, subscriptions: Map<string, () => void>, command: WorkerCommand) {
  if (stopping) throw new Error('Worker is draining.');
  const id = command.worldId;
  switch (command.type) {
    case 'start': return worlds.startWorld(id);
    case 'stop': return worlds.stopWorld(id);
    case 'view': return worlds.view(id);
    case 'history': return worlds.history(id, command.botId, command.before ?? Infinity);
    case 'changeSkill': return worlds.changeSkill(id, command.change);
    case 'subscribe': {
      if (subscriptions.has(id)) return;
      const unsubscribe = worlds.subscribe(id, {
        send: message => send(connection, { type: 'world', worldId: id, message }),
        close: () => {
          subscriptions.delete(id);
          send(connection, { type: 'closed', worldId: id });
        },
      });
      if (!unsubscribe) throw new Error('World is unavailable.');
      subscriptions.set(id, unsubscribe);
      return;
    }
    case 'unsubscribe':
      subscriptions.get(id)?.();
      subscriptions.delete(id);
  }
}

function connect() {
  if (stopping) return;
  const connection = new WebSocket(gateway, {
    headers: { authorization: 'Bearer ' + secret, 'x-ecotone-worker-id': workerId },
    handshakeTimeout: 5000, maxPayload: 8192,
  });
  currentConnection = connection;
  const subscriptions = new Map<string, () => void>();
  let heartbeat: NodeJS.Timeout;
  function checkGatewayHeartbeat() {
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => connection.terminate(), 25_000);
  }
  connection.on('open', () => {
    reconnectDelay = 1000;
    checkGatewayHeartbeat();
    send(connection, { type: 'ready', worlds: worlds.worldIds(), load: readLoad() });
  });
  connection.on('ping', () => {
    checkGatewayHeartbeat();
    send(connection, { type: 'telemetry', load: readLoad(true) });
  });
  connection.on('message', async data => {
    let request: WorkerRequest;
    try { request = JSON.parse(data.toString()) as WorkerRequest; }
    catch { connection.terminate(); return; }
    try {
      const value = await executeCommand(connection, subscriptions, request.command);
      send(connection, { type: 'result', requestId: request.requestId, ok: true, value: value ?? undefined });
    } catch {
      send(connection, { type: 'result', requestId: request.requestId, ok: false });
    }
  });
  connection.on('error', error => console.error('Gateway connection:', error.message));
  connection.on('close', () => {
    clearTimeout(heartbeat);
    for (const unsubscribe of subscriptions.values()) unsubscribe();
    if (!stopping) {
      reconnect = setTimeout(connect, reconnectDelay + Math.random() * 500);
      reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
    }
  });
}

const health = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/metrics') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ workerId, worlds: worlds.worldIds().length, ...readLoad() }));
    return;
  }
  if (request.method !== 'GET' || request.url !== '/health') { response.writeHead(404).end(); return; }
  const connected = currentConnection?.readyState === WebSocket.OPEN && !stopping;
  response.writeHead(connected ? 200 : 503, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ ok: connected, worlds: worlds.worldIds().length }));
});

async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(reconnect);
  if (currentConnection) send(currentConnection, { type: 'draining' });
  health.close();
  try { await worlds.close(); }
  finally { currentConnection?.terminate(); }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void stop().catch(error => { console.error(error); process.exitCode = 1; }); });
}

await worlds.checkDatabaseConnection();
if (!stopping) {
  health.listen(Number(process.env.PORT ?? 4174), process.env.HOST ?? (process.env.RENDER ? '0.0.0.0' : '127.0.0.1'));
  connect();
}
