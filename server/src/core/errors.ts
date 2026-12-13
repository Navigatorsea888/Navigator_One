import { roundTo, todayStr } from '../../../shared/formula.ts';

export class AppError extends Error {
  status: number;
  details?: any;
  constructor(status: number, message: string, details?: any) {
    super(message);
    this.status = status;
    this.details = details;
  }
}
export const bad = (msg: string, details?: any) => new AppError(400, msg, details);
export const notFound = (what = 'Record') => new AppError(404, `${what} not found`);
export const forbidden = (msg = 'You do not have permission to do this') => new AppError(403, msg);
export const conflict = (msg: string) => new AppError(409, msg);

/** Translate PostgreSQL constraint errors into messages a user can act on. */
export function translateDbError(e: any, op: 'save' | 'delete' = 'save'): Error {
  if (e instanceof AppError) return e;
  const code = e?.code;
  if (code === '23505') {
    const m = /Key \((.+?)\)=\((.+?)\)/.exec(e.detail || '');
    return conflict(m ? `A record with ${m[1].replace(/_/g, ' ')} "${m[2]}" already exists` : 'Duplicate value');
  }
  if (code === '23503') {
    return op === 'delete'
      ? conflict('This record is used by other records and cannot be deleted')
      : bad('A referenced record does not exist. Reload the page and choose it again.');
  }
  if (code === '22P02' || code === '22003' || code === '22007' || code === '22008') return bad('One of the values is not valid (wrong type or too large)');
  return e;
}

export const r2 = (v: number): number => roundTo(v, 2);
export const r4 = (v: number): number => roundTo(v, 4);
export const n = (v: any): number => { const x = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(x) ? x : 0; };
/** Business date: the server's local date (set the TZ environment variable to the company's time zone). */
export const today = (): string => todayStr();
/** The calendar date of a moment where the server runs: the same clock as today(), not the UTC date. */
export const dayOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** The same for a date and time as records hold it (ISO text). */
export const dayOfStamp = (at: any): string => dayOf(new Date(at));
export const addDays = (date: string, days: number): string => {
  const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
};
