// Collects the sentences that dashboards and reports build while they run, for the language packs.
//   node src/tools/patterns.ts http://127.0.0.1:4000 admin@navigatorsealand.com <password>
// Signs in to a running server (use one with demo data, in English), opens the home dashboard, every board and every
// report, and writes what it reads to server/src/i18n/patterns.json: tile hints, notes, table titles and column
// names that are not fixed texts of the code. Figures and dates become placeholders ("5 in transit" → "{0} in
// transit", see shared/pattern.ts), so one entry serves any figure. The list only holds what the demo data
// happened to produce; run it again after adding boards, then `node src/tools/labels.ts <code>` lists what a pack lacks.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toPattern } from '../../../shared/pattern.ts';
import { allLabels } from './labels.ts';

const [base, email, password] = process.argv.slice(2);
if (!base || !email || !password) { console.error('Use: patterns.ts <server address> <admin email> <password>'); process.exit(2); }
const FILE = fileURLToPath(new URL('../i18n/patterns.json', import.meta.url));
const known = new Set(allLabels());

const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
if (!login.ok) { console.error(`Sign-in failed (${login.status})`); process.exit(1); }
const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const get = async (u: string): Promise<any> => { const r = await fetch(base + u, { headers: { cookie } }); return r.ok ? r.json() : null; };

// names of records are data, not interface text: a sentence that quotes one is left out
const names = new Set<string>();
for (const e of ['legal_entity', 'organization', 'branch', 'plat_course', 'plat_release', 'yard_site', 'hrt_course', 'hrt_appraisal_cycle']) for (const r of (await get(`/api/e/${e}?limit=500`))?.rows ?? []) for (const k of ['name', 'title', 'code', 'legal_name', 'summary']) if (typeof r[k] === 'string' && r[k].length >= 4) names.add(r[k]);
const company = (await get('/api/meta'))?.company?.name; if (company) names.add(company);

const SKIP = ['Lists screened against'];
const found = new Set<string>();
const take = (s: any) => {
  if (typeof s !== 'string' || !/[A-Za-z]{2}/.test(s)) return;
  const text = s.trim(), { pattern } = toPattern(text);
  if (known.has(text) || known.has(pattern) || pattern.length > 400 || [...names].some((n) => text.includes(n))) return;
  // a figure alone, a record number ("MEC2026-11") or a list of data names is not a sentence to translate
  if (!/[A-Za-z]{2}/.test(pattern.replace(/\{\d+\}/g, '')) || /[A-Z]{2,}\{\d+\}/.test(pattern) || SKIP.some((x) => text.includes(x))) return;
  found.add(pattern);
};
const board = (b: any) => {
  if (!b) return;
  take(b.note);
  for (const t of b.tiles ?? []) { take(t.hint); take(t.label); if (t.format === 'text') take(t.value); }
  for (const x of b.bars ?? []) { take(x.title); take(x.sub); }
  for (const x of b.tables ?? []) {
    take(x.title); take(x.sub); take(x.empty);
    for (const c of x.columns ?? []) { take(c.label); if (c.type === 'status') for (const r of x.rows ?? []) take(r[c.key]); } // a status is drawn as a badge, in the user's language
  }
};
for (const b of (await get('/api/boards')) ?? []) board(await get('/api/boards/' + b.key));
for (const k of (await get('/api/dashboard'))?.kpis ?? []) { take(k.hint); take(k.label); }
for (const r of (await get('/api/reports')) ?? []) { const x = await get('/api/reports/' + r.key); take(x?.note); for (const c of x?.columns ?? []) take(c.label); }

const before: string[] = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf8')) : [];
const all = [...new Set([...before, ...found])].sort((a, b) => a.localeCompare(b));
fs.writeFileSync(FILE, JSON.stringify(all, null, 2) + '\n');
console.log(`${found.size} sentences read, ${all.length - before.length} new; ${all.length} in ${FILE}`);
