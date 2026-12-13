// Lists the on-screen texts of the application for the language packs (server/src/i18n/<code>.json).
//   node src/tools/labels.ts            every text, as a JSON array
//   node src/tools/labels.ts ru         the texts the Russian pack does not have yet
//   node src/tools/labels.ts ru --count just the numbers
// The texts come from the same metadata the screens are drawn from (objects, fields, buttons, tabs, views, menus,
// reports, dashboards) and from the fixed words in the browser code that pass through t('…').
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../modules/index.ts';
import { menuLabels } from '../app.ts';
import { allEntities } from '../core/meta.ts';
import { allBoards } from '../core/registry.ts';
import { PACK_FILES, packOf } from '../i18n.ts';
import { REPORTS } from '../services/reports.ts';
import { MONTHS_LONG, MONTHS_SHORT } from '../../../shared/pattern.ts';

export function allLabels(): string[] {
  const out = new Set<string>();
  const add = (s: any) => { if (typeof s === 'string' && s.trim() && /[A-Za-z]/.test(s)) out.add(s.trim()); };
  for (const e of allEntities()) {
    add(e.label); add(e.plural);
    for (const f of e.fields) { if (f.hidden || f.secret) continue; add(f.label); add(f.help); if (f.type === 'enum') (f.options ?? []).forEach(add); }
    e.children?.forEach((c) => add(c.label));
    e.actions?.forEach((a) => { add(a.label); add(a.confirm); });
    e.sections?.forEach((s) => { add(s.title); add(s.tab); });
    e.views?.forEach((v) => add(v.label));
    e.docs?.forEach((d) => add(d.label));
    e.related?.forEach((r) => add(r.label));
  }
  menuLabels().forEach(add);
  for (const b of allBoards()) { add(b.label); add(b.description); b.params?.forEach((p) => { add(p.label); p.options?.forEach(add); }); }
  // Boards and reports build their headings while they run: figure names, table titles, column names and the
  // "nothing to show" lines are plain texts in the server code, picked up here by the name of the property.
  const server = fileURLToPath(new URL('../', import.meta.url));
  const scan = (dir: string) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) scan(p);
      else if (f.name.endsWith('.ts')) for (const m of fs.readFileSync(p, 'utf8').matchAll(/\b(?:label|title|sub|empty|hint): '((?:[^'\\]|\\.)+)'/g)) add(m[1].replace(/\\'/g, "'"));
    }
  };
  scan(path.join(server, 'modules')); scan(path.join(server, 'services'));
  for (const r of REPORTS) { add(r.label); add(r.group); add(r.description); r.params.forEach((p) => add(p.label)); }
  const web = fileURLToPath(new URL('../../../web/src/', import.meta.url));
  const walk = (dir: string) => {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(f.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(/\bt[k]?\('((?:[^'\\]|\\.)+)'\)/g)) add(m[1].replace(/\\'/g, "'"));
    }
  };
  walk(web);
  add('New {0}'); // the "New <object>" button, as one phrase (tNew in web/src/lib.tsx)
  // sentences with figures that boards and reports build while they run, as patterns (collected by tools/patterns.ts)
  const patterns = fileURLToPath(new URL('../i18n/patterns.json', import.meta.url));
  if (fs.existsSync(patterns)) (JSON.parse(fs.readFileSync(patterns, 'utf8')) as string[]).forEach(add);
  [...MONTHS_SHORT, ...MONTHS_LONG].forEach(add); // month names inside dates
  return [...out].sort((a, b) => a.localeCompare(b));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const code = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null;
  const all = allLabels();
  if (!code) console.log(process.argv.includes('--count') ? all.length : JSON.stringify(all, null, 0));
  else {
    const lang = Object.keys(PACK_FILES).find((l) => PACK_FILES[l] === code);
    if (!lang) { console.error(`Unknown pack "${code}". Packs: ${Object.values(PACK_FILES).join(', ')}`); process.exit(1); }
    const have = packOf(lang);
    const missing = all.filter((s) => !have[s]);
    console.log(process.argv.includes('--count') ? `${code}: ${all.length - missing.length} of ${all.length} texts translated, ${missing.length} missing` : JSON.stringify(missing, null, 0));
  }
  process.exit(0);
}
