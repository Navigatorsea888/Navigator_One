// Safe expression evaluator shared by server and browser.
// Supports: numbers, 'strings', identifiers (incl. parent.field), + - * /, comparisons,
// and the functions max, min, round, abs, ceil, floor, if, days, today.
// No access to anything except the row passed in - never uses eval/Function.

type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'id'; v: string }
  | { k: 'neg'; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'call'; fn: string; args: Node[] };

type Tok = { t: 'num' | 'str' | 'id' | 'op'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\n' || c === '\t') { i++; continue; }
    if (/[0-9.]/.test(c)) {
      let j = i; while (j < src.length && /[0-9.]/.test(src[j])) j++;
      out.push({ t: 'num', v: src.slice(i, j) }); i = j; continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i; while (j < src.length && /[A-Za-z0-9_.]/.test(src[j])) j++;
      out.push({ t: 'id', v: src.slice(i, j) }); i = j; continue;
    }
    if (c === "'" || c === '"') {
      const j = src.indexOf(c, i + 1);
      if (j < 0) throw new Error('Unterminated string in formula');
      out.push({ t: 'str', v: src.slice(i + 1, j) }); i = j + 1; continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '>=', '<='].includes(two)) { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/(),<>'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    throw new Error(`Unexpected character "${c}" in formula`);
  }
  return out;
}

function parse(src: string): Node {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (v: string) => peek()?.t === 'op' && peek().v === v;
  const expect = (v: string) => { if (!isOp(v)) throw new Error(`Expected "${v}" in formula: ${src}`); p++; };

  function primary(): Node {
    const t = toks[p++];
    if (!t) throw new Error(`Unexpected end of formula: ${src}`);
    if (t.t === 'num') return { k: 'num', v: parseFloat(t.v) };
    if (t.t === 'str') return { k: 'str', v: t.v };
    if (t.t === 'id') {
      if (isOp('(')) {
        p++;
        const args: Node[] = [];
        if (!isOp(')')) { do { args.push(cmp()); } while (isOp(',') && ++p); }
        expect(')');
        return { k: 'call', fn: t.v, args };
      }
      return { k: 'id', v: t.v };
    }
    if (t.v === '(') { const e = cmp(); expect(')'); return e; }
    throw new Error(`Unexpected "${t.v}" in formula: ${src}`);
  }
  function unary(): Node { if (isOp('-')) { p++; return { k: 'neg', a: unary() }; } return primary(); }
  function mul(): Node { let a = unary(); while (isOp('*') || isOp('/')) { const op = toks[p++].v; a = { k: 'bin', op, a, b: unary() }; } return a; }
  function add(): Node { let a = mul(); while (isOp('+') || isOp('-')) { const op = toks[p++].v; a = { k: 'bin', op, a, b: mul() }; } return a; }
  function cmp(): Node {
    const a = add();
    if (peek()?.t === 'op' && ['==', '!=', '>', '<', '>=', '<='].includes(peek().v)) { const op = toks[p++].v; return { k: 'bin', op, a, b: add() }; }
    return a;
  }
  const tree = cmp();
  if (p < toks.length) throw new Error(`Unexpected "${toks[p].v}" in formula: ${src}`);
  return tree;
}

