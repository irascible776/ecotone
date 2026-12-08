import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { WorkerWorlds } from './workers/worlds.js';
import { parseGatewayTargets, readWorkerSecret, workerMessageLimit, type WorkerCommand, type WorkerLoad, type WorkerMessage, type WorkerRequest } from './workers/worker_messages.js';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Workers require DATABASE_URL and GATEWAY_URL or GATEWAY_URLS.');
const gateways = parseGatewayTargets(process.env.GATEWAY_URLS, process.env.GATEWAY_URL);

const workerId = randomUUID();
const secret = readWorkerSecret();
let stopping = false;
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

type GatewayLink = {
  target: URL;
  socket?: WebSocket;
  reconnect?: NodeJS.Timeout;
  reconnectDelay: number;
  subscriptions: Map<string, () => void>;
};
const links: GatewayLink[] = gateways.map(target => ({ target, reconnectDelay: 1000, subscriptions: new Map() }));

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

function send(connection: WebSocket, message: WorkerMessage) {
  if (connection.readyState !== WebSocket.OPEN) return;
  if (connection.bufferedAmount > workerMessageLimit) { connection.terminate(); return; }
  connection.send(JSON.stringify(message));
}

const worlds = new WorkerWorlds(databaseUrl, workerId, () => {
  if (stopping) return;
  const ready: WorkerMessage = { type: 'ready', worlds: worlds.worldIds(), load: readLoad() };
  for (const link of links) if (link.socket) send(link.socket, ready);
});

function executeCommand(link: GatewayLink, connection: WebSocket, command: WorkerCommand) {
  if (stopping) throw new Error('Worker is draining.');
  const id = command.worldId;
  switch (command.type) {
    case 'start': return worlds.startWorld(id);
    case 'stop': return worlds.stopWorld(id);
    case 'view': return worlds.view(id);
    case 'history': return worlds.history(id, command.botId, command.before ?? Infinity);
    case 'changeSkill': return worlds.changeSkill(id, command.change);
    case 'subscribe': {
      if (link.subscriptions.has(id)) return;
      const unsubscribe = worlds.subscribe(id, {
        send: message => send(connection, { type: 'world', worldId: id, message }),
        close: () => {
          link.subscriptions.delete(id);
          send(connection, { type: 'closed', worldId: id });
        },
      });
      if (!unsubscribe) throw new Error('World is unavailable.');
      link.subscriptions.set(id, unsubscribe);
      return;
    }
    case 'unsubscribe':
      link.subscriptions.get(id)?.();
      link.subscriptions.delete(id);
  }
}

function connect(link: GatewayLink) {
  if (stopping) return;
  const connection = new WebSocket(link.target, {
    headers: { authorization: 'Bearer ' + secret, 'x-ecotone-worker-id': workerId },
    handshakeTimeout: 5000, maxPayload: 8192,
  });
  link.socket = connection;
  let heartbeat: NodeJS.Timeout;
  function checkGatewayHeartbeat() {
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => connection.terminate(), 25_000);
  }
  connection.on('open', () => {
    link.reconnectDelay = 1000;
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
      const value = await executeCommand(link, connection, request.command);
      send(connection, { type: 'result', requestId: request.requestId, ok: true, value: value ?? undefined });
    } catch {
      send(connection, { type: 'result', requestId: request.requestId, ok: false });
    }
  });
  connection.on('error', error => console.error(`Gateway connection (${link.target.host}):`, error.message));
  connection.on('close', () => {
    clearTimeout(heartbeat);
    if (link.socket === connection) link.socket = undefined;
    for (const unsubscribe of link.subscriptions.values()) unsubscribe();
    link.subscriptions.clear();
    if (!stopping) {
      link.reconnect = setTimeout(() => connect(link), link.reconnectDelay + Math.random() * 500);
      link.reconnectDelay = Math.min(link.reconnectDelay * 2, 15_000);
    }
  });
}

const health = createServer((request, response) => {
  const gatewaysConnected = links.filter(link => link.socket?.readyState === WebSocket.OPEN).length;
  if (request.method === 'GET' && request.url === '/metrics') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      workerId, worlds: worlds.worldIds().length, gatewaysConnected, gatewaysConfigured: links.length, ...readLoad(),
    }));
    return;
  }
  if (request.method !== 'GET' || request.url !== '/health') { response.writeHead(404).end(); return; }
  const connected = gatewaysConnected > 0 && !stopping;
  response.writeHead(connected ? 200 : 503, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ ok: connected, worlds: worlds.worldIds().length, gatewaysConnected }));
});

async function stop() {
  if (stopping) return;
  stopping = true;
  for (const link of links) {
    clearTimeout(link.reconnect);
    if (link.socket) send(link.socket, { type: 'draining' });
  }
  health.close();
  try { await worlds.close(); }
  finally {
    for (const link of links) link.socket?.terminate();
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void stop().catch(error => { console.error(error); process.exitCode = 1; }); });
}

await worlds.checkDatabaseConnection();
if (!stopping) {
  health.listen(Number(process.env.PORT ?? 4174), process.env.HOST ?? (process.env.RENDER ? '0.0.0.0' : '127.0.0.1'));
  for (const link of links) connect(link);
}
