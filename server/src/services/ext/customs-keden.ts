// The link to KEDEN, the customs information system of Kazakhstan, built ready to connect. It is configured by two
// environment variables (KEDEN_API_URL, KEDEN_API_KEY); without them nothing is sent and the status says so. Every
// message — sent, refused, or only prepared — is kept in the exchange log with what came back. Tests (and a gateway of
// your own) replace the HTTP call with setKedenTransport(fn).
import { createRecord } from '../../core/crud.ts';
import { F, asSystem, defineEntity, type Ctx } from '../../core/meta.ts';
import { addTones } from '../../core/registry.ts';
import { registerGateway } from './customs-packs.ts';

export interface KedenRequest { op: 'submit' | 'status'; url: string; headers: Record<string, string>; body: any }
export interface KedenResponse { status: number; body: any }
export type KedenTransport = (req: KedenRequest) => Promise<KedenResponse>;
export type CustomsStatus = 'Submitted' | 'Registered' | 'Inspection' | 'Released' | 'Refused';
export interface CustomsReply { status: CustomsStatus; registration_no?: string | null; date?: string | null; message?: string | null }

const NOT_CONNECTED = 'Not connected — set KEDEN_API_URL and KEDEN_API_KEY';
let transport: KedenTransport | null = null;
/** Replace the HTTP call (tests, or a gateway of your own). Pass null to go back to HTTP. */
export const setKedenTransport = (fn: KedenTransport | null) => { transport = fn; };
const settings = () => ({ url: (process.env.KEDEN_API_URL ?? '').trim().replace(/\/+$/, ''), key: (process.env.KEDEN_API_KEY ?? '').trim() });
export function kedenState(): { connected: boolean; status: string } {
  const { url, key } = settings();
  if (!url || !key) return { connected: false, status: NOT_CONNECTED };
  let host = url;
  try { host = new URL(url).host; } catch { /* shown as typed */ }
  return { connected: true, status: `Connected to ${host}` };
}
registerGateway('KEDEN', kedenState);

const http: KedenTransport = async (req) => {
  const r = await fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(20_000) });
  let body: any = null;
  try { body = await r.json(); } catch { body = null; }
  return { status: r.status, body };
};

const WORDS: Record<string, CustomsStatus> = { registered: 'Registered', released: 'Released', refused: 'Refused', rejected: 'Refused', inspection: 'Inspection', accepted: 'Submitted', received: 'Submitted', submitted: 'Submitted' };
/** What customs answered, from a gateway reply or a pushed status. Null when the status is not one we know. */
export function readReply(body: any): CustomsReply | null {
  const status = WORDS[String(body?.status ?? '').trim().toLowerCase()];
  if (!status) return null;
  const no = body?.registration_no ?? body?.registrationNumber ?? null, day = body?.date ?? body?.registration_date ?? null;
  return {
    status, registration_no: no ? String(no).trim().slice(0, 60) : null, date: typeof day === 'string' && /^\d{4}-\d{2}-\d{2}/.test(day) ? day.slice(0, 10) : null,
    message: body?.message || body?.reason ? String(body.message ?? body.reason).slice(0, 500) : null,
  };
}

defineEntity({
  key: 'eaeu_exchange', label: 'Customs Exchange Message', plural: 'Customs Exchange Log', module: 'customs', readOnly: true, title: ['reference'], statusField: 'result', defaultSort: 'id:desc',
  list: ['logged_at', 'direction', 'operation', 'document', 'reference', 'registration_no', 'result', 'http_status', 'note', 'user_id'],
  fields: [
    F.datetime('logged_at', { label: 'When' }), F.enum('direction', ['Sent', 'Received'], { filter: true }), F.enum('operation', ['Submit', 'Status Check', 'Status Update'], { filter: true }),
    F.enum('document', ['DT', 'TD'], { filter: true }), F.ref('declaration_id', 'eaeu_declaration', { label: 'Goods Declaration' }), F.ref('transit_id', 'eaeu_transit', { label: 'Transit Declaration' }),
    F.str('reference', { search: true, label: 'Our Reference' }), F.str('registration_no', { search: true, label: 'Registration No.' }),
    F.enum('result', ['Not Sent', 'Failed', 'Submitted', 'Registered', 'Inspection', 'Released', 'Refused'], { filter: true }), F.int('http_status', { label: 'Reply Code' }),
    F.str('note', { span: 2 }), F.json('request', { label: 'Message Sent', span: 4 }), F.json('response', { label: 'Reply Received', span: 4 }), F.ref('user_id', 'user', { label: 'By' }),
  ],
});
addTones({ 'Not Sent': 'gray', Registered: 'teal', Released: 'green', Refused: 'red', Inspection: 'amber' });

