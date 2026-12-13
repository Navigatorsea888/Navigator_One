// The template engine. A template body is simple HTML (or plain text) with merge fields:
//   {{field}}                 a field of the record, formatted by its kind (dates, money, yes/no, the name of a reference)
//   {{customer_id.name}}      follow a reference to a field of the record it points to (several steps are allowed)
//   {{company.bin}}           the letterhead of the record's legal entity (also written {{entity.…}})
//   {{today}}  {{user.name}}  the date of generation and the person generating
//   {{etd | date_long}}       a chosen format: date, date_long, money, number, upper, lower
//   {{#lines}}…{{/lines}}     repeated for every row of a child list; {{@index}} numbers the rows
//   {{#remarks}}…{{/remarks}} shown only when the field is filled; {{^remarks}}…{{/remarks}} only when it is empty
// Every merged value is escaped. What a template itself may contain is checked when it is saved.
import { LEVEL, getCompany, getRecord, permLevel } from '../../core/crud.ts';
import { bad, notFound, today } from '../../core/errors.ts';
import { asSystem, entity, field, hasEntity, type Ctx, type Entity } from '../../core/meta.ts';
import { booksFor } from '../../modules/common.ts';
import { esc } from '../../print/documents.ts';
import { parentOf, titleOf } from './documents-access.ts';

export type Lang = 'EN' | 'RU' | 'KZ';
export const TEMPLATE_LANGS: Lang[] = ['EN', 'RU', 'KZ'];
export const LANG_NAMES: Record<Lang, string> = { EN: 'English', RU: 'Russian', KZ: 'Kazakh' };
/** When a template has no text in the language asked for, the next one in this order is used. */
export const FALLBACK: Record<Lang, Lang[]> = { EN: ['EN', 'RU', 'KZ'], RU: ['RU', 'EN', 'KZ'], KZ: ['KZ', 'RU', 'EN'] };
export const langOfUser = (language: string | null | undefined): Lang => (/russian/i.test(language ?? '') ? 'RU' : /kazakh/i.test(language ?? '') ? 'KZ' : 'EN');

