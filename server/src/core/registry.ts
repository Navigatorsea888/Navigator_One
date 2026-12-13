// Places where a module plugs itself into the application without editing shared files: its menu entries,
// its dashboards, extra HTTP routes, daily housekeeping, demo data and the colour of its statuses.
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/adapter.ts';
import type { Ctx } from './meta.ts';

// ---------- menu ----------
export type NavEntry = [label: string, path: string, entity?: string];
export interface NavAdd { group: string; icon?: string; module?: string; items: NavEntry[]; /** put a new group after this one */ after?: string }
const navAdds: NavAdd[] = [];
/** Add entries to a menu group; a group that does not exist yet is created (give it an icon and a module). */
export function addNav(group: string, items: NavEntry[], opts: { icon?: string; module?: string; after?: string } = {}) { navAdds.push({ group, items, ...opts }); }
export const navAdditions = (): NavAdd[] => navAdds;

// ---------- dashboards ("boards"): tiles, bars and tables worked out on the server, drawn by one generic page ----------
export interface BoardParam { name: string; label: string; type: 'date' | 'ref' | 'enum'; ref?: string; options?: string[]; default?: string | (() => string); refFilter?: Record<string, any> }
export interface BoardTile { label: string; value: string | number | null; format?: 'money' | 'number' | 'percent' | 'text'; hint?: string; tone?: 'good' | 'warn' | 'bad'; to?: string }
export interface BoardBars { title: string; sub?: string; format?: 'money' | 'number' | 'percent'; rows: { label: string; value: number; to?: string }[] }
export interface BoardTable { title: string; sub?: string; columns: { key: string; label: string; type?: 'money' | 'number' | 'int' | 'date' | 'text' | 'percent' | 'status' }[]; /** a row may carry _link: { entity, id } or a path, and _style: 'total' | 'sub' | 'head' */ rows: any[]; empty?: string }
export interface BoardResult { tiles?: BoardTile[]; bars?: BoardBars[]; tables?: BoardTable[]; note?: string; currency?: string }
export interface BoardDef {
  key: string; label: string; description?: string;
  /** who may open it: read access to this module, or to this object when given */
  module: string; entity?: string;
  params?: BoardParam[];
  run(ctx: Ctx, params: Record<string, any>): Promise<BoardResult>;
}
const boards = new Map<string, BoardDef>();
export function addBoard(def: BoardDef) { if (boards.has(def.key)) throw new Error(`Board ${def.key} defined twice`); boards.set(def.key, def); }
export const board = (key: string) => boards.get(key);
export const allBoards = (): BoardDef[] => [...boards.values()];

// ---------- extra HTTP routes ----------
type RouteAdder = (app: FastifyInstance, db: Db) => void;
const routeAdders: RouteAdder[] = [];
/** Routes under /api/ need a signed-in user (req.ctx); routes under /api/public/ do not and must check what they are given. */
export const addRoutes = (fn: RouteAdder) => { routeAdders.push(fn); };
export const routeAdditions = (): RouteAdder[] => routeAdders;

// ---------- housekeeping run once at start and then every hour ----------
type Job = (ctx: Ctx) => Promise<void>;
const jobs: { name: string; run: Job }[] = [];
export const addDaily = (name: string, run: Job) => { jobs.push({ name, run }); };
export async function runDailyJobs(ctx: Ctx) {
  for (const j of jobs) { try { await j.run(ctx); } catch (e) { console.error(`housekeeping "${j.name}" failed`, e); } }
}

// ---------- reference data every installation needs (run at each start; must be safe to repeat) ----------
type Ensure = (db: Db) => Promise<void>;
const ensures: { name: string; run: Ensure }[] = [];
export const addEnsure = (name: string, run: Ensure) => { ensures.push({ name, run }); };
export async function runEnsures(db: Db) { for (const e of ensures) await e.run(db); }

// ---------- finishing touches in memory, once every module is loaded (each starting copy of the server does these) ----------
const finals: (() => void)[] = [];
export const addFinal = (run: () => void) => { finals.push(run); };
export function runFinals() { for (const f of finals.splice(0)) f(); }

// ---------- demo data ----------
export interface DemoKit {
  mk(key: string, data: any): Promise<any>;
  run(key: string, id: number, action: string, payload?: any): Promise<any>;
  /** id of a record by a unique column, e.g. idOf('currency', 'code', 'USD') */
  idOf(table: string, col: string, val: string): Promise<number>;
  /** today plus n days, as YYYY-MM-DD */
  d(offset: number): string;
}
type DemoSeed = (ctx: Ctx, kit: DemoKit) => Promise<void>;
const demoSeeds: { name: string; run: DemoSeed }[] = [];
/** Demo data of a module; runs after the core demo data, in the order the modules are loaded. */
export const addDemoSeed = (name: string, run: DemoSeed) => { demoSeeds.push({ name, run }); };
export const demoSeedAdditions = () => demoSeeds;

// ---------- colour of a status badge ----------
const tones: Record<string, string> = {};
/** gray | blue | amber | teal | green | red */
export const addTones = (map: Record<string, string>) => { Object.assign(tones, map); };
export const toneAdditions = (): Record<string, string> => tones;
