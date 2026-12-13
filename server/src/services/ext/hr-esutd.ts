// ESUTD — the state register of employment contracts in Kazakhstan. An employer enters each contract, each change
// to it and its termination. This adapter builds the message and hands it to the gateway when one is configured
// (ESUTD_API_URL and ESUTD_API_KEY); without a gateway the message is kept, shown as "Not connected" and can be
// downloaded as a data file for entry on the portal by hand.
export type EsutdKind = 'Conclusion' | 'Amendment' | 'Termination';
export interface EsutdRequest { url: string; headers: Record<string, string>; body: any }
export interface EsutdReply { ok: boolean; status: number; registration_no?: string; registered_on?: string; text?: string }
export type EsutdTransport = (req: EsutdRequest) => Promise<EsutdReply>;
export interface EsutdOutcome { status: 'Registered' | 'Sent' | 'Failed' | 'Not Connected'; registration_no?: string; registered_on?: string; note: string }

const OPERATIONS: Record<EsutdKind, string> = { Conclusion: 'contract.conclude', Amendment: 'contract.amend', Termination: 'contract.terminate' };

async function http(req: EsutdRequest): Promise<EsutdReply> {
  const r = await fetch(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(20_000) });
  const text = (await r.text()).slice(0, 2000);
  let j: any = null;
  try { j = JSON.parse(text); } catch { j = null; }
  return { ok: r.ok, status: r.status, registration_no: j?.registration_no ?? j?.registrationNumber ?? undefined, registered_on: j?.registered_on ?? j?.registrationDate ?? undefined, text };
}
let transport: EsutdTransport = http;
/** Tests (and a site with its own signing bridge) put their own sender here; null restores the built-in one. */
export const setEsutdTransport = (fn: EsutdTransport | null) => { transport = fn ?? http; };

export const esutdConfigured = (): boolean => !!process.env.ESUTD_API_URL && !!process.env.ESUTD_API_KEY;
export const esutdState = (): string => (esutdConfigured() ? 'Connected' : 'Not connected — set ESUTD_API_URL and ESUTD_API_KEY');

export interface EsutdData {
  employer: { bin: string | null; name: string }; employee: { iin: string | null; full_name: string };
  contract: { number: string | null; date: string | null; start_date: string | null; end_date: string | null; type: string | null; position: string | null; place_of_work: string | null; working_hours_week: number | null; probation_months: number | null };
  amendment?: { number: string | null; date: string | null; effective_from: string | null; changes: string | null; position: string | null };
  termination?: { date: string | null; ground: string | null };
}
/** The complete message for one event of a contract. Salary is not part of the register and is left out. */
export const buildEsutdMessage = (kind: EsutdKind, d: EsutdData) => ({ operation: OPERATIONS[kind], format: 'navigator-one/esutd-1', ...d });

/** Hand a message to the gateway. Never throws: the outcome says what happened and is stored with the message. */
export async function deliverEsutd(message: any): Promise<EsutdOutcome> {
  if (!esutdConfigured()) return { status: 'Not Connected', note: esutdState() };
  try {
    const r = await transport({ url: process.env.ESUTD_API_URL!, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.ESUTD_API_KEY}` }, body: message });
    if (!r.ok) return { status: 'Failed', note: `ESUTD answered ${r.status}${r.text ? `: ${r.text.slice(0, 300)}` : ''}` };
    if (r.registration_no) return { status: 'Registered', registration_no: String(r.registration_no).slice(0, 60), registered_on: /^\d{4}-\d{2}-\d{2}/.test(String(r.registered_on ?? '')) ? String(r.registered_on).slice(0, 10) : undefined, note: `Registered in ESUTD under No. ${String(r.registration_no).slice(0, 60)}` };
    return { status: 'Sent', note: 'Sent to ESUTD. The registration number has not come back yet; enter it on the contract when it does.' };
  } catch (e: any) {
    return { status: 'Failed', note: `ESUTD could not be reached: ${String(e?.message ?? e).slice(0, 300)}` };
  }
}