// ---------- what a template may contain ----------
const TAGS = new Set(['p', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'h1', 'h2', 'h3', 'h4', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'ul', 'ol', 'li', 'div', 'span', 'hr', 'small', 'sup', 'sub', 'blockquote', 'center']);
const ATTRS = new Set(['class', 'style', 'colspan', 'rowspan', 'align', 'valign', 'width', 'height', 'border', 'cellpadding', 'cellspacing']);
/** Refuses anything but simple formatting: no scripts, frames, forms, links to other sites, event handlers or loaded styles. */
export function checkTemplateHtml(body: string, what: string): void {
  if (/<!|<\?/.test(body)) throw bad(`${what}: comments and declarations are not allowed in a template`);
  for (const m of body.matchAll(/<\s*\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/g)) {
    const tag = m[1].toLowerCase();
    if (!TAGS.has(tag)) throw bad(`${what}: <${tag}> is not allowed in a template. Use simple formatting: paragraphs, headings, tables, lists, bold and italics.`);
    const rest = m[2].replace(/\{\{[^{}]*\}\}/g, 'x');
    for (const a of rest.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) {
      const name = a[1].toLowerCase();
      if (!ATTRS.has(name)) throw bad(`${what}: the attribute "${name}" on <${tag}> is not allowed in a template`);
      if (name === 'style' && /url\s*\(|expression|@import|javascript:|behavior|position\s*:\s*fixed/i.test(a[2] ?? '')) throw bad(`${what}: this style is not allowed in a template`);
    }
  }
}

// ---------- reading a template ----------
type Node = { t: 'text'; v: string } | { t: 'var'; expr: string; raw: string } | { t: 'sec'; name: string; inv: boolean; kids: Node[]; raw: string };
export function parse(src: string): { nodes: Node[]; errors: string[] } {
  const root: Node[] = [], errors: string[] = [];
  const stack: { name: string; kids: Node[] }[] = [{ name: '', kids: root }];
  let last = 0;
  for (const m of String(src ?? '').matchAll(/\{\{\s*([#^/]?)\s*([^{}]*?)\s*\}\}/g)) {
    const top = stack[stack.length - 1];
    if (m.index! > last) top.kids.push({ t: 'text', v: src.slice(last, m.index) });
    last = m.index! + m[0].length;
    const [raw, sign, body] = m;
    if (sign === '#' || sign === '^') { const kids: Node[] = []; top.kids.push({ t: 'sec', name: body, inv: sign === '^', kids, raw }); stack.push({ name: body, kids }); }
    else if (sign === '/') { if (stack.length > 1 && top.name === body) stack.pop(); else errors.push(`${raw} closes a section that is not open`); }
    else top.kids.push({ t: 'var', expr: body, raw });
  }
  if (last < String(src ?? '').length) stack[stack.length - 1].kids.push({ t: 'text', v: src.slice(last) });
  for (const s of stack.slice(1)) errors.push(`{{#${s.name}}} is not closed with {{/${s.name}}}`);
  return { nodes: root, errors };
}

/** The letterhead fields: {{company.x}} / {{entity.x}} → a column of the legal entity. */
const LETTER: Record<string, string> = {
  name: 'name', code: 'code', legal_name: 'legal_name', registered_name: 'legal_name', tax_id: 'tax_id', bin: 'tax_id', vat_no: 'vat_no', registration_no: 'registration_no', address: 'address', city: 'city',
  country: 'country', phone: 'phone', email: 'email', website: 'website', director: 'director_name', director_name: 'director_name', director_title: 'director_title',
  chief_accountant: 'chief_accountant_name', chief_accountant_name: 'chief_accountant_name', bank_details: 'bank_details', bank: 'bank_details',
};
const FILTERS = new Set(['date', 'date_long', 'money', 'number', 'upper', 'lower']);
/** The letterhead column a path like company.bin names, or null. */
const letterCol = (parts: string[]): string | null => ((parts[0] === 'company' || parts[0] === 'entity') && parts.length === 2 && Object.hasOwn(LETTER, parts[1]) ? LETTER[parts[1]] : null);
const splitExpr = (expr: string) => { const [p, f] = expr.split('|').map((x) => x.trim()); return { parts: p.split('.').map((x) => x.trim()), filter: f || '' }; };
const fieldOf = (e: Entity, name: string) => { const f = field(e, name); return f && !f.secret ? f : undefined; };
/** Does this path exist, starting from the object? `customer_id.country_id.name` walks two references. */
function known(e: Entity, parts: string[]): Entity | true | null {
  let cur = e;
  for (let i = 0; i < parts.length && i < 5; i++) {
    const f = fieldOf(cur, parts[i]);
    if (!f) return null;
    if (i === parts.length - 1) return f.type === 'ref' && f.ref && hasEntity(f.ref) ? entity(f.ref) : true;
    if (f.type !== 'ref' || !f.ref || !hasEntity(f.ref)) return null;
    cur = entity(f.ref);
  }
  return null;
}
/** The objects a template of this source can read from: the record itself, and for a line (a routing leg) the record it belongs to. */
export function framesOf(object: string): Entity[] {
  const e = entity(object), up = parentOf(object);
  return up ? [up.parent, e] : [e];
}
/** Merge fields the source object does not have, and sections left open: shown on the template before it can be approved. */
export function unknownFields(object: string, text: string): string[] {
  const { nodes, errors } = parse(text);
  const out = new Set<string>(errors);
  const walk = (list: Node[], frames: Entity[]) => {
    for (const n of list) {
      if (n.t === 'text') continue;
      if (n.t === 'var') {
        const { parts, filter } = splitExpr(n.expr);
        const head = parts[0];
        const ok = (!filter || FILTERS.has(filter)) && (
          head === 'today' || head === '@index' ? parts.length === 1
            : head === 'company' || head === 'entity' ? !!letterCol(parts)
            : head === 'user' ? parts.length === 2 && ['name', 'email'].includes(parts[1])
            : [...frames].reverse().some((e) => known(e, parts)));
        if (!ok) out.add(n.raw);
        continue;
      }
      if (letterCol(n.name.split('.'))) { walk(n.kids, frames); continue; }
      const child = [...frames].reverse().map((e) => e.children?.find((c) => c.name === n.name)).find(Boolean);
      if (child) { walk(n.kids, [...frames, entity(child.entity)]); continue; }
      const hit = [...frames].reverse().map((e) => known(e, n.name.split('.'))).find(Boolean);
      if (!hit) { out.add(n.raw); walk(n.kids, frames); continue; }
      walk(n.kids, hit === true || n.inv ? frames : [...frames, hit]);
    }
  };
  walk(nodes, framesOf(object));
  return [...out];
}

// ---------- formats ----------
const MONTHS: Record<Lang, string[]> = {
  EN: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  RU: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'],
  KZ: ['қаңтар', 'ақпан', 'наурыз', 'сәуір', 'мамыр', 'маусым', 'шілде', 'тамыз', 'қыркүйек', 'қазан', 'қараша', 'желтоқсан'],
};
const YES: Record<Lang, [string, string]> = { EN: ['Yes', 'No'], RU: ['Да', 'Нет'], KZ: ['Иә', 'Жоқ'] };
export function fmtDate(v: any, lang: Lang, long = false): string {
  const [y, m, d] = String(v ?? '').slice(0, 10).split('-');
  if (!d || !MONTHS.EN[Number(m) - 1]) return String(v ?? '');
  if (long) return lang === 'RU' ? `${Number(d)} ${MONTHS.RU[Number(m) - 1]} ${y} г.` : lang === 'KZ' ? `${y} жылғы ${Number(d)} ${MONTHS.KZ[Number(m) - 1]}` : `${Number(d)} ${MONTHS.EN[Number(m) - 1]} ${y}`;
  return lang === 'EN' ? `${d} ${MONTHS.EN[Number(m) - 1].slice(0, 3)} ${y}` : `${d}.${m}.${y}`;
}
export function fmtNumber(v: any, lang: Lang, dp: number | null): string {
  const x = Number(v);
  if (!Number.isFinite(x)) return String(v ?? '');
  const s = x.toLocaleString('en-US', dp == null ? { maximumFractionDigits: 3 } : { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return lang === 'EN' ? s : s.replace(/,/g, ' ').replace('.', ',');
}

// ---------- merging ----------
interface Frame { e: Entity; row: any; index?: number }
interface Run { ctx: Ctx; lang: Lang; letter: any; cache: Map<string, any>; unresolved: Set<string>; plain: boolean; text: boolean; mark: boolean }
const empty = (v: any) => v == null || v === '' || v === false || (typeof v === 'number' && v === 0);
async function load(run: Run, key: string, id: any): Promise<any> {
  const ck = `${key}|${id}`;
  if (!run.cache.has(ck)) run.cache.set(ck, await getRecord(asSystem(run.ctx), key, Number(id), { children: false }).catch(() => null));
  return run.cache.get(ck);
}
/** The value at a path, looked for in the innermost row first (a line), then in the record it belongs to. */
async function resolve(run: Run, frames: Frame[], parts: string[]): Promise<{ f: any; e: Entity; row: any; val: any } | null> {
  for (let i = frames.length - 1; i >= 0; i--) {
    if (!fieldOf(frames[i].e, parts[0])) continue;
    let e = frames[i].e, row = frames[i].row;
    for (let p = 0; p < parts.length && p < 5; p++) {
      const f = fieldOf(e, parts[p]);
      if (!f) return null;
      const val = row?.[f.name];
      if (p === parts.length - 1) {
        // a field of a record the user could not open is given only when it is part of that record's name; cost figures stay hidden from roles that hide them
        const closed = !run.ctx.system && ((e !== frames[i].e && permLevel(run.ctx.user, e) < LEVEL.read && !e.title.includes(f.name)) || (!!f.cost && !!run.ctx.user.hide_costs));
        return { f, e, row, val: closed ? null : val };
      }
      if (f.type !== 'ref' || !f.ref || !hasEntity(f.ref)) return null;
      if (empty(val)) return { f: fieldOf(entity(f.ref), parts[p + 1]) ?? f, e: entity(f.ref), row: {}, val: null };
      row = await load(run, f.ref, val);
      e = entity(f.ref);
      if (!row) return { f, e, row: {}, val: null };
    }
  }
  return null;
}
function show(run: Run, r: { f: any; row: any; val: any }, filter: string): string {
  const { f, row, val } = r, lang = run.lang;
  if (val == null || val === '') return f?.type === 'bool' ? YES[lang][1] : ''; // a box that was never ticked is a No
  let s: string;
  if (filter === 'date' || filter === 'date_long') s = fmtDate(val, lang, filter === 'date_long');
  else if (filter === 'money') s = fmtNumber(val, lang, 2);
  else if (filter === 'number') s = fmtNumber(val, lang, null);
  else switch (f.type) {
    case 'ref': s = String(row?.[f.name + '__label'] ?? ''); break;
    case 'date': s = fmtDate(val, lang); break;
    case 'datetime': s = `${fmtDate(new Date(val).toISOString(), lang)} ${new Date(val).toISOString().slice(11, 16)}`; break;
    case 'money': s = fmtNumber(val, lang, 2); break;
    case 'number': s = fmtNumber(val, lang, null); break;
    case 'bool': s = YES[lang][val ? 0 : 1]; break;
    case 'json': s = ''; break;
    default: s = String(val);
  }
  return filter === 'upper' ? s.toUpperCase() : filter === 'lower' ? s.toLowerCase() : s;
}
const out = (run: Run, s: string) => (run.plain ? s : esc(s).replace(/\n/g, '<br>'));
async function variable(run: Run, frames: Frame[], n: { expr: string; raw: string }): Promise<string> {
  const { parts, filter } = splitExpr(n.expr), head = parts[0];
  const miss = () => { run.unresolved.add(n.raw); return run.mark && !run.plain ? `<span class="unres">${esc(n.raw)}</span>` : ''; };
  if (filter && !FILTERS.has(filter)) return miss();
  if (head === 'today') return parts.length === 1 ? out(run, show(run, { f: { type: 'date' }, row: {}, val: today() }, filter)) : miss();
  if (head === '@index') return String(frames[frames.length - 1].index ?? '');
  if (head === 'company' || head === 'entity') {
    const col = letterCol(parts);
    return col ? out(run, show(run, { f: { type: 'string' }, row: {}, val: run.letter?.[col] }, filter)) : miss();
  }
  if (head === 'user') return parts.length === 2 && (parts[1] === 'name' || parts[1] === 'email') ? out(run, show(run, { f: { type: 'string' }, row: {}, val: run.ctx.user[parts[1]] }, filter)) : miss();
  const r = await resolve(run, frames, parts);
  return r ? out(run, show(run, r, filter)) : miss();
}
async function render(run: Run, nodes: Node[], frames: Frame[]): Promise<string> {
  let html = '';
  for (const n of nodes) {
    if (n.t === 'text') { html += run.plain ? n.v : run.text ? esc(n.v).replace(/\n/g, '<br>') : n.v; continue; }
    if (n.t === 'var') { html += await variable(run, frames, n); continue; }
    const col = letterCol(n.name.split('.'));
    if (col) { if (empty(run.letter?.[col]) === n.inv) html += await render(run, n.kids, frames); continue; }
    let owner: Frame | undefined, child: any;
    for (let i = frames.length - 1; i >= 0 && !child; i--) { child = frames[i].e.children?.find((c) => c.name === n.name); if (child) owner = frames[i]; }
    if (child && owner) {
      const rows: any[] = owner.row?.children?.[n.name] ?? [];
      if (n.inv) { if (!rows.length) html += await render(run, n.kids, frames); continue; }
      let i = 0;
      for (const row of rows) html += await render(run, n.kids, [...frames, { e: entity(child.entity), row, index: ++i }]);
      continue;
    }
    const r = await resolve(run, frames, n.name.split('.'));
    if (!r) { run.unresolved.add(n.raw); continue; }
    if (n.inv ? !empty(r.val) : empty(r.val)) continue;
    const into = !n.inv && r.f.type === 'ref' && r.f.ref ? await load(run, r.f.ref, r.val) : null;
    html += await render(run, n.kids, into ? [...frames, { e: entity(r.f.ref), row: into }] : frames);
  }
  return html;
}

export interface Source { object: string; id: number; frames: Frame[]; /** the record that owns the document: a routing leg's job */ home: { object: string; rec: any }; label: string }
/** The record a document is made from, read as the user (so a record they may not open cannot be merged). */
export async function loadSource(ctx: Ctx, object: string, id: number): Promise<Source> {
  if (!hasEntity(object)) throw bad(`There is no object "${object}"`);
  const e = entity(object), up = parentOf(object);
  if (!up) {
    if (e.isChild) throw notFound(e.label);
    const rec = await getRecord(ctx, object, id);
    return { object, id, frames: [{ e, row: rec }], home: { object, rec }, label: `${e.label} ${titleOf(e, rec)}` };
  }
  const line = await ctx.db.one(`SELECT ${up.fk} AS pid FROM ${e.table} WHERE id = $1`, [id]);
  if (!line?.pid) throw notFound(e.label);
  const rec = await getRecord(ctx, up.parent.key, line.pid);
  const rows: any[] = rec.children?.[up.name] ?? [];
  const at = rows.findIndex((r) => r.id === id);
  if (at < 0) throw notFound(e.label);
  return { object, id, frames: [{ e: up.parent, row: rec }, { e, row: rows[at], index: at + 1 }], home: { object: up.parent.key, rec }, label: `${up.parent.label} ${titleOf(up.parent, rec)} · ${e.label} ${rows[at].seq ?? at + 1}` };
}

export const DOC_CSS = `.doc{font-size:11.5px;line-height:1.5}.doc p{margin:0 0 7px;text-align:justify}.doc h2{font-size:13px;margin:12px 0 6px;text-align:center}.doc h3{font-size:11.5px;margin:12px 0 5px;text-transform:uppercase;letter-spacing:.03em}
.doc .right{text-align:right}.doc .center{text-align:center}.doc table.plain td{border:0;padding:4px 12px 4px 0;width:50%}.doc ul,.doc ol{margin:0 0 7px 18px;padding:0}.doc .unres{background:#fde68a;color:#7c2d12;padding:0 2px}`;

/** Merge a title and a body with a record. `mark` shows fields that could not be filled (for the preview). */
export async function merge(ctx: Ctx, src: Source, title: string, body: string, lang: Lang, mark = false): Promise<{ title: string; html: string; unresolved: string[] }> {
  const books = await booksFor(ctx, src.home.rec);
  const letter = { ...books.row };
  // the main legal entity takes what it has not been given from Company Settings
  if (books.is_default) {
    const company = await getCompany(ctx.db);
    for (const k of ['legal_name', 'address', 'city', 'country_id', 'phone', 'email', 'website', 'tax_id', 'registration_no', 'bank_details']) if ((letter[k] ?? '') === '' && (company[k] ?? '') !== '') letter[k] = company[k];
  }
  if (letter.country_id && !letter.country) letter.country = (await ctx.db.one(`SELECT name FROM country WHERE id = $1`, [letter.country_id]))?.name ?? '';
  if (!letter.legal_name) letter.legal_name = letter.name;
  const run: Run = { ctx, lang, letter, cache: new Map(), unresolved: new Set(), plain: false, text: !/<[a-zA-Z][^>]*>/.test(body), mark };
  const html = await render(run, parse(body).nodes, src.frames);
  const head = (await render({ ...run, plain: true }, parse(title).nodes, src.frames)).replace(/\s+/g, ' ').trim();
  return { title: head, html: `<style>${DOC_CSS}</style><div class="doc">${html}</div>`, unresolved: [...run.unresolved] };
}

// ---------- the templates every installation starts with (English and Russian, approved as version 1) ----------
export interface SeedTemplate { code: string; name: string; object: string; type: string; about: string; /** made only while the record has one of these statuses */ status?: string; /** made only when this field has one of these values */ cond?: [field: string, values: string]; en: [title: string, body: string]; ru: [title: string, body: string] }
const SIGN_EN = `<table class="plain"><tr><td><strong>{{company.registered_name}}</strong><br>BIN {{company.bin}}<br>{{company.address}}{{#company.city}}, {{company.city}}{{/company.city}}<br>{{company.bank_details}}<br><br>{{company.director_title}} ______________ {{company.director}}</td>`;
const SIGN_RU = `<table class="plain"><tr><td><strong>{{company.registered_name}}</strong><br>БИН {{company.bin}}<br>{{company.address}}{{#company.city}}, {{company.city}}{{/company.city}}<br>{{company.bank_details}}<br><br>{{company.director_title}} ______________ {{company.director}}</td>`;
export const SEED_TEMPLATES: SeedTemplate[] = [
  {
    code: 'GENERAL_CONTRACT', name: 'General Contract', object: 'organization', type: 'CONTRACT', about: 'Framework contract for freight forwarding services with a customer',
    en: ['General Contract for Freight Forwarding Services', `<p class="right">{{company.city}}, {{today | date_long}}</p>
<p><strong>{{company.registered_name}}</strong>, BIN {{company.bin}}, represented by its {{company.director_title}} {{company.director}}, acting on the basis of the Charter (the "Forwarder"), and <strong>{{name}}</strong>{{#tax_id}}, tax registration number {{tax_id}}{{/tax_id}} (the "Customer"), together the "Parties", have concluded this Contract as follows.</p>
<h3>1. Subject of the Contract</h3>
<p>1.1. The Forwarder undertakes, for a fee and at the expense of the Customer, to arrange the carriage of the Customer's cargo by sea, air, rail and road, and to provide the related forwarding services. The Customer undertakes to accept and pay for these services.</p>
<p>1.2. The route, the cargo, the dates and the price of each carriage are agreed in a Transport Order. Once signed by both Parties, a Transport Order is an annex to this Contract and an integral part of it.</p>
<h3>2. Obligations of the Parties</h3>
<p>2.1. The Forwarder arranges the carriage on the agreed route, concludes contracts of carriage in its own name, keeps the Customer informed of the movement of the cargo and hands over the transport documents.</p>
<p>2.2. The Customer provides complete and accurate information about the cargo, the documents needed for carriage and customs clearance, and has the cargo ready for loading on the agreed date.</p>
<h3>3. Price and Payment</h3>
<p>3.1. The price of the services is stated in the Transport Order. The Customer pays each invoice within {{payment_terms_days}} calendar days of its date{{#currency_id}}, in {{currency_id}}{{/currency_id}}.</p>
<p>3.2. For late payment the Forwarder may charge a penalty of 0.1% of the overdue amount for each day of delay, but not more than 10% of that amount.</p>
<h3>4. Liability and Force Majeure</h3>
<p>4.1. The Parties are liable under the law that applies to this Contract and the international transport conventions. Neither Party is liable for a failure caused by circumstances beyond its reasonable control, confirmed by the competent authority.</p>
<h3>5. Term</h3>
<p>5.1. This Contract enters into force on the date of signing and remains in force until 31 December of the current year. It is extended for each following year unless either Party gives notice 30 days before it ends.</p>
<h3>6. Details and Signatures of the Parties</h3>
${SIGN_EN}<td><strong>{{name}}</strong><br>{{#tax_id}}Tax ID {{tax_id}}<br>{{/tax_id}}{{address}}{{#city}}, {{city}}{{/city}}{{#country_id}}, {{country_id}}{{/country_id}}<br>{{phone}} {{email}}<br><br>______________ / ______________</td></tr></table>`],
    ru: ['Генеральный договор транспортной экспедиции', `<p class="right">{{company.city}}, {{today | date_long}}</p>
<p><strong>{{company.registered_name}}</strong>, БИН {{company.bin}}, в лице {{company.director_title}} {{company.director}}, действующего на основании Устава, именуемое в дальнейшем «Экспедитор», с одной стороны, и <strong>{{name}}</strong>{{#tax_id}}, регистрационный номер налогоплательщика {{tax_id}}{{/tax_id}}, именуемое в дальнейшем «Клиент», с другой стороны, совместно именуемые «Стороны», заключили настоящий Договор о нижеследующем.</p>
<h3>1. Предмет договора</h3>
<p>1.1. Экспедитор обязуется за вознаграждение и за счёт Клиента организовать перевозку грузов Клиента морским, воздушным, железнодорожным и автомобильным транспортом и оказать связанные с перевозкой транспортно-экспедиторские услуги, а Клиент обязуется принять и оплатить эти услуги.</p>
<p>1.2. Маршрут, наименование груза, сроки и стоимость каждой перевозки согласовываются в Заявке на перевозку. Подписанная обеими Сторонами Заявка является приложением к настоящему Договору и его неотъемлемой частью.</p>
<h3>2. Обязанности сторон</h3>
<p>2.1. Экспедитор организует перевозку по согласованному маршруту, заключает договоры перевозки от своего имени, информирует Клиента о движении груза и передаёт ему перевозочные документы.</p>
<p>2.2. Клиент предоставляет полную и достоверную информацию о грузе, документы, необходимые для перевозки и таможенного оформления, и обеспечивает готовность груза к погрузке в согласованный срок.</p>
<h3>3. Стоимость услуг и порядок расчётов</h3>
<p>3.1. Стоимость услуг указывается в Заявке на перевозку. Клиент оплачивает каждый счёт в течение {{payment_terms_days}} календарных дней с даты его выставления{{#currency_id}}, валюта расчётов — {{currency_id}}{{/currency_id}}.</p>
<p>3.2. За просрочку оплаты Экспедитор вправе начислить пеню в размере 0,1% от просроченной суммы за каждый день просрочки, но не более 10% от этой суммы.</p>
<h3>4. Ответственность и обстоятельства непреодолимой силы</h3>
<p>4.1. Стороны несут ответственность в соответствии с применимым законодательством и международными транспортными конвенциями. Стороны освобождаются от ответственности за неисполнение обязательств, вызванное обстоятельствами непреодолимой силы, подтверждёнными уполномоченным органом.</p>
<h3>5. Срок действия</h3>
<p>5.1. Договор вступает в силу с даты подписания и действует до 31 декабря текущего года. Договор считается продлённым на каждый следующий календарный год, если ни одна из Сторон не заявит о его прекращении за 30 дней до окончания срока.</p>
<h3>6. Реквизиты и подписи сторон</h3>
${SIGN_RU}<td><strong>{{name}}</strong><br>{{#tax_id}}БИН/ИНН {{tax_id}}<br>{{/tax_id}}{{address}}{{#city}}, {{city}}{{/city}}{{#country_id}}, {{country_id}}{{/country_id}}<br>{{phone}} {{email}}<br><br>______________ / ______________</td></tr></table>`],
  },
  {
    code: 'TRANSPORT_ORDER', name: 'Transport Order (Annex to the Contract)', object: 'shipment', type: 'TRANSPORT_ORDER', about: 'Annex to the general contract: route, cargo and dates of one job',
    en: ['Transport Order No. {{number}}', `<p class="center">Annex to the General Contract for Freight Forwarding Services · {{today | date_long}}</p>
<table><tr><th style="width:34%">Item</th><th>Agreed</th></tr>
<tr><td>Customer</td><td>{{customer_id.name}}</td></tr>
<tr><td>Shipper</td><td>{{shipper_id.name}}{{#shipper_id.address}}, {{shipper_id.address}}{{/shipper_id.address}}</td></tr>
<tr><td>Consignee</td><td>{{consignee_id.name}}{{#consignee_id.address}}, {{consignee_id.address}}{{/consignee_id.address}}</td></tr>
<tr><td>Mode and type of carriage</td><td>{{mode}} · {{direction}} · {{load_type}} · {{service_type}}</td></tr>
<tr><td>Route</td><td>{{origin_id}} → {{destination_id}}</td></tr>
<tr><td>Delivery terms</td><td>{{incoterm_id}}</td></tr>
<tr><td>Cargo</td><td>{{commodity}}{{#goods_description}}<br>{{goods_description}}{{/goods_description}}</td></tr>
<tr><td>Packages / gross weight / volume</td><td>{{pkgs}} / {{gross_weight}} kg / {{volume}} m³</td></tr>
<tr><td>Dangerous goods</td><td>{{is_hazardous}}</td></tr>
<tr><td>Planned departure / arrival</td><td>{{etd}} / {{eta}}</td></tr>
<tr><td>Customer reference</td><td>{{customer_ref}}</td></tr></table>
{{#containers}}<p>Container {{@index}}: {{container_no}} ({{container_type_id}}){{#seal_no}}, seal {{seal_no}}{{/seal_no}}</p>{{/containers}}
{{#remarks}}<p><strong>Special instructions:</strong> {{remarks}}</p>{{/remarks}}
<p>This Transport Order is made under the General Contract and is binding once signed by both Parties. The price of the services is as invoiced under the agreed quotation.</p>
${SIGN_EN}<td><strong>{{customer_id.name}}</strong><br>{{customer_id.address}}<br><br>______________ / ______________</td></tr></table>`],
    ru: ['Заявка на перевозку № {{number}}', `<p class="center">Приложение к Генеральному договору транспортной экспедиции · {{today | date_long}}</p>
<table><tr><th style="width:34%">Условие</th><th>Согласовано</th></tr>
<tr><td>Клиент</td><td>{{customer_id.name}}</td></tr>
<tr><td>Грузоотправитель</td><td>{{shipper_id.name}}{{#shipper_id.address}}, {{shipper_id.address}}{{/shipper_id.address}}</td></tr>
<tr><td>Грузополучатель</td><td>{{consignee_id.name}}{{#consignee_id.address}}, {{consignee_id.address}}{{/consignee_id.address}}</td></tr>
<tr><td>Вид транспорта и перевозки</td><td>{{mode}} · {{direction}} · {{load_type}} · {{service_type}}</td></tr>
<tr><td>Маршрут</td><td>{{origin_id}} → {{destination_id}}</td></tr>
<tr><td>Условия поставки</td><td>{{incoterm_id}}</td></tr>
<tr><td>Груз</td><td>{{commodity}}{{#goods_description}}<br>{{goods_description}}{{/goods_description}}</td></tr>
<tr><td>Количество мест / вес брутто / объём</td><td>{{pkgs}} / {{gross_weight}} кг / {{volume}} м³</td></tr>
<tr><td>Опасный груз</td><td>{{is_hazardous}}</td></tr>
<tr><td>Плановая дата отправления / прибытия</td><td>{{etd}} / {{eta}}</td></tr>
<tr><td>Номер заказа Клиента</td><td>{{customer_ref}}</td></tr></table>
{{#containers}}<p>Контейнер {{@index}}: {{container_no}} ({{container_type_id}}){{#seal_no}}, пломба {{seal_no}}{{/seal_no}}</p>{{/containers}}
{{#remarks}}<p><strong>Особые условия:</strong> {{remarks}}</p>{{/remarks}}
<p>Настоящая Заявка оформлена в рамках Генерального договора и обязательна для Сторон с момента её подписания. Стоимость услуг определяется согласованным коммерческим предложением и выставленным счётом.</p>
${SIGN_RU}<td><strong>{{customer_id.name}}</strong><br>{{customer_id.address}}<br><br>______________ / ______________</td></tr></table>`],
  },
  {
    code: 'CARRIER_ORDER', name: 'Carrier Order', object: 'shipment_leg', type: 'CARRIER_ORDER', about: 'Order to the carrier for one leg of a job',
    en: ['Carrier Order — Job {{number}}, Leg {{seq}}', `<p class="right">{{today | date_long}}</p>
<p>To: <strong>{{carrier_id}}</strong></p>
<p>{{company.registered_name}} asks you to carry the cargo described below on the following terms.</p>
<table><tr><th style="width:34%">Item</th><th>Order</th></tr>
<tr><td>Our reference</td><td>{{number}}, leg {{seq}}</td></tr>
<tr><td>Transport</td><td>{{mode}}</td></tr>
<tr><td>From</td><td>{{from_port_id}}</td></tr>
<tr><td>To</td><td>{{to_port_id}}</td></tr>
<tr><td>Vessel / vehicle, voyage / flight</td><td>{{vessel_name}} {{voyage_no}}</td></tr>
<tr><td>Departure / arrival</td><td>{{etd}} / {{eta}}</td></tr>
<tr><td>Shipper</td><td>{{shipper_id.name}}</td></tr>
<tr><td>Consignee</td><td>{{consignee_id.name}}</td></tr>
<tr><td>Cargo</td><td>{{commodity}}</td></tr>
<tr><td>Packages / gross weight / volume</td><td>{{pkgs}} / {{gross_weight}} kg / {{volume}} m³</td></tr>
<tr><td>Dangerous goods</td><td>{{is_hazardous}}</td></tr></table>
<p>The carrier confirms that the vehicle is fit for the cargo, that the driver holds the documents required for the route, and that any delay, damage or shortage is reported to us at once. Please confirm this order by return.</p>
<table class="plain"><tr><td>For {{company.registered_name}}<br><br>______________ {{user.name}}</td><td>Accepted by the carrier<br><br>______________ / ______________</td></tr></table>`],
    ru: ['Договор-заявка перевозчику — заказ {{number}}, плечо {{seq}}', `<p class="right">{{today | date_long}}</p>
<p>Кому: <strong>{{carrier_id}}</strong></p>
<p>{{company.registered_name}} просит принять к перевозке указанный ниже груз на следующих условиях.</p>
<table><tr><th style="width:34%">Условие</th><th>Заявка</th></tr>
<tr><td>Наш номер</td><td>{{number}}, плечо {{seq}}</td></tr>
<tr><td>Вид транспорта</td><td>{{mode}}</td></tr>
<tr><td>Пункт отправления</td><td>{{from_port_id}}</td></tr>
<tr><td>Пункт назначения</td><td>{{to_port_id}}</td></tr>
<tr><td>Судно / транспортное средство, рейс</td><td>{{vessel_name}} {{voyage_no}}</td></tr>
<tr><td>Отправление / прибытие</td><td>{{etd}} / {{eta}}</td></tr>
<tr><td>Грузоотправитель</td><td>{{shipper_id.name}}</td></tr>
<tr><td>Грузополучатель</td><td>{{consignee_id.name}}</td></tr>
<tr><td>Груз</td><td>{{commodity}}</td></tr>
<tr><td>Количество мест / вес брутто / объём</td><td>{{pkgs}} / {{gross_weight}} кг / {{volume}} м³</td></tr>
<tr><td>Опасный груз</td><td>{{is_hazardous}}</td></tr></table>
<p>Перевозчик подтверждает, что транспортное средство пригодно для перевозки данного груза, водитель имеет документы, необходимые на маршруте, а о любой задержке, повреждении или недостаче груза Перевозчик немедленно сообщает Экспедитору. Просим подтвердить заявку ответным письмом.</p>
<table class="plain"><tr><td>От {{company.registered_name}}<br><br>______________ {{user.name}}</td><td>Заявка принята перевозчиком<br><br>______________ / ______________</td></tr></table>`],
  },
  {
    code: 'QUOTATION', name: 'Quotation', object: 'quotation', type: 'QUOTATION', about: 'Commercial offer with the services and rates of a quotation',
    en: ['Commercial Offer No. {{number}}', `<p class="right">{{quote_date | date_long}}</p>
<p>To: <strong>{{customer_id.name}}</strong>{{#contact_name}}, attention of {{contact_name}}{{/contact_name}}</p>
<p>Thank you for your enquiry. We are pleased to offer the following for the carriage of {{commodity}} from {{origin_id}} to {{destination_id}} ({{mode}}, {{load_type}}, {{service_type}}{{#incoterm_id}}, {{incoterm_id}}{{/incoterm_id}}).</p>
<table><tr><th>#</th><th>Service</th><th>Basis</th><th style="text-align:right">Quantity</th><th>Currency</th><th style="text-align:right">Rate</th><th style="text-align:right">Amount</th></tr>
{{#charges}}<tr><td>{{@index}}</td><td>{{description}}</td><td>{{basis}}</td><td style="text-align:right">{{qty}}</td><td>{{sell_currency_id}}</td><td style="text-align:right">{{sell_rate | money}}</td><td style="text-align:right">{{sell_amount}}</td></tr>{{/charges}}</table>
{{^charges}}<p>The rates will follow separately.</p>{{/charges}}
<p>{{#transit_days}}Transit time: about {{transit_days}} days. {{/transit_days}}{{#free_days}}Free days at destination: {{free_days}}. {{/free_days}}This offer is valid until <strong>{{valid_until | date_long}}</strong>.</p>
{{#remarks}}<p>{{remarks}}</p>{{/remarks}}
{{#terms}}<p class="small">{{terms}}</p>{{/terms}}
<p>Yours faithfully,<br>{{sales_person_id}}<br>{{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
    ru: ['Коммерческое предложение № {{number}}', `<p class="right">{{quote_date | date_long}}</p>
<p>Кому: <strong>{{customer_id.name}}</strong>{{#contact_name}}, вниманию: {{contact_name}}{{/contact_name}}</p>
<p>Благодарим за Ваш запрос. Предлагаем следующие условия перевозки груза «{{commodity}}» по маршруту {{origin_id}} — {{destination_id}} ({{mode}}, {{load_type}}, {{service_type}}{{#incoterm_id}}, {{incoterm_id}}{{/incoterm_id}}).</p>
<table><tr><th>№</th><th>Услуга</th><th>База расчёта</th><th style="text-align:right">Количество</th><th>Валюта</th><th style="text-align:right">Ставка</th><th style="text-align:right">Сумма</th></tr>
{{#charges}}<tr><td>{{@index}}</td><td>{{description}}</td><td>{{basis}}</td><td style="text-align:right">{{qty}}</td><td>{{sell_currency_id}}</td><td style="text-align:right">{{sell_rate | money}}</td><td style="text-align:right">{{sell_amount}}</td></tr>{{/charges}}</table>
{{^charges}}<p>Ставки будут направлены дополнительно.</p>{{/charges}}
<p>{{#transit_days}}Срок доставки: около {{transit_days}} дней. {{/transit_days}}{{#free_days}}Бесплатное время в пункте назначения: {{free_days}} дней. {{/free_days}}Предложение действительно до <strong>{{valid_until | date_long}}</strong>.</p>
{{#remarks}}<p>{{remarks}}</p>{{/remarks}}
{{#terms}}<p class="small">{{terms}}</p>{{/terms}}
<p>С уважением,<br>{{sales_person_id}}<br>{{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
  },
  {
    code: 'AVR', name: 'Act of Completed Works (AVR)', object: 'invoice', type: 'AVR', about: 'Act of completed works for a posted customer invoice', status: 'Posted,Partially Paid,Paid', cond: ['type', 'Customer Invoice'],
    en: ['Act of Completed Works (Services) No. {{number}}', `<p class="right">{{invoice_date | date_long}}</p>
<p>Contractor: <strong>{{company.registered_name}}</strong>, BIN {{company.bin}}, {{company.address}}</p>
<p>Customer: <strong>{{party_id.name}}</strong>{{#party_id.tax_id}}, tax registration number {{party_id.tax_id}}{{/party_id.tax_id}}{{#party_id.address}}, {{party_id.address}}{{/party_id.address}}</p>
{{#shipment_id}}<p>Job: {{number}}, {{origin_id}} → {{destination_id}}</p>{{/shipment_id}}
<table><tr><th>#</th><th>Work or service</th><th style="text-align:right">Quantity</th><th style="text-align:right">Price</th><th style="text-align:right">Amount</th><th style="text-align:right">Tax</th><th style="text-align:right">Total</th></tr>
{{#lines}}<tr><td>{{@index}}</td><td>{{description}}</td><td style="text-align:right">{{qty}}</td><td style="text-align:right">{{rate | money}}</td><td style="text-align:right">{{amount}}</td><td style="text-align:right">{{tax_amount}}</td><td style="text-align:right">{{line_total}}</td></tr>{{/lines}}
<tr><td colspan="4"><strong>Total, {{currency_id}}</strong></td><td style="text-align:right"><strong>{{subtotal}}</strong></td><td style="text-align:right"><strong>{{tax_total}}</strong></td><td style="text-align:right"><strong>{{total}}</strong></td></tr></table>
<p>The works (services) listed above have been completed in full and on time. The Customer has no claims as to their scope, quality or timing.</p>
<table class="plain"><tr><td>Handed over by the Contractor<br><br>{{company.director_title}} ______________ {{company.director}}</td><td>Accepted by the Customer<br><br>______________ / ______________</td></tr></table>`],
    ru: ['Акт выполненных работ (оказанных услуг) № {{number}}', `<p class="right">{{invoice_date | date_long}}</p>
<p>Исполнитель: <strong>{{company.registered_name}}</strong>, БИН {{company.bin}}, {{company.address}}</p>
<p>Заказчик: <strong>{{party_id.name}}</strong>{{#party_id.tax_id}}, БИН/ИНН {{party_id.tax_id}}{{/party_id.tax_id}}{{#party_id.address}}, {{party_id.address}}{{/party_id.address}}</p>
{{#shipment_id}}<p>Заказ: {{number}}, {{origin_id}} → {{destination_id}}</p>{{/shipment_id}}
<table><tr><th>№</th><th>Наименование работ (услуг)</th><th style="text-align:right">Количество</th><th style="text-align:right">Цена</th><th style="text-align:right">Сумма</th><th style="text-align:right">НДС</th><th style="text-align:right">Всего</th></tr>
{{#lines}}<tr><td>{{@index}}</td><td>{{description}}</td><td style="text-align:right">{{qty}}</td><td style="text-align:right">{{rate | money}}</td><td style="text-align:right">{{amount}}</td><td style="text-align:right">{{tax_amount}}</td><td style="text-align:right">{{line_total}}</td></tr>{{/lines}}
<tr><td colspan="4"><strong>Итого, {{currency_id}}</strong></td><td style="text-align:right"><strong>{{subtotal}}</strong></td><td style="text-align:right"><strong>{{tax_total}}</strong></td><td style="text-align:right"><strong>{{total}}</strong></td></tr></table>
<p>Вышеперечисленные работы (услуги) выполнены полностью и в срок. Заказчик претензий по объёму, качеству и срокам оказания услуг не имеет.</p>
<table class="plain"><tr><td>Сдал: Исполнитель<br><br>{{company.director_title}} ______________ {{company.director}}</td><td>Принял: Заказчик<br><br>______________ / ______________</td></tr></table>`],
  },
  {
    code: 'RECON_COVER', name: 'Reconciliation Act Cover Letter', object: 'organization', type: 'LETTER', about: 'Letter sent with the act of reconciliation of mutual settlements',
    en: ['Reconciliation Act — Cover Letter', `<p class="right">{{today | date_long}}</p>
<p>To: <strong>{{name}}</strong><br>{{address}}{{#city}}, {{city}}{{/city}}</p>
<p>Dear Sir or Madam,</p>
<p>Please find enclosed the act of reconciliation of mutual settlements between {{company.registered_name}} and {{name}} as at {{today | date_long}}, in two copies.</p>
<p>We kindly ask you to check the balances against your own records, sign and stamp both copies and return one of them to us within 10 working days. If your records differ, please send us your statement of differences with copies of the supporting documents.</p>
<p>If we do not hear from you within this time, we will take the balance shown in the act as agreed.</p>
<p>Yours faithfully,<br>{{company.chief_accountant}}<br>Chief Accountant, {{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
    ru: ['Сопроводительное письмо к акту сверки взаиморасчётов', `<p class="right">{{today | date_long}}</p>
<p>Кому: <strong>{{name}}</strong><br>{{address}}{{#city}}, {{city}}{{/city}}</p>
<p>Уважаемые коллеги!</p>
<p>Направляем Вам акт сверки взаимных расчётов между {{company.registered_name}} и {{name}} по состоянию на {{today | date_long}} в двух экземплярах.</p>
<p>Просим сверить данные с Вашим учётом, подписать оба экземпляра, скрепить их печатью и вернуть один экземпляр в наш адрес в течение 10 рабочих дней. При наличии расхождений просим направить протокол разногласий с копиями подтверждающих документов.</p>
<p>Если в указанный срок ответ не поступит, сальдо, указанное в акте, будет считаться подтверждённым.</p>
<p>С уважением,<br>{{company.chief_accountant}}<br>Главный бухгалтер, {{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
  },
  {
    code: 'EMPLOYMENT_CONTRACT', name: 'Employment Contract', object: 'employee', type: 'EMPLOYMENT_CONTRACT', about: 'Employment contract with the position, pay and leave of an employee',
    en: ['Employment Contract — {{name}}', `<p class="right">{{company.city}}, {{today | date_long}}</p>
<p><strong>{{company.registered_name}}</strong>, BIN {{company.bin}}, represented by its {{company.director_title}} {{company.director}} (the "Employer"), and <strong>{{name}}</strong> (the "Employee"), employee code {{code}}, have concluded this employment contract as follows.</p>
<h3>1. Position and place of work</h3>
<p>1.1. The Employee is employed as {{designation}}{{#department_id}} in the {{department_id}} department{{/department_id}}{{#branch_id}}, at the office {{branch_id}}{{/branch_id}}. Type of employment: {{employment_type}}.</p>
<p>1.2. The Employee starts work on {{join_date | date_long}}{{#manager_id}} and reports to {{manager_id.name}}{{/manager_id}}.</p>
<h3>2. Pay and working time</h3>
<p>2.1. The monthly salary is {{monthly_salary}} before the taxes and contributions withheld under the law, paid not later than the 10th day of the following month.</p>
<p>2.2. The working week is five days and 40 hours. Paid annual leave is {{annual_leave_days}} calendar days.</p>
<h3>3. Duties of the parties</h3>
<p>3.1. The Employee performs the duties of the position in good faith, follows the internal rules, the health and safety requirements and keeps the Employer's commercial information confidential.</p>
<p>3.2. The Employer provides the work, safe working conditions, the equipment needed and timely payment.</p>
<h3>4. Term and termination</h3>
<p>4.1. This contract is concluded for an indefinite term and may be ended on the grounds and in the way set by the labour law.</p>
<table class="plain"><tr><td>Employer<br>{{company.registered_name}}<br><br>{{company.director_title}} ______________ {{company.director}}</td><td>Employee<br>{{name}}<br>{{address}}<br><br>______________</td></tr></table>`],
    ru: ['Трудовой договор — {{name}}', `<p class="right">{{company.city}}, {{today | date_long}}</p>
<p><strong>{{company.registered_name}}</strong>, БИН {{company.bin}}, в лице {{company.director_title}} {{company.director}}, именуемое в дальнейшем «Работодатель», с одной стороны, и <strong>{{name}}</strong>, табельный номер {{code}}, именуемый(-ая) в дальнейшем «Работник», с другой стороны, заключили настоящий трудовой договор о нижеследующем.</p>
<h3>1. Должность и место работы</h3>
<p>1.1. Работник принимается на работу на должность: {{designation}}{{#department_id}}, подразделение: {{department_id}}{{/department_id}}{{#branch_id}}, место работы: {{branch_id}}{{/branch_id}}. Вид занятости: {{employment_type}}.</p>
<p>1.2. Дата начала работы: {{join_date | date_long}}{{#manager_id}}. Непосредственный руководитель: {{manager_id.name}}{{/manager_id}}.</p>
<h3>2. Оплата труда и рабочее время</h3>
<p>2.1. Должностной оклад составляет {{monthly_salary}} в месяц до удержания налогов и обязательных отчислений, предусмотренных законодательством. Заработная плата выплачивается не позднее 10-го числа следующего месяца.</p>
<p>2.2. Работнику устанавливается пятидневная рабочая неделя продолжительностью 40 часов. Оплачиваемый ежегодный трудовой отпуск — {{annual_leave_days}} календарных дней.</p>
<h3>3. Обязанности сторон</h3>
<p>3.1. Работник добросовестно выполняет трудовые обязанности, соблюдает правила внутреннего распорядка, требования безопасности и охраны труда и не разглашает коммерческую тайну Работодателя.</p>
<p>3.2. Работодатель предоставляет работу, обусловленную договором, обеспечивает безопасные условия труда, необходимое оборудование и своевременную выплату заработной платы.</p>
<h3>4. Срок действия и прекращение договора</h3>
<p>4.1. Договор заключён на неопределённый срок и может быть прекращён по основаниям и в порядке, установленным трудовым законодательством.</p>
<table class="plain"><tr><td>Работодатель<br>{{company.registered_name}}<br><br>{{company.director_title}} ______________ {{company.director}}</td><td>Работник<br>{{name}}<br>{{address}}<br><br>______________</td></tr></table>`],
  },
  {
    code: 'JSA', name: 'Risk Assessment / JSA Form', object: 'shipment', type: 'JSA', about: 'Risk assessment form for the work on a job',
    en: ['Risk Assessment / Job Safety Analysis — Job {{number}}', `<table><tr><th style="width:30%">Job</th><th>Details</th></tr>
<tr><td>Customer</td><td>{{customer_id.name}}</td></tr>
<tr><td>Route</td><td>{{origin_id}} → {{destination_id}} ({{mode}}, {{load_type}})</td></tr>
<tr><td>Cargo</td><td>{{commodity}} · {{pkgs}} packages · {{gross_weight}} kg · {{volume}} m³</td></tr>
<tr><td>Dangerous goods</td><td>{{is_hazardous}}{{#temperature}} · temperature {{temperature}}{{/temperature}}</td></tr>
<tr><td>Operations owner</td><td>{{operator_id}}</td></tr>
<tr><td>Date of assessment</td><td>{{today | date_long}}</td></tr></table>
<table><tr><th>#</th><th style="width:24%">Step of the job</th><th style="width:24%">Hazard</th><th>Who may be harmed</th><th>Likelihood (1–5)</th><th>Severity (1–5)</th><th style="width:22%">Controls</th></tr>
<tr><td>1</td><td>Loading and lashing</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>2</td><td>Carriage on the main leg</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>3</td><td>Transshipment and storage</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>4</td><td>Unloading and delivery</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>5</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr></table>
<p>Risk = likelihood × severity. A risk of 15 or more needs the approval of the HSSE manager before the work starts. Everyone taking part is briefed on this assessment and signs below.</p>
<table class="plain"><tr><td>Prepared by<br><br>______________ {{user.name}}</td><td>Approved by (HSSE)<br><br>______________ / ______________</td></tr></table>`],
    ru: ['Оценка рисков / Анализ безопасности работ — заказ {{number}}', `<table><tr><th style="width:30%">Заказ</th><th>Сведения</th></tr>
<tr><td>Клиент</td><td>{{customer_id.name}}</td></tr>
<tr><td>Маршрут</td><td>{{origin_id}} → {{destination_id}} ({{mode}}, {{load_type}})</td></tr>
<tr><td>Груз</td><td>{{commodity}} · мест: {{pkgs}} · {{gross_weight}} кг · {{volume}} м³</td></tr>
<tr><td>Опасный груз</td><td>{{is_hazardous}}{{#temperature}} · температурный режим {{temperature}}{{/temperature}}</td></tr>
<tr><td>Ответственный за операцию</td><td>{{operator_id}}</td></tr>
<tr><td>Дата оценки</td><td>{{today | date_long}}</td></tr></table>
<table><tr><th>№</th><th style="width:24%">Этап работ</th><th style="width:24%">Опасность</th><th>Кто может пострадать</th><th>Вероятность (1–5)</th><th>Тяжесть (1–5)</th><th style="width:22%">Меры контроля</th></tr>
<tr><td>1</td><td>Погрузка и крепление груза</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>2</td><td>Перевозка на основном плече</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>3</td><td>Перевалка и хранение</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>4</td><td>Выгрузка и доставка</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr>
<tr><td>5</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td><td>&nbsp;</td></tr></table>
<p>Риск = вероятность × тяжесть. При уровне риска 15 и выше работы начинаются только после согласования с руководителем службы ОТ, ПБ и ООС. Все участники работ ознакомлены с настоящей оценкой под подпись.</p>
<table class="plain"><tr><td>Составил<br><br>______________ {{user.name}}</td><td>Согласовано (ОТ, ПБ и ООС)<br><br>______________ / ______________</td></tr></table>`],
  },
  {
    code: 'PAYMENT_REMINDER', name: 'Payment Reminder', object: 'invoice', type: 'LETTER', about: 'Letter reminding a customer of an invoice that is due', status: 'Posted,Partially Paid', cond: ['type', 'Customer Invoice'],
    en: ['Payment Reminder — Invoice {{number}}', `<p class="right">{{today | date_long}}</p>
<p>To: <strong>{{party_id.name}}</strong><br>{{party_id.address}}{{#party_id.city}}, {{party_id.city}}{{/party_id.city}}</p>
<p>Dear Sir or Madam,</p>
<p>According to our records, invoice <strong>{{number}}</strong> of {{invoice_date | date_long}} for {{currency_id}} {{total}} was due on <strong>{{due_date | date_long}}</strong>. The amount still outstanding is <strong>{{currency_id}} {{balance}}</strong>.</p>
<p>We kindly ask you to settle this amount within five working days and to send us the payment advice. If the payment has already been made, please disregard this letter and accept our thanks.</p>
<p>Our bank details:<br>{{company.bank_details}}</p>
<p>Yours faithfully,<br>{{user.name}}<br>{{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
    ru: ['Напоминание об оплате — счёт {{number}}', `<p class="right">{{today | date_long}}</p>
<p>Кому: <strong>{{party_id.name}}</strong><br>{{party_id.address}}{{#party_id.city}}, {{party_id.city}}{{/party_id.city}}</p>
<p>Уважаемые коллеги!</p>
<p>По данным нашего учёта, срок оплаты счёта <strong>№ {{number}}</strong> от {{invoice_date | date_long}} на сумму {{total}} {{currency_id}} истёк <strong>{{due_date | date_long}}</strong>. Сумма задолженности на сегодня составляет <strong>{{balance}} {{currency_id}}</strong>.</p>
<p>Просим погасить задолженность в течение пяти рабочих дней и направить нам копию платёжного поручения. Если оплата уже произведена, просим считать данное письмо недействительным и принять нашу благодарность.</p>
<p>Наши банковские реквизиты:<br>{{company.bank_details}}</p>
<p>С уважением,<br>{{user.name}}<br>{{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
  },
  {
    code: 'ARRIVAL_NOTICE', name: 'Notice of Arrival', object: 'shipment', type: 'NOTICE', about: 'Notice to the consignee that the cargo has arrived or is about to',
    en: ['Notice of Arrival — Job {{number}}', `<p class="right">{{today | date_long}}</p>
<p>To: <strong>{{consignee_id.name}}</strong>{{^consignee_id}}<strong>{{customer_id.name}}</strong>{{/consignee_id}}</p>
<p>Dear Sir or Madam,</p>
<p>We inform you that the consignment below {{#ata}}arrived at {{destination_id}} on {{ata | date_long}}{{/ata}}{{^ata}}is expected to arrive at {{destination_id}} on {{eta | date_long}}{{/ata}}.</p>
<table><tr><th style="width:34%">Consignment</th><th>Details</th></tr>
<tr><td>Our reference</td><td>{{number}}</td></tr>
<tr><td>Transport document</td><td>{{hbl_no}}{{#mbl_no}} / {{mbl_no}}{{/mbl_no}}</td></tr>
<tr><td>Carrier, voyage / flight</td><td>{{carrier_id}} {{voyage_no}}</td></tr>
<tr><td>From</td><td>{{origin_id}}</td></tr>
<tr><td>Cargo</td><td>{{commodity}} · {{pkgs}} packages · {{gross_weight}} kg · {{volume}} m³</td></tr></table>
{{#containers}}<p>Container {{container_no}} ({{container_type_id}}), free days: {{free_days}}</p>{{/containers}}
<p>Please arrange customs clearance and settle the outstanding charges so that the cargo can be released. Storage and demurrage are charged after the free period.</p>
<p>Yours faithfully,<br>{{operator_id}}<br>{{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
    ru: ['Уведомление о прибытии груза — заказ {{number}}', `<p class="right">{{today | date_long}}</p>
<p>Кому: <strong>{{consignee_id.name}}</strong>{{^consignee_id}}<strong>{{customer_id.name}}</strong>{{/consignee_id}}</p>
<p>Уважаемые коллеги!</p>
<p>Сообщаем, что указанный ниже груз {{#ata}}прибыл в пункт назначения {{destination_id}} {{ata | date_long}}{{/ata}}{{^ata}}ожидается к прибытию в пункт назначения {{destination_id}} {{eta | date_long}}{{/ata}}.</p>
<table><tr><th style="width:34%">Груз</th><th>Сведения</th></tr>
<tr><td>Наш номер</td><td>{{number}}</td></tr>
<tr><td>Перевозочный документ</td><td>{{hbl_no}}{{#mbl_no}} / {{mbl_no}}{{/mbl_no}}</td></tr>
<tr><td>Перевозчик, рейс</td><td>{{carrier_id}} {{voyage_no}}</td></tr>
<tr><td>Пункт отправления</td><td>{{origin_id}}</td></tr>
<tr><td>Груз</td><td>{{commodity}} · мест: {{pkgs}} · {{gross_weight}} кг · {{volume}} м³</td></tr></table>
{{#containers}}<p>Контейнер {{container_no}} ({{container_type_id}}), бесплатное время: {{free_days}} дней</p>{{/containers}}
<p>Просим организовать таможенное оформление и оплатить причитающиеся платежи для выдачи груза. По истечении бесплатного периода начисляются плата за хранение и демередж.</p>
<p>С уважением,<br>{{operator_id}}<br>{{company.registered_name}}<br>{{company.phone}} {{company.email}}</p>`],
  },
];
