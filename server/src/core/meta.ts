// Entity registry. Every business object in the ERP is declared once here (fields, layout,
// workflow, hooks) and the generic CRUD engine, schema migrator and web UI all work from that.
import type { ActionMeta, ChildMeta, EntityMeta, FieldMeta, FieldType, SessionUser } from '../../../shared/types.ts';
import type { Db } from '../db/adapter.ts';

export interface Ctx {
  db: Db;
  user: SessionUser;
  /** internal calls: bypass permission checks, read-only fields and status locks */
  system?: boolean;
}
export const asSystem = (ctx: Ctx): Ctx => ({ ...ctx, system: true });

export interface ActionResult { message?: string; redirect?: { entity: string; id: number } }
export interface Hooks {
  beforeSave?(ctx: Ctx, rec: any, existing: any | null): Promise<void> | void;
  afterSave?(ctx: Ctx, rec: any, existing: any | null): Promise<void> | void;
  beforeDelete?(ctx: Ctx, existing: any): Promise<void> | void;
  afterDelete?(ctx: Ctx, existing: any): Promise<void> | void;
  actions?: Record<string, (ctx: Ctx, rec: any, payload: any) => Promise<ActionResult | void> | ActionResult | void>;
}
export interface Numbering { field: string; prefix: string | ((rec: any) => string); pad?: number; yearly?: boolean }

type FieldIn = Omit<FieldMeta, 'label'> & { label?: string };
export interface EntityDef extends Omit<EntityMeta, 'fields' | 'table' | 'plural' | 'title' | 'label'> {
  label: string;
  table?: string;
  plural?: string;
  title?: string[];
  fields: FieldIn[];
  numbering?: Numbering;
  hooks?: Hooks;
  /** extra SQL condition applied for portal users (alias t) */
  portalWhere?: string;
  /** reference data that portal users may read without organisation scoping */
  portalRead?: boolean;
}
export interface Entity extends EntityMeta { numbering?: Numbering; hooks: Hooks; portalWhere?: string; portalRead?: boolean }

const registry = new Map<string, Entity>();

export const humanize = (name: string): string =>
  name.replace(/_id$/, '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\b(Etd|Eta|Atd|Ata|Hs|Mbl|Hbl|Mawb|Hawb|Awb|Teu|Vgm|Iata|Scac|Pod|Pol|Sku|Uom|Lr|Fx|Cbm|Imo|Iso|Gl|Po|Url)\b/g, (m) => m.toUpperCase())
    .replace(/\bPct\b/g, '%').replace(/\bNo\b/g, 'No.').replace(/\bQty\b/g, 'Qty');

export function defineEntity(def: EntityDef): Entity {
  const e: Entity = {
    ...def,
    table: def.table ?? def.key,
    plural: def.plural ?? def.label + 's',
    title: def.title ?? (def.fields.some((f) => f.name === 'name') ? ['name'] : [def.fields[0].name]),
    fields: def.fields.map((f) => ({ ...f, label: f.label ?? humanize(f.name) })),
    hooks: def.hooks ?? {},
  };
  if (registry.has(e.key)) throw new Error(`Entity ${e.key} defined twice`);
  registry.set(e.key, e);
  return e;
}

export function entity(key: string): Entity {
  const e = registry.get(key);
  if (!e) throw new Error(`Unknown entity ${key}`);
  return e;
}
export const hasEntity = (key: string) => registry.has(key);
export const allEntities = (): Entity[] => [...registry.values()];
export const field = (e: Entity, name: string) => e.fields.find((f) => f.name === name);

/** Extend hooks after definition (used by service modules that depend on several entities). */
export function addHooks(key: string, hooks: Hooks) {
  const e = entity(key);
  const merge = <K extends 'beforeSave' | 'afterSave'>(k: K) => {
    const a = e.hooks[k], b = hooks[k];
    return a && b ? async (ctx: Ctx, rec: any, ex: any) => { await a(ctx, rec, ex); await b(ctx, rec, ex); } : a ?? b;
  };
  const mergeDel = <K extends 'beforeDelete' | 'afterDelete'>(k: K) => {
    const a = e.hooks[k], b = hooks[k];
    return a && b ? async (ctx: Ctx, ex: any) => { await a(ctx, ex); await b(ctx, ex); } : a ?? b;
  };
  e.hooks = {
    beforeSave: merge('beforeSave'), afterSave: merge('afterSave'),
    beforeDelete: mergeDel('beforeDelete'), afterDelete: mergeDel('afterDelete'),
    actions: { ...e.hooks.actions, ...hooks.actions },
  };
}

/** Strip server-only parts before sending metadata to the browser. */
export function clientMeta(e: Entity, portal: boolean): EntityMeta {
  const { hooks, numbering, portalWhere, portalRead, ...rest } = e;
  if (!portal) return { ...rest, fields: e.fields.filter((f) => !f.secret && !f.hidden) };
  const fields = e.fields.filter((f) => !f.internal && !f.secret && !f.hidden);
  const names = new Set(fields.map((f) => f.name));
  return {
    ...rest,
    fields,
    children: e.children?.filter((c) => !c.internal),
    sections: e.sections?.map((s) => ({ ...s, fields: s.fields.filter((n) => names.has(n)) })).filter((s) => s.fields.length),
    list: e.list?.filter((n) => names.has(n)),
    related: [], docs: e.docs?.filter((d) => d.portal), actions: [],
  };
}

// ---------- compact field builders ----------
type Opt = Partial<FieldIn>;
const mk = (type: FieldType) => (name: string, o: Opt = {}): FieldIn => ({ name, type, ...o });
export const F = {
  str: mk('string'), text: mk('text'), int: mk('int'), num: mk('number'), money: mk('money'),
  date: mk('date'), datetime: mk('datetime'), bool: mk('bool'), json: mk('json'),
  enum: (name: string, options: string[], o: Opt = {}): FieldIn => ({ name, type: 'enum', options, ...o }),
  ref: (name: string, ref: string, o: Opt = {}): FieldIn => ({ name, type: 'ref', ref, ...o }),
};
export const child = (name: string, entityKey: string, fk: string, label: string, o: Partial<ChildMeta> = {}): ChildMeta => ({ name, entity: entityKey, fk, label, ...o });
export const act = (key: string, label: string, o: Partial<ActionMeta> = {}): ActionMeta => ({ key, label, ...o });