export interface Exchange { op: 'submit' | 'status'; document: 'DT' | 'TD'; declaration_id?: number | null; transit_id?: number | null; reference: string; registration_no?: string | null; message?: any }
export interface ExchangeResult { state: 'not_connected' | 'failed' | 'ok'; note: string; reply?: CustomsReply }

async function log(ctx: Ctx, x: Exchange, row: { direction: string; operation: string; result: string; http_status?: number | null; note?: string | null; request?: any; response?: any; registration_no?: string | null }) {
  await createRecord(asSystem(ctx), 'eaeu_exchange', {
    logged_at: new Date().toISOString(), document: x.document, declaration_id: x.declaration_id ?? null, transit_id: x.transit_id ?? null, reference: x.reference,
    user_id: ctx.user.id || null, ...row, registration_no: row.registration_no ?? x.registration_no ?? null, note: row.note ? row.note.slice(0, 300) : null,
  });
}
/** A status that customs (or a gateway) pushed to us, kept in the log. */
export const logReceived = (ctx: Ctx, x: Exchange, reply: CustomsReply, raw: any) =>
  log(ctx, x, { direction: 'Received', operation: 'Status Update', result: reply.status, registration_no: reply.registration_no, note: reply.message, response: raw });

/** Send a declaration or ask for its status. Never throws for a failed call: the outcome is logged and told to the caller. */
export async function kedenExchange(ctx: Ctx, x: Exchange): Promise<ExchangeResult> {
  const { url, key } = settings();
  const operation = x.op === 'submit' ? 'Submit' : 'Status Check';
  const body = x.op === 'submit'
    ? { message_type: `${x.document}.SUBMIT`, reference: x.reference, sent_at: new Date().toISOString(), declaration: x.message }
    : { message_type: 'STATUS.REQUEST', reference: x.reference, registration_no: x.registration_no ?? null, document: x.document };
  if (!url || !key) {
    await log(ctx, x, { direction: 'Sent', operation, result: 'Not Sent', note: NOT_CONNECTED, request: body });
    return { state: 'not_connected', note: NOT_CONNECTED };
  }
  const req: KedenRequest = { op: x.op, url: `${url}/declarations${x.op === 'status' ? '/status' : ''}`, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body };
  let res: KedenResponse;
  try { res = await (transport ?? http)(req); } catch (err: any) {
    const note = `KEDEN could not be reached: ${String(err?.message ?? err).slice(0, 200)}`;
    await log(ctx, x, { direction: 'Sent', operation, result: 'Failed', note, request: body });
    return { state: 'failed', note };
  }
  const reply = res.status < 400 ? readReply(res.body) : null;
  if (!reply) {
    const note = res.status >= 400 ? `KEDEN refused the message (${res.status}): ${String(res.body?.message ?? res.body?.error ?? 'no reason given').slice(0, 200)}` : 'KEDEN answered without a status we know';
    await log(ctx, x, { direction: 'Sent', operation, result: 'Failed', http_status: res.status, note, request: body, response: res.body });
    return { state: 'failed', note };
  }
  await log(ctx, x, { direction: 'Sent', operation, result: reply.status, http_status: res.status, registration_no: reply.registration_no, note: reply.message, request: body, response: res.body });
  return { state: 'ok', note: reply.message ?? '', reply };
}
