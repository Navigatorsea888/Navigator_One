// Reports an administrator builds from any object: chosen columns, optional grouping with totals, a date range and fixed filters.
import { LEVEL, listRecords, permLevel } from '../core/crud.ts';
import { bad, forbidden, r2, today } from '../core/errors.ts';
import { entity, field, hasEntity, type Ctx } from '../core/meta.ts';
import type { ReportCol, ReportParam, ReportResult } from './reports.ts';

const names = (v: any): string[] => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const usable = (ctx: Ctx, r: any) => !ctx.user.is_portal && hasEntity(r.entity) && permLevel(ctx.user, entity(r.entity)) >= LEVEL.read;
const paramsOf = (r: any): ReportParam[] => (r.date_field
  ? [{ name: 'from', label: 'From', type: 'date', default: today().slice(0, 4) + '-01-01', required: true }, { name: 'to', label: 'To', type: 'date', default: today(), required: true }]
  : []);
const colType = (t: string): ReportCol['type'] => (t === 'money' ? 'money' : t === 'number' ? 'number' : t === 'int' ? 'int' : t === 'date' ? 'date' : 'text');

export async function listCustomReports(ctx: Ctx) {
  if (ctx.user.is_portal) return [];
  const rows = (await ctx.db.query(`SELECT * FROM custom_report ORDER BY name`)).rows;
  return rows.filter((r) => usable(ctx, r)).map((r) => ({ key: `custom_${r.id}`, label: r.name, group: 'Custom Reports', module: entity(r.entity).module, description: r.description || `Built on ${entity(r.entity).plural}`, params: paramsOf(r) }));
}

export async function runCustomReport(ctx: Ctx, id: number, raw: Record<string, any>): Promise<ReportResult & { title: string; params: Record<string, any> }> {
  const r = await ctx.db.one(`SELECT * FROM custom_report WHERE id = $1`, [id]);
  if (!r || !hasEntity(r.entity)) throw bad('Unknown report');
  if (!usable(ctx, r)) throw forbidden('You do not have access to this report');
  const e = entity(r.entity);
  const p: Record<string, any> = {};
  const filters: Record<string, any> = { ...(r.filters ?? {}) };
  for (const d of paramsOf(r)) {
    const v = raw[d.name] ?? d.default ?? '';
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw bad(`${d.label} must be a date`);
    p[d.name] = v;
  }
  if (r.date_field) {
    if (p.to < p.from) throw bad('"To" cannot be before "From"');
    filters[`${r.date_field}__gte`] = p.from;
    filters[`${r.date_field}__lte`] = field(e, r.date_field)?.type === 'datetime' ? `${p.to}T23:59:59.999Z` : p.to;
  }
  const MAX = 5000;
  const { rows, total } = await listRecords(ctx, e.key, { filters, size: MAX, maxSize: MAX, sort: r.sort || undefined });
  const shown = (name: string, row: any) => (field(e, name)?.type === 'ref' ? row[name + '__label'] ?? '' : row[name]);
  const note = total > MAX ? `Showing the first ${MAX} of ${total} records. Narrow the dates or add a filter.` : undefined;

  if (r.group_by) {
    const measures = names(r.measures);
    const g = field(e, r.group_by)!;
    const groups = new Map<string, any>();
    for (const row of rows) {
      const k = String(shown(r.group_by, row) ?? '') || '(none)';
      const acc = groups.get(k) ?? { group: k, count: 0, ...Object.fromEntries(measures.map((m) => [m, 0])) };
      acc.count++;
      for (const m of measures) acc[m] = r2(acc[m] + (Number(row[m]) || 0));
      groups.set(k, acc);
    }
    const out = [...groups.values()].sort((a, b) => (measures[0] ? b[measures[0]] - a[measures[0]] : b.count - a.count));
    out.push({ group: 'Total', count: rows.length, ...Object.fromEntries(measures.map((m) => [m, r2(out.reduce((s, x) => s + x[m], 0))])), _style: 'total' });
    return {
      title: r.name, params: p, note,
      columns: [{ key: 'group', label: g.label }, { key: 'count', label: 'Records', type: 'int' }, ...measures.map((m) => ({ key: m, label: field(e, m)!.label, type: colType(field(e, m)!.type) }))],
      rows: out,
    };
  }
  const cols = names(r.columns).filter((c) => { const f = field(e, c); return f && !f.secret; });
  const out: any[] = rows.map((row) => ({ ...Object.fromEntries(cols.map((c) => [c, shown(c, row)])), _link: { entity: e.key, id: row.id } }));
  const totals = cols.filter((c) => field(e, c)!.type === 'money');
  if (totals.length && out.length) out.push({ [cols[0]]: totals.includes(cols[0]) ? undefined : 'Total', ...Object.fromEntries(totals.map((c) => [c, r2(rows.reduce((s, x) => s + (Number(x[c]) || 0), 0))])), _style: 'total' });
  return { title: r.name, params: p, note, columns: cols.map((c) => ({ key: c, label: field(e, c)!.label, type: colType(field(e, c)!.type) })), rows: out };
}
