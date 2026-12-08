import { WebSocket } from 'ws';
import type { WorkerCommand, WorkerLoad, WorkerMessage, WorkerRequest } from './worker_messages.js';

type Result = Extract<WorkerMessage, { type: 'result'; ok: true }>['value'];

export class WorkerConnection {
  worlds?: Set<string>;
  load?: WorkerLoad;
  readonly pendingStarts = new Set<string>();
  draining = false;
  alive = true;
  private nextRequest = 0;
  private readonly pending = new Map<number, (error?: Error, value?: Result) => void>();

  constructor(readonly id: string, private readonly socket: WebSocket) {}

  request(command: WorkerCommand): Promise<Result> {
    if (this.socket.readyState !== WebSocket.OPEN || this.pending.size >= 256) {
      return Promise.reject(new Error('Worker is unavailable or busy.'));
    }
    return new Promise((resolve, reject) => {
      const requestId = ++this.nextRequest;
      const timeout = setTimeout(() => finish(new Error('Worker request timed out.')), 8000);
      const finish = (error?: Error, value?: Result) => {
        this.pending.delete(requestId);
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(value);
      };
      this.pending.set(requestId, finish);
      this.socket.send(JSON.stringify({ requestId, command } satisfies WorkerRequest), error => {
        if (error) finish(error);
      });
    });
  }

  receive(message: Extract<WorkerMessage, { type: 'result' }>) {
    this.pending.get(message.requestId)?.(message.ok ? undefined : new Error('Worker could not complete request.'),
      message.ok ? message.value : undefined);
  }

  disconnect() {
    this.socket.terminate();
    for (const finish of this.pending.values()) finish(new Error('Worker disconnected.'));
  }

  checkHeartbeat() {
    if (!this.alive || this.socket.readyState !== WebSocket.OPEN) { this.disconnect(); return; }
    this.alive = false;
    this.socket.ping();
  }
}
