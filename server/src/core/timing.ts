// Where the time of a slow request went: waiting for a database connection, the database itself, or this server.
import { AsyncLocalStorage } from 'node:async_hooks';
import { monitorEventLoopDelay } from 'node:perf_hooks';

interface Spent { at: number; cpu: NodeJS.CpuUsage; queries: number; waited: number; asked: number }
const current = new AsyncLocalStorage<Spent>();
const loop = monitorEventLoopDelay({ resolution: 20 });
let running = 0;
const copy = Math.random().toString(36).slice(2, 6);

export const watchRequest = (go: () => void) => { if (!running++) { loop.enable(); loop.reset(); } current.run({ at: Date.now(), cpu: process.cpuUsage(), queries: 0, waited: 0, asked: 0 }, go); };
export const noteQuery = (waited: number, asked: number) => { const s = current.getStore(); if (s) { s.queries++; s.waited += waited; s.asked += asked; } };
/** One line for a request that took longer than `limit` ms, else nothing. No addresses with search text, no data. */
export function slowLine(method: string, route: string, limit: number): string | null {
  running = Math.max(0, running - 1);
  const s = current.getStore(), took = s ? Date.now() - s.at : 0;
  if (!s || took < limit) return null;
  const cpu = process.cpuUsage(s.cpu);
  return `[slow] ${method} ${route} ${took} ms: ${s.queries} queries, ${s.waited} ms waiting for a connection, ${s.asked} ms in the database; server busy ${Math.round((cpu.user + cpu.system) / 1000)} ms, longest pause ${Math.round(loop.max / 1e6)} ms, ${running + 1} requests at once, copy ${copy} up ${Math.round(process.uptime())} s`;
}
