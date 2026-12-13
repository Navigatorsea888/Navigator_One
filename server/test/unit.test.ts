import { describe, expect, it } from 'vitest';
import { computeRecord, evalFormula, roundTo } from '../../shared/formula.ts';
import { chargeableWeight, validContainerNo } from '../src/modules/common.ts';
import { hashPassword, verifyPassword } from '../src/core/auth.ts';
import { coerce } from '../src/core/crud.ts';
import { r2 } from '../src/core/errors.ts';
import { sslFor, zoneCommands } from '../src/db/adapter.ts';

describe('formula evaluator', () => {
  it('does arithmetic with precedence and parentheses', () => {
    expect(evalFormula('2 + 3 * 4', {})).toBe(14);
    expect(evalFormula('(2 + 3) * 4', {})).toBe(20);
    expect(evalFormula('-qty * rate', { qty: 2, rate: 5 })).toBe(-10);
  });
  it('treats blanks as zero and never divides by zero', () => {
    expect(evalFormula('qty * rate', { qty: null, rate: '' })).toBe(0);
    expect(evalFormula('a / b', { a: 10, b: 0 })).toBe(0);
  });
  it('supports functions, comparisons and parent paths', () => {
    expect(evalFormula('max(a, b * 2)', { a: 3, b: 4 })).toBe(8);
    expect(evalFormula('round(a / 3, 2)', { a: 10 })).toBe(3.33);
    expect(evalFormula('if(mode == "AIR", 1, 2)', { mode: 'AIR' })).toBe(1);
    expect(evalFormula('if(x > 0, x, 0)', { x: -4 })).toBe(0);
    expect(evalFormula('qty * parent.ex_rate', { qty: 3, parent: { ex_rate: 88 } })).toBe(264);
    expect(evalFormula('days(a, b) + 1', { a: '2026-12-01', b: '2026-12-05' })).toBe(5);
  });
  it('rejects anything that is not a formula', () => {
    expect(() => evalFormula('process.exit()', {})).toThrow();
    expect(() => evalFormula('a; b', {})).toThrow();
    expect(() => evalFormula('constructor.constructor("x")()', {})).toThrow();
  });
  it('rounds half up reliably', () => {
    expect(roundTo(1.005, 2)).toBe(1.01);
    expect(roundTo(2.675, 2)).toBe(2.68);
    expect(r2(1.005)).toBe(1.01);
    expect(r2(-1.005)).toBe(-1.01);
  });
  it('computes child formulas then parent aggregates', () => {
    const line = { fields: [{ name: 'qty', type: 'number' }, { name: 'rate', type: 'number' }, { name: 'amount', type: 'money', formula: 'qty * rate' }, { name: 'base', type: 'money', formula: 'amount * parent.ex_rate' }] };
    const doc = { fields: [{ name: 'ex_rate', type: 'number' }, { name: 'subtotal', type: 'money', agg: { child: 'lines', expr: 'amount' } }, { name: 'total', type: 'money', formula: 'subtotal * 1.18' }], children: [{ name: 'lines', entity: 'line' }] };
    const rec = computeRecord(doc, { line, doc }, { ex_rate: 88, children: { lines: [{ qty: 2, rate: 100.555 }, { qty: 1, rate: 50 }] } });
    expect(rec.children.lines[0].amount).toBe(201.11);
    expect(rec.children.lines[0].base).toBe(17697.68);
    expect(rec.subtotal).toBe(251.11);
    expect(rec.total).toBe(296.31);
  });
});

describe('logistics helpers', () => {
  it('validates ISO 6346 container check digits', () => {
    expect(validContainerNo('CSQU3054383')).toBe(true);
    expect(validContainerNo('csqu 305438-3')).toBe(true);
    expect(validContainerNo('CSQU3054384')).toBe(false);
    expect(validContainerNo('ABC1234567')).toBe(false);
    expect(validContainerNo('')).toBe(false);
  });
  it('computes chargeable weight per mode', () => {
    expect(chargeableWeight('AIR', 100, 1)).toBe(166.67); // volumetric wins at 1:6000
    expect(chargeableWeight('AIR', 500, 1)).toBe(500);
    expect(chargeableWeight('SEA', 2500, 1.8)).toBe(2.5); // revenue tons: weight wins
    expect(chargeableWeight('SEA', 800, 3.2)).toBe(3.2);
    expect(chargeableWeight('LAND', 100, 1)).toBe(333);
  });
});

describe('core', () => {
  it('hashes and verifies passwords', () => {
    const h = hashPassword('Secret123');
    expect(h).not.toContain('Secret123');
    expect(verifyPassword('Secret123', h)).toBe(true);
    expect(verifyPassword('secret123', h)).toBe(false);
    expect(verifyPassword('x', null)).toBe(false);
  });
  it('coerces and rejects field values', () => {
    const f = (type: any, extra: any = {}) => ({ name: 'x', label: 'X', type, ...extra });
    expect(coerce(f('money'), '1,234.50')).toBe(1234.5);
    expect(coerce(f('int'), '')).toBeNull();
    expect(coerce(f('bool'), 'true')).toBe(true);
    expect(coerce(f('date'), '2026-12-10T10:00:00Z')).toBe('2026-12-10');
    expect(() => coerce(f('date'), '10/12/2026')).toThrow();
    expect(() => coerce(f('number'), 'abc')).toThrow();
    expect(() => coerce(f('enum', { options: ['A', 'B'] }), 'C')).toThrow();
    expect(() => coerce(f('ref'), '1; DROP TABLE users')).toThrow();
  });
});

describe('database TLS setting', () => {
  it('leaves a plain local connection unencrypted', () => {
    expect(sslFor('postgres://u:p@127.0.0.1:5432/db', '', '').ssl).toBe(false);
  });
  it('encrypts hosted Supabase connections without being asked', () => {
    const r = sslFor('postgresql://postgres.abc:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres', '', '');
    expect(r.ssl).toEqual({ rejectUnauthorized: false });
  });
  it('follows sslmode from the URL and removes it', () => {
    expect(sslFor('postgres://u:p@db.example.com/db?sslmode=require', '', '')).toEqual({ url: 'postgres://u:p@db.example.com/db', ssl: { rejectUnauthorized: false } });
    expect(sslFor('postgres://u:p@db.example.com/db?sslmode=verify-full', '', '').ssl).toEqual({ rejectUnauthorized: true });
    expect(sslFor('postgres://u:p@abc.supabase.co/db?sslmode=disable', '', '').ssl).toBe(false);
  });
  it('lets DATABASE_SSL override the URL and rejects unknown values', () => {
    expect(sslFor('postgres://u:p@db.example.com/db?sslmode=disable', 'verify', '').ssl).toEqual({ rejectUnauthorized: true });
    expect(() => sslFor('postgres://u:p@db.example.com/db', 'maybe', '')).toThrow();
  });
});

describe('time zone of the database session', () => {
  it('tries the current name before the old one Node reports, and ends with the plain distance from UTC', () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = 'Asia/Kolkata';
      expect(zoneCommands()[0]).toBe("SET TIME ZONE 'Asia/Kolkata'");
      expect(zoneCommands().at(-1)).toBe("SET TIME ZONE INTERVAL '+05:30' HOUR TO MINUTE");
      process.env.TZ = 'America/St_Johns';
      expect(zoneCommands().at(-1)).toMatch(/INTERVAL '-0[23]:30'/);
    } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
  });
});