const cache = new Map<string, Node>();
const num = (v: any): number => { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : 0; };
const dayNum = (v: any): number | null => {
  if (!v) return null;
  const d = Date.parse(String(v).slice(0, 10) + 'T00:00:00Z');
  return Number.isNaN(d) ? null : Math.floor(d / 86400000);
};
/** Today's date where the program runs (the server's TZ, or the browser's), not the UTC date. */
export const todayStr = (): string => {
  const d = new Date(), p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function lookup(row: Record<string, any>, path: string): any {
  if (!path.includes('.')) return row[path];
  let cur: any = row;
  for (const part of path.split('.')) { if (cur == null) return undefined; cur = cur[part]; }
  return cur;
}

function ev(n: Node, row: Record<string, any>): any {
  switch (n.k) {
    case 'num': return n.v;
    case 'str': return n.v;
    case 'id': return lookup(row, n.v);
    case 'neg': return -num(ev(n.a, row));
    case 'bin': {
      const a = ev(n.a, row), b = ev(n.b, row);
      switch (n.op) {
        case '+': return num(a) + num(b);
        case '-': return num(a) - num(b);
        case '*': return num(a) * num(b);
        case '/': { const d = num(b); return d === 0 ? 0 : num(a) / d; }
        case '==': return typeof a === 'string' || typeof b === 'string' ? String(a ?? '') === String(b ?? '') : num(a) === num(b);
        case '!=': return typeof a === 'string' || typeof b === 'string' ? String(a ?? '') !== String(b ?? '') : num(a) !== num(b);
        case '>': return num(a) > num(b);
        case '<': return num(a) < num(b);
        case '>=': return num(a) >= num(b);
        case '<=': return num(a) <= num(b);
      }
      return 0;
    }
    case 'call': {
      const arg = (i: number) => ev(n.args[i], row);
      switch (n.fn) {
        case 'max': return Math.max(...n.args.map((x) => num(ev(x, row))));
        case 'min': return Math.min(...n.args.map((x) => num(ev(x, row))));
        case 'abs': return Math.abs(num(arg(0)));
        case 'ceil': return Math.ceil(num(arg(0)) - 1e-9);
        case 'floor': return Math.floor(num(arg(0)) + 1e-9);
        case 'round': return roundTo(num(arg(0)), n.args.length > 1 ? num(arg(1)) : 2);
        case 'if': return ev(n.args[0], row) ? arg(1) : arg(2);
        case 'today': return todayStr();
        case 'days': { const a = dayNum(arg(0)), b = dayNum(arg(1)); return a == null || b == null ? 0 : b - a; }
        default: throw new Error(`Unknown function ${n.fn}()`);
      }
    }
  }
}

/** Round half away from zero. The small bias absorbs binary noise (5.015 is stored as 5.01499…) so money rounds the way people expect. */
export function roundTo(v: number, dp = 2): number {
  const m = Math.pow(10, dp), x = Number(v) || 0;
  return ((x < 0 ? -1 : 1) * Math.round(Math.abs(x) * m + 1e-7)) / m || 0;
}

export function evalFormula(expr: string, row: Record<string, any>): any {
  let tree = cache.get(expr);
  if (!tree) { tree = parse(expr); cache.set(expr, tree); }
  return ev(tree, row);
}

interface FLike { name: string; type: string; formula?: string; agg?: { child: string; expr: string } }
interface ELike { fields: FLike[]; children?: { name: string; entity: string }[] }

const dpFor = (type: string) => (type === 'money' ? 2 : type === 'int' ? 0 : 4);

function applyRow(def: ELike, row: Record<string, any>, scope: Record<string, any>) {
  for (const f of def.fields) {
    if (!f.formula) continue;
    const v = evalFormula(f.formula, scope);
    row[f.name] = scope[f.name] = ['money', 'number', 'int'].includes(f.type) ? roundTo(num(v), dpFor(f.type)) : v;
  }
}

/** Recompute all formula/aggregate fields of a record (and its child rows) in place. */
export function computeRecord(def: ELike, defs: Record<string, ELike>, rec: Record<string, any>): Record<string, any> {
  const kids = rec.children || {};
  for (const ch of def.children || []) {
    const cdef = defs[ch.entity];
    for (const row of kids[ch.name] || []) applyRow(cdef, row, { ...row, parent: rec });
  }
  for (const f of def.fields) {
    if (f.agg) {
      const rows: any[] = kids[f.agg.child] || [];
      const total = rows.reduce((s, r) => s + num(evalFormula(f.agg!.expr, r)), 0);
      rec[f.name] = roundTo(total, dpFor(f.type));
    } else if (f.formula) {
      const v = evalFormula(f.formula, rec);
      rec[f.name] = ['money', 'number', 'int'].includes(f.type) ? roundTo(num(v), dpFor(f.type)) : v;
    }
  }
  // child rows may depend on parent values that were just aggregated (e.g. parent.ex_rate): second pass
  for (const ch of def.children || []) {
    const cdef = defs[ch.entity];
    for (const row of kids[ch.name] || []) applyRow(cdef, row, { ...row, parent: rec });
  }
  return rec;
}
