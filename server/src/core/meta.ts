// Entity registry. Every business object in the ERP is declared once here (fields, layout,
// workflow, hooks) and the generic CRUD engine, schema migrator and web UI all work from that.
import type { ActionMeta, ChildMeta, DocMeta, EntityMeta, FieldMeta, FieldType, RelatedMeta, SectionMeta, SessionUser, ViewMeta } from '../../../shared/types.ts';
import type { Db } from '../db/adapter.ts';

export interface Ctx {
  db: Db;
  user: SessionUser;
  /** internal calls: bypass permission checks, read-only fields and status locks */
  system?: boolean;
  /** a change made by an automation rule: it does not set off webhooks or further rules */
  quiet?: boolean;
  /** printing: the branch of the record, whose legal entity (when it is one) heads the document */
  printBranchId?: number | null;
}
export const asSystem = (ctx: Ctx): Ctx => ({ ...ctx, system: true });

export interface ActionResult {
  message?: string; redirect?: { entity: string; id: number };
  /** the action did not run: it waits for something (an approval) */
  held?: boolean;
  /** something the user must copy now because it is never shown again (a new API key), or a text to take elsewhere */
  reveal?: { title: string; text: string; note?: string };
}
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

/** The plural a list is headed with when the object does not give one: Query → Queries, Address → Addresses. */
export const pluralOf = (label: string): string =>
  /[^aeiou]y$/i.test(label) ? label.slice(0, -1) + 'ies' : /(s|x|z|ch|sh)$/i.test(label) ? label + 'es' : label + 's';

export function defineEntity(def: EntityDef): Entity {
  const e: Entity = {
    ...def,
    table: def.table ?? def.key,
    plural: def.plural ?? pluralOf(def.label),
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
  // a second handler for the same action runs after the first; what they return is combined
  const actions: NonNullable<Hooks['actions']> = { ...e.hooks.actions };
  for (const [k, fn] of Object.entries(hooks.actions ?? {})) {
    const prev: typeof fn | undefined = actions[k];
    actions[k] = prev ? async (ctx, rec, payload) => { const a = await prev(ctx, rec, payload); const b = await fn(ctx, rec, payload); return a || b ? { ...(a ?? {}), ...(b ?? {}) } : undefined; } : fn;
  }
  e.hooks = {
    beforeSave: merge('beforeSave'), afterSave: merge('afterSave'),
    beforeDelete: mergeDel('beforeDelete'), afterDelete: mergeDel('afterDelete'),
    actions,
  };
}

const blockOf = new Set<string>(); // objects whose single block of fields extend() turned into a section
/** Add to an entity that another module defined (new fields, actions, documents, tabs), without touching that module. */
export function extend(key: string, add: {
  fields?: FieldIn[]; actions?: ActionMeta[]; docs?: DocMeta[]; children?: ChildMeta[]; related?: RelatedMeta[]; views?: ViewMeta[];
  /** new sections, appended */ sections?: SectionMeta[]; /** field names appended to existing sections, by section title */ into?: Record<string, string[]>;
  list?: string[]; capture?: boolean;
}) {
  const e = entity(key);
  for (const f of add.fields ?? []) {
    if (field(e, f.name)) throw new Error(`${key}.${f.name} defined twice`);
    e.fields.push({ ...f, label: f.label ?? humanize(f.name) });
  }
  if (add.actions) e.actions = [...(e.actions ?? []), ...add.actions];
  if (add.docs) e.docs = [...(e.docs ?? []), ...add.docs];
  if (add.children) e.children = [...(e.children ?? []), ...add.children];
  if (add.related) e.related = [...(e.related ?? []), ...add.related];
  if (add.views) e.views = [...(e.views ?? []), ...add.views];
  // An object that never named its sections shows every field as one block. Keep that block once somebody adds a
  // section to it, and keep putting there the fields other modules add without saying where they go.
  const placed = new Set([...(add.sections ?? []).flatMap((s) => s.fields), ...Object.values(add.into ?? {}).flat()]);
  if (add.sections && !e.sections) {
    e.sections = [{ title: '', tab: 'General', fields: e.fields.filter((f) => !f.hidden && !placed.has(f.name)).map((f) => f.name) }];
    blockOf.add(key);
  } else if (blockOf.has(key)) {
    e.sections![0].fields.push(...(add.fields ?? []).filter((f) => !f.hidden && !placed.has(f.name)).map((f) => f.name));
  }
  if (add.sections) e.sections = [...e.sections!, ...add.sections];
  for (const [title, names] of Object.entries(add.into ?? {})) {
    const s = e.sections?.find((x) => x.title === title);
    if (!s) throw new Error(`${key} has no section "${title}"`);
    s.fields.push(...names);
  }
  if (add.list) e.list = [...(e.list ?? []), ...add.list];
  if (add.capture) e.capture = true;
}

/** Strip server-only parts before sending metadata to the browser. */
export function clientMeta(e: Entity, portal: boolean, hideCosts = false): EntityMeta {
  const { hooks, numbering, portalWhere, portalRead, ...rest } = e;
  if (!portal && hideCosts && e.fields.some((f) => f.cost)) {
    const fields = e.fields.filter((f) => !f.secret && !f.hidden && !f.cost);
    const names = new Set(fields.map((f) => f.name));
    return { ...rest, fields, sections: e.sections?.map((s) => ({ ...s, fields: s.fields.filter((n) => names.has(n)) })).filter((s) => s.fields.length), list: e.list?.filter((n) => names.has(n)) };
  }
  if (!portal) return { ...rest, fields: e.fields.filter((f) => !f.secret && !f.hidden) };
  delete (rest as any).capture;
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
