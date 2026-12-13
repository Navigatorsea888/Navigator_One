// Connections to other systems: carriers (booking, shipping instructions, VGM, e-AWB), overseas agents, Microsoft 365
// (sign-in, Outlook, Teams, SharePoint), WhatsApp and Telegram alerts, and the reporting feed for Power BI.
// Nothing here leaves the machine: every call goes through the transport hook, which this file replaces, and every
// "secret" below is a made-up value that exists only while the tests run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, dayOf, today } from '../src/core/errors.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { resetLimits, setTransport, signBody, type HttpRequest } from '../src/services/ext/integrations-core.ts';
import { forgetKeys } from '../src/services/ext/integrations-m365.ts';
import { setSenders, type Email } from '../src/services/messaging.ts';
import { ADMIN, addUser, api, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, sales: Api;
const mails: Email[] = [];
const calls: HttpRequest[] = [];
type Answer = { status: number; body?: any } | undefined;
let answer: (req: HttpRequest) => Answer = () => undefined;
const biDir = fs.mkdtempSync(path.join(os.tmpdir(), 'navigator-bi-'));

const ENV_KEYS = ['INTG_MAEU_TOKEN', 'INTG_MAEU_KEY', 'INTG_EK_TOKEN', 'INTG_ALTYN_KEY', 'MS_TENANT_ID', 'MS_CLIENT_ID', 'MS_CLIENT_SECRET', 'MS_REDIRECT_URL', 'MS_GRAPH_REDIRECT_URL', 'INTG_TOKEN_KEY', 'TEAMS_WEBHOOK_URL',
  'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'TELEGRAM_BOT_USERNAME', 'BI_EXPORT_DIR'];
const D = (n: number) => addDays(today(), n);
const ymd = (s: string) => s.replace(/-/g, '');
const one = async (sql: string, params: any[] = []) => (await db.one(sql, params)) as any;
const rows = async (sql: string, params: any[] = []) => (await db.query(sql, params)).rows as any[];
const conn = (code: string) => one(`SELECT * FROM intg_connection WHERE code = $1`, [code]);
const job = (id: number) => ops.get(`/api/e/shipment/${id}`).then((r) => r.body);
const deliver = async () => (await a.post('/api/integrations/deliver')).body;
const sent = (part: string) => calls.filter((c) => c.url.includes(part));
const cookieOf = (res: any, name: string) => String([res.headers['set-cookie']].flat().find((c: any) => String(c).startsWith(`${name}=`)) ?? '').split(';')[0];

let H: any, sA: any, sD: any; // demo jobs: a draft export with MAEU, one in transit with MAEU, a booked import with MSCU
let org: Record<string, number>, port: Record<string, number>, carrier: Record<string, number>;

beforeAll(async () => {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.BI_EXPORT_DIR = biDir;
  setTransport(async (req) => {
    calls.push(req);
    const r = answer(req) ?? { status: 200, body: {} };
    return { status: r.status, body: typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {}) };
  });
  setSenders({ email: async (m) => { mails.push(m); }, sms: async () => {}, hook: async () => 200 });
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN); ops = await api(app, 'ops@navigatorsealand.com'); sales = await api(app, 'sales@navigatorsealand.com');
  H = await one(`SELECT id, number FROM shipment WHERE status = 'Draft' AND commodity = 'Turmeric and dry chillies'`);
  sA = await one(`SELECT id, number FROM shipment WHERE hbl_no = 'NSLBOM2600147'`);
  sD = await one(`SELECT id, number, etd FROM shipment WHERE booking_no = 'MSCUJEA4471203'`);
  const ids = async (table: string, col: string) => Object.fromEntries((await rows(`SELECT id, ${col} AS k FROM ${table}`)).map((r) => [r.k, r.id]));
  org = await ids('organization', 'name'); port = await ids('port', 'code'); carrier = await ids('carrier', 'code');
  // the two demo organisations of this module, whichever department's demo data made them first
  org['Tengri Mining LLP'] = (await one(`SELECT organization_id AS id FROM intg_subscriber WHERE name = 'Aigerim Bekova'`)).id;
  org['Altyn Dala Logistics'] = (await conn('ALTYN')).organization_id;
});
beforeEach(() => { resetLimits(); calls.length = 0; mails.length = 0; answer = () => undefined; });
afterAll(async () => {
  setTransport(null); setSenders({});
  for (const k of ENV_KEYS) delete process.env[k];
  fs.rmSync(biDir, { recursive: true, force: true });
  await app.close(); await db.close();
});

describe('connections: one registry, secrets only in the environment', () => {
  it('shows what each connection waits for, tests it, and never stores or returns a secret', async () => {
    const maeu = await conn('MAEU');
    expect(maeu).toMatchObject({ status: 'Not Connected', system: 'Carrier', channel: 'API' });
    expect(maeu.needs).toContain("INTG_MAEU_TOKEN — Access token of the carrier's or portal's booking API: not set");
    expect((await a.action('intg_connection', maeu.id, 'test')).message).toBe('Not connected — set INTG_MAEU_TOKEN');
    expect((await a.action('intg_connection', (await conn('CMDU')).id, 'test')).message).toMatch(/^EDI over SFTP or AS2 needs a network partner to carry the files\./);
    expect((await a.action('intg_connection', (await conn('OUTLOOK')).id, 'test')).message).toBe('Not connected — set MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET, INTG_TOKEN_KEY, MS_GRAPH_REDIRECT_URL');
    expect(calls).toHaveLength(0); // nothing left the machine

    process.env.INTG_MAEU_TOKEN = 'maeu-test-token-0001';
    expect((await a.action('intg_connection', maeu.id, 'test')).message).toBe('Connected. Ocean booking desk (MAEU), API answers at its address (status 200)');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://booking-api.carrier-desk.example/v2', method: 'GET', headers: { Authorization: 'Bearer maeu-test-token-0001' } });
    const shown = (await a.get(`/api/e/intg_connection/${maeu.id}`)).body;
    expect(shown).toMatchObject({ status: 'Connected', last_error: null });
    expect(shown.needs).toContain('INTG_MAEU_TOKEN — Access token of the carrier\'s or portal\'s booking API: set');
    expect(JSON.stringify(shown)).not.toContain('maeu-test-token');
    expect(JSON.stringify(await conn('MAEU'))).not.toContain('maeu-test-token');

    answer = () => ({ status: 401, body: 'token maeu-test-token-0001 is not accepted' });
    expect((await a.action('intg_connection', maeu.id, 'test')).message).toBe('Ocean booking desk (MAEU), API did not answer as expected: the address answers, but it did not accept our access (check the token or key)');
    expect(await conn('MAEU')).toMatchObject({ status: 'Error', last_error: 'the address answers, but it did not accept our access (check the token or key)' });
    delete process.env.INTG_MAEU_TOKEN;
    expect((await a.action('intg_connection', maeu.id, 'test')).message).toBe('Not connected — set INTG_MAEU_TOKEN');
    expect((await conn('MAEU')).status).toBe('Not Connected');

    const board = (await a.get('/api/boards/intg_connections')).body;
    expect(board.tiles[0]).toMatchObject({ label: 'Connections', value: 13 }); // 7 that come with the application, 4 carriers, 2 agents
    const line = board.tables[0].rows.find((r: any) => r.name === 'Ocean booking desk (MAEU), API');
    expect(line).toMatchObject({ status: 'Not Connected', waits: 'Not connected — set INTG_MAEU_TOKEN' });
  });

  it('keeps connection set-up with administrators and refuses unsafe or double set-ups', async () => {
    expect((await ops.get('/api/e/intg_connection')).status).toBe(403);
    expect((await sales.post('/api/e/intg_connection', { code: 'X1', name: 'x', system: 'Carrier', carrier_id: carrier.MAEU })).status).toBe(403);
    expect((await ops.post('/api/integrations/deliver')).status).toBe(403);
    const free = Object.entries(carrier).find(([code]) => !['MAEU', 'MSCU', 'CMDU', 'EK'].includes(code))![1]; // a carrier that has no connection yet
    const make = (extra: any) => a.post('/api/e/intg_connection', { code: 'NEWONE', name: 'Second desk', system: 'Carrier', channel: 'API', carrier_id: free, ...extra });
    expect((await make({ endpoint_url: 'http://plain.carrier-desk.example' })).body.error).toBe('The address must start with https://');
    expect((await make({ endpoint_url: 'https://user:pass@carrier-desk.example/v2' })).body.error).toBe('Do not put a user name or password in the address. Secrets are read from the environment variables named under "What It Needs".');
    const twin = await make({ carrier_id: carrier.MAEU, endpoint_url: 'https://other.carrier-desk.example' });
    expect(twin.status).toBe(409);
    expect(twin.body.error).toBe('This carrier already has a connection that is switched on: Ocean booking desk (MAEU), API');
    expect((await a.post('/api/e/intg_connection', { code: 'TEAMS2', name: 'More Teams', system: 'Microsoft Teams' })).body.error).toBe('There is already a connection for Microsoft Teams');
    expect((await a.del(`/api/e/intg_connection/${(await conn('TEAMS')).id}`)).body.error).toBe('This connection is part of the application. Switch it off instead of deleting it.');
    expect((await a.put(`/api/e/intg_connection/${(await conn('MAEU')).id}`, { system: 'Overseas Agent' })).body.error).toBe('The kind of a connection cannot be changed. Add a new connection instead.');
  });
});

describe('L1: carrier booking, shipping instructions, VGM and e-AWB', () => {
  it('builds a booking request, keeps it waiting until the token is set, then sends it', async () => {
    const no = await ops.post(`/api/e/shipment/${H.id}/action/intg_send_booking`);
    expect(no.status).toBe(400);
    expect(no.body.error).toBe('The booking request cannot be sent yet. Still needed on the job: Equipment Wanted (for example 2 x 40HC).');
    await ops.put(`/api/e/shipment/${H.id}`, { intg_equipment: '1 x 20GP' });
    expect((await ops.action('shipment', H.id, 'intg_send_booking')).message).toBe('Booking Request prepared for Ocean booking desk (MAEU), API. It is waiting: not connected — set INTG_MAEU_TOKEN');
    expect(await deliver()).toEqual({ sent: 0, failed: 0, waiting: 1 });
    expect(calls).toHaveLength(0);
    const m = await one(`SELECT * FROM intg_message WHERE shipment_id = $1`, [H.id]);
    expect((await ops.get(`/api/e/intg_message/${m.id}`)).body).toMatchObject({ direction: 'Outbound', status: 'Queued', system: 'Carrier', document: 'Booking Request', reference: H.number, format: 'JSON', error: 'Waiting: not connected — set INTG_MAEU_TOKEN', attempts: 0 });
    expect((await job(H.id)).intg_booking_status).toBe('Requested');

    process.env.INTG_MAEU_TOKEN = 'maeu-test-token-0001';
    answer = () => ({ status: 201, body: { carrierBookingRequestReference: 'CBR-778812' } });
    expect(await deliver()).toEqual({ sent: 1, failed: 0, waiting: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://booking-api.carrier-desk.example/v2/bookings', method: 'POST', headers: { Authorization: 'Bearer maeu-test-token-0001', 'Content-Type': 'application/json', 'X-Navigator-Reference': H.number } });
    const body = JSON.parse(calls[0].body!);
    expect(body).toMatchObject({ carrierCode: 'MAEU', cargoMovementTypeAtOrigin: 'FCL', expectedDepartureDate: D(9), freightPaymentTermCode: 'PRE', references: [{ type: 'FF', value: H.number }] });
    expect(body.requestedEquipments).toHaveLength(1);
    expect(body.requestedEquipments[0]).toMatchObject({ ISOEquipmentCode: '22G1', units: 1 });
    expect(body.requestedEquipments[0].commodities[0]).toMatchObject({ commodityType: 'Turmeric and dry chillies', cargoGrossWeight: { value: 22500, unit: 'KGM' }, numberOfPackages: 900 });
    expect(body.shipmentLocations.map((l: any) => `${l.locationTypeCode} ${l.location.UNLocationCode}`)).toEqual(['POL INNSA', 'POD AEJEA']);
    expect(body.documentParties.shipper.partyName).toBe('Malabar Spices Export House');
    const after = (await ops.get(`/api/e/intg_message/${m.id}`)).body;
    expect(after).toMatchObject({ status: 'Sent', external_id: 'CBR-778812', attempts: 1, error: null });
    expect(JSON.stringify(after)).not.toContain('maeu-test-token');
    expect((await conn('MAEU')).status).toBe('Connected');

    // the same request as an EDIFACT file, for a carrier that takes files
    const edi = (await ops.get(`/api/export/shipment/intg_iftmbf/${H.id}`)).text;
    const ref14 = H.number.replace(/[^A-Z0-9]/g, '');
    for (const seg of [`UNH+${ref14}+IFTMBF:D:99B:UN'`, `BGM+335+${H.number}+9'`, `RFF+FF:${H.number}'`, 'LOC+9+INNSA:139:6:', `DTM+133:${ymd(D(9))}:102'`, 'LOC+11+AEJEA:139:6:', "NAD+CA+MAEU:160:86'", "MEA+AAE+G+KGM:22500'", "EQD+CN++22G1:102:5+2'", "EQN+1:2'", `UNZ+1+${ref14}'`]) expect(edi).toContain(seg);
    expect(edi.split('\n')[0]).toMatch(/^UNB\+UNOC:3\+NAVIGATOR:ZZZ\+MAEU:ZZZ\+\d{6}:\d{4}\+/);
  });

  it('tries again when a carrier is down, gives up after five tries, and can be sent again by hand', async () => {
    answer = () => ({ status: 422, body: { errors: ['Unknown equipment'] } });
    expect((await ops.action('shipment', H.id, 'intg_send_booking')).message).toBe('Booking Request sent again for Ocean booking desk (MAEU), API. It goes out within a minute.');
    expect(await deliver()).toEqual({ sent: 0, failed: 1, waiting: 0 }); // a refusal is final
    const refused = await one(`SELECT * FROM intg_message WHERE shipment_id = $1 ORDER BY id DESC LIMIT 1`, [H.id]);
    expect(refused).toMatchObject({ status: 'Failed', attempts: 1, error: 'Ocean booking desk (MAEU), API refused the message (422): {"errors":["Unknown equipment"]}' });

    answer = () => ({ status: 503, body: 'Service unavailable' });
    await ops.action('shipment', H.id, 'intg_send_booking');
    for (let i = 1; i <= 4; i++) expect(await deliver()).toEqual({ sent: 0, failed: 0, waiting: 1 });
    expect(await deliver()).toEqual({ sent: 0, failed: 1, waiting: 0 });
    const m = await one(`SELECT * FROM intg_message WHERE shipment_id = $1 ORDER BY id DESC LIMIT 1`, [H.id]);
    expect(m).toMatchObject({ status: 'Failed', attempts: 5, error: 'Ocean booking desk (MAEU), API answered 503: Service unavailable' });
    expect(await conn('MAEU')).toMatchObject({ status: 'Error', last_error: 'Ocean booking desk (MAEU), API answered 503: Service unavailable' });
    expect(sent('/bookings')).toHaveLength(6);

    expect((await ops.action('intg_message', m.id, 'retry')).message).toBe('Queued again. It goes out within a minute if the connection is ready.');
    answer = () => ({ status: 200, body: { carrierBookingRequestReference: 'CBR-778813' } });
    expect(await deliver()).toEqual({ sent: 1, failed: 0, waiting: 0 });
    expect(await one(`SELECT status, attempts, external_id FROM intg_message WHERE id = $1`, [m.id])).toEqual({ status: 'Sent', attempts: 1, external_id: 'CBR-778813' });
    expect((await conn('MAEU')).status).toBe('Connected');
    expect((await ops.del(`/api/e/intg_message/${m.id}`)).body.error).toBe('The message log is kept as a record and cannot be deleted');
  });

  it('reads a booking confirmation (IFTMBC) onto the job: booking number, vessel, voyage, dates, milestone', async () => {
    const text = [
      "UNB+UNOC:3+MAEU:ZZZ+NAVIGATOR:ZZZ+261212:0900+BC0001'", "UNH+BC0001+IFTMBC:D:99B:UN'", "BGM+770+BC0001+9'", `RFF+FF:${H.number}'`, "RFF+BN:MAEU558201977'",
      "TDT+20+512E+1++MAEU:172:182+++9811000:146:11:TENGRI STAR'", "LOC+9+INNSA:139:6'", `DTM+133:${ymd(D(11))}:102'`, "LOC+11+AEJEA:139:6'", `DTM+132:${ymd(D(17))}:102'`, `DTM+180:${ymd(D(8))}1600:203'`, "UNT+11+BC0001'", "UNZ+1+BC0001'",
    ].join('\n');
    const r = (await ops.post('/api/integrations/inbound', { connection_id: (await conn('MAEU')).id, text })).body;
    expect(r).toMatchObject({ applied: true, shipment_id: H.id, text: `Booking confirmed: booking MAEU558201977, voyage 512E, vessel TENGRI STAR, ETD ${D(11)}, ETA ${D(17)}, cargo cut-off` });
    const s = await job(H.id);
    expect(s).toMatchObject({ status: 'Draft', booking_no: 'MAEU558201977', voyage_no: '512E', vessel_id__label: 'TENGRI STAR', etd: D(11), eta: D(17), intg_booking_status: 'Confirmed' });
    expect(String(s.cargo_cutoff)).toContain(`${D(8)}T16:00`);
    const ms = Object.fromEntries(s.children.milestones.map((x: any) => [x.code, x]));
    expect(ms.BKG.actual_date).toBe(today());
    expect(ms.DEP.planned_date).toBe(D(11));
    expect((await ops.get(`/api/e/intg_message/${r.id}`)).body).toMatchObject({ direction: 'Inbound', status: 'Processed', document: 'Booking Confirmation', reference: H.number, format: 'EDIFACT', channel: 'Uploaded', result: r.text });
    // our requests are now answered, and the operations owner is told on WhatsApp (she asked for operational alerts)
    expect((await rows(`SELECT status FROM intg_message WHERE shipment_id = $1 AND document = 'Booking Request' AND direction = 'Outbound' ORDER BY id`, [H.id])).map((x) => x.status)).toEqual(['Acknowledged', 'Failed', 'Acknowledged']);
    const alert = await one(`SELECT * FROM intg_message WHERE shipment_id = $1 AND document = 'Operational Alert alert'`, [H.id]);
    expect(alert).toMatchObject({ system: 'WhatsApp', status: 'Queued', to_address: '77275550118' });
    expect(JSON.parse(alert.payload).template).toEqual({ name: 'operations_alert', language: { code: 'en' }, components: [{ type: 'body', parameters: [{ type: 'text', text: `Job ${H.number}` }, { type: 'text', text: r.text }] }] });

    const junk = (await ops.post('/api/integrations/inbound', { text: 'Dear team, your booking is fine. Regards' })).body;
    expect(junk).toMatchObject({ applied: false, text: 'This message is not recognised. Carrier answers are read as EDIFACT (IFTMBC, APERAK, IFTSTA), as JSON, or as Cargo-IMP (FMA, FNA).' });
    expect((await one(`SELECT status FROM intg_message WHERE id = $1`, [junk.id])).status).toBe('Failed');
    expect((await sales.post('/api/integrations/inbound', { text })).status).toBe(403);
  });

  it('checks a VGM container by container before it may be sent', async () => {
    const s = await job(sA.id);
    const [c1, c2] = s.children.containers;
    const send = async () => (await ops.post(`/api/e/shipment/${sA.id}/action/intg_send_vgm`)).body.error;
    const weigh = (v1: number, v2: number, more: any = {}) => ops.put(`/api/e/shipment/${sA.id}`, { ...more, children: { containers: [{ ...c1, vgm: v1 }, { ...c2, vgm: v2 }] } });
    expect(await send()).toBe(`The VGM cannot be sent yet. Choose how the weight was established (VGM Method). Name the party responsible for the weight (usually the shipper). Name the person authorised to sign the VGM. Container ${c1.container_no}: enter the verified gross mass (VGM). Container ${c2.container_no}: enter the verified gross mass (VGM).`);
    expect((await weigh(3900, 40000, { intg_vgm_method: 'Method 2 - cargo weight plus tare', intg_vgm_responsible: 'Zenith Textiles Pvt Ltd', intg_vgm_signatory: 'Lakshmi Raman', intg_vgm_date: D(-13) })).status).toBe(200);
    expect(await send()).toBe(`The VGM cannot be sent yet. Container ${c1.container_no}: a VGM of 3900 kg is not more than the empty container (3940 kg). Container ${c2.container_no}: the VGM (40000 kg) is above the maximum gross weight of a 40HC (32500 kg).`);
    await weigh(20000, 18000);
    expect(await send()).toBe(`The VGM cannot be sent yet. Container ${c1.container_no}: with method 2 the VGM is the cargo plus the empty container, at least 22340 kg. Container ${c2.container_no}: the VGM (18000 kg) is less than the cargo in it (18400 kg).`);
    expect(await rows(`SELECT id FROM intg_message WHERE shipment_id = $1`, [sA.id])).toHaveLength(0);
  });

  it('sends a valid VGM (VERMAS and JSON) and records the carrier\'s rejection (APERAK)', async () => {
    const s = await job(sA.id);
    const [c1, c2] = s.children.containers;
    await ops.put(`/api/e/shipment/${sA.id}`, { children: { containers: [{ ...c1, vgm: 22340 }, { ...c2, vgm: 22400 }] } });
    expect((await ops.action('shipment', sA.id, 'intg_send_vgm')).message).toBe('VGM prepared for Ocean booking desk (MAEU), API. It goes out within a minute.');
    expect(await deliver()).toMatchObject({ sent: 1, failed: 0 });
    const call = sent('/verified-gross-mass');
    expect(call).toHaveLength(1);
    const body = JSON.parse(call[0].body!);
    expect(body).toMatchObject({ carrierCode: 'MAEU', carrierBookingReference: 'MAEU240877119' });
    expect(body.verifiedGrossMasses).toEqual([
      { equipmentReference: c1.container_no, ISOEquipmentCode: '45G1', sealNumber: 'ML-IN0457781', verifiedGrossMass: { value: 22340, unit: 'KGM' }, method: 'SM2', weighingDate: D(-13), responsibleParty: { partyName: 'Zenith Textiles Pvt Ltd' }, authorizedPersonSignatory: 'LAKSHMI RAMAN' },
      { equipmentReference: c2.container_no, ISOEquipmentCode: '45G1', sealNumber: 'ML-IN0457782', verifiedGrossMass: { value: 22400, unit: 'KGM' }, method: 'SM2', weighingDate: D(-13), responsibleParty: { partyName: 'Zenith Textiles Pvt Ltd' }, authorizedPersonSignatory: 'LAKSHMI RAMAN' },
    ]);
    expect((await job(sA.id)).intg_vgm_status).toBe('Sent');
    const edi = (await ops.get(`/api/export/shipment/intg_vermas/${sA.id}`)).text;
    for (const seg of ["+VERMAS:D:16A:UN'", "RFF+BN:MAEU240877119'", `EQD+CN+${c1.container_no}+45G1:102:5+++5'`, "SEL+ML-IN0457781+SH'", "MEA+AAE+VGM+KGM:22340'", "MEA+AAE+VGM+KGM:22400'", `DTM+798:${ymd(D(-13))}0000:203'`, "DOC+SM2:VGM:306'", "NAD+SPC+++Zenith Textiles Pvt Ltd'", "CTA+RP+:LAKSHMI RAMAN'"]) expect(edi).toContain(seg);

    const aperak = ["UNB+UNOC:3+MAEU:ZZZ+NAVIGATOR:ZZZ+261212:1000+AP0001'", "UNH+AP0001+APERAK:D:99B:UN'", "BGM+963+AP0001+27'", "RFF+ACW:VERMAS'", "RFF+BN:MAEU240877119'", "ERC+VGM01'", "FTX+AAO+++WEIGHT ABOVE MAXIMUM PAYLOAD'", "UNT+7+AP0001'", "UNZ+1+AP0001'"].join('\n');
    const r = (await ops.post('/api/integrations/inbound', { connection_id: (await conn('MAEU')).id, text: aperak })).body;
    expect(r).toMatchObject({ applied: true, shipment_id: sA.id, text: 'VGM rejected by the carrier: Error VGM01; WEIGHT ABOVE MAXIMUM PAYLOAD' });
    expect((await job(sA.id)).intg_vgm_status).toBe('Rejected');
    expect(await one(`SELECT status, response FROM intg_message WHERE shipment_id = $1 AND document = 'VGM' AND direction = 'Outbound'`, [sA.id])).toEqual({ status: 'Sent', response: 'Rejected by the carrier: Error VGM01; WEIGHT ABOVE MAXIMUM PAYLOAD' });
  });

  it('takes status messages (IFTSTA) on a signed webhook, once, and only for the carrier\'s own jobs', async () => {
    process.env.INTG_MAEU_KEY = 'maeu-shared-key-0001';
    const box = (await job(sA.id)).children.containers[0].container_no;
    const iftsta = (ref: string, booking: string, equipment: string) => [`UNB+UNOC:3+MAEU:ZZZ+NAVIGATOR:ZZZ+261212:1100+${ref}'`, `UNH+${ref}+IFTSTA:D:99B:UN'`, `BGM+23+${ref}+9'`, `RFF+BN:${booking}'`, `EQD+CN+${equipment}'`, "STS+1+UV'",
      `DTM+334:${ymd(D(-1))}1030:203'`, "LOC+175+DEHAM:139:6:HAMBURG'", `UNT+8+${ref}'`, `UNZ+1+${ref}'`].join('\n');
    const push = (body: string, signature?: string) => app.inject({ method: 'POST', url: '/api/public/intg/inbound/MAEU', payload: body, headers: { 'content-type': 'application/edifact', ...(signature ? { 'x-navigator-signature': signature } : {}) } });
    const body = iftsta('ST0001', 'MAEU240877119', box);
    for (const bad of [await push(body), await push(body, signBody('some-other-key', body)), await push(body + ' ', signBody('maeu-shared-key-0001', body)),
      await app.inject({ method: 'POST', url: '/api/public/intg/inbound/NOBODY', payload: body, headers: { 'content-type': 'text/plain', 'x-navigator-signature': signBody('maeu-shared-key-0001', body) } })]) {
      expect(bad.statusCode).toBe(401);
      expect(bad.json().error).toBe('The signature is not valid');
    }
    expect((await job(sA.id)).last_event ?? null).toBeNull();

    const day = dayOf(new Date(`${D(-1)}T10:30:00Z`));
    const ok = await push(body, signBody('maeu-shared-key-0001', body));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ received: true, applied: true, result: `1 event recorded: Discharged at HAMBURG (${day})` });
    const s = await job(sA.id);
    expect(s.last_event).toBe('Discharged at HAMBURG');
    expect(s.children.containers.map((c: any) => c.discharge_date ?? null)).toEqual([day, null]);
    const again = await push(body, signBody('maeu-shared-key-0001', body));
    expect(again.json()).toMatchObject({ id: ok.json().id, applied: true, result: `Already received: 1 event recorded: Discharged at HAMBURG (${day})` });
    expect(await rows(`SELECT id FROM intg_message WHERE direction = 'Inbound' AND shipment_id = $1 AND document = 'Status Update'`, [sA.id])).toHaveLength(1);

    const other = iftsta('ST0002', 'MSCUJEA4471203', 'MSCU6642080');
    const wrong = await push(other, signBody('maeu-shared-key-0001', other));
    expect(wrong.statusCode).toBe(202);
    expect(wrong.json()).toMatchObject({ received: true, applied: false, problem: `Job ${sD.number} is not with the carrier of Ocean booking desk (MAEU), API, so this message was not applied` });
    expect((await job(sD.id)).last_event ?? null).toBeNull();
    expect(await one(`SELECT status, error FROM intg_message WHERE id = $1`, [wrong.json().id])).toEqual({ status: 'Failed', error: wrong.json().problem });
  });

  it('sends the e-AWB (FWB) to the airline and follows its answer (FNA, then FMA)', async () => {
    const air = await ops.create('shipment', { mode: 'AIR', direction: 'EXPORT', load_type: 'LOOSE', bl_type: 'Air Waybill', customer_id: org['Deccan Pharma Labs Ltd'], shipper_id: org['Deccan Pharma Labs Ltd'], consignee_id: org['Al Noor Trading LLC'],
      origin_id: port.BOM, destination_id: port.DXB, carrier_id: carrier.EK, voyage_no: 'EK511', mbl_no: '176-55501234', hbl_no: 'NSL-17600999', etd: D(2), eta: D(3), commodity: 'Laboratory reagents', pkgs: 10, gross_weight: 250, chargeable_weight: 250 });
    expect((await ops.post(`/api/e/shipment/${air.id}/action/intg_send_vgm`)).body.error).toBe('A verified gross mass is declared for sea containers only.');
    expect((await ops.action('shipment', air.id, 'intg_send_eawb')).message).toBe('e-AWB prepared for Air cargo messages (EK), API. It is waiting: not connected — set INTG_EK_TOKEN');
    process.env.INTG_EK_TOKEN = 'ek-test-token-0001';
    expect(await deliver()).toMatchObject({ sent: 1, failed: 0 });
    const call = sent('/air-waybills');
    expect(call).toHaveLength(1);
    expect(call[0]).toMatchObject({ url: 'https://cargo-messages.airline-desk.example/v1/air-waybills', headers: { Authorization: 'Bearer ek-test-token-0001', 'Content-Type': 'text/plain' } });
    expect(call[0].body).toMatch(/^FWB\/16\r?\n176-?55501234BOMDXB\/T10K250/);
    expect((await job(air.id)).intg_eawb_status).toBe('Sent');

    const fna = (await ops.post('/api/integrations/inbound', { text: 'FNA/1\n176-55501234BOMDXB/T10K250\nACK/SHIPPER ADDRESS MISSING' })).body;
    expect(fna).toMatchObject({ applied: true, shipment_id: air.id, text: 'e-AWB rejected by the carrier: SHIPPER ADDRESS MISSING' });
    expect((await job(air.id)).intg_eawb_status).toBe('Rejected');
    const fma = (await ops.post('/api/integrations/inbound', { text: 'FMA/1\n176-55501234BOMDXB/T10K250' })).body;
    expect(fma).toMatchObject({ applied: true, text: 'e-AWB accepted by the carrier' });
    expect((await job(air.id)).intg_eawb_status).toBe('Accepted');
    expect((await one(`SELECT status FROM intg_message WHERE shipment_id = $1 AND document = 'e-AWB' AND direction = 'Outbound'`, [air.id])).status).toBe('Acknowledged');
  });

  it('sends EDI files by e-mail through the outbox, and holds files for a network partner to collect', async () => {
    expect((await ops.action('shipment', sD.id, 'intg_send_si')).message).toBe('Shipping Instructions prepared for Ocean booking desk (MSCU), EDI by e-mail. It goes by e-mail to edi-desk@carrier-desk.example within a minute.');
    await a.post('/api/outbox/deliver');
    const mail = mails.find((m) => m.to === 'edi-desk@carrier-desk.example')!;
    expect(mail.subject).toBe(`Shipping Instructions ${sD.number} (booking MSCUJEA4471203)`);
    for (const seg of ['UNB+UNOC:3+NAVIGATOR:ZZZ+MSCU:ZZZ+', "+IFTMIN:D:99B:UN'", `BGM+340+${sD.number}+9'`, "RFF+BN:MSCUJEA4471203'", "RFF+BH:GSFDXB2600310'", "CPI+4++P'", 'EQD+CN+MSCU', "SEL+FX0091273+CA'"]) expect(mail.text).toContain(seg);
    expect(await one(`SELECT status, format, channel, to_address FROM intg_message WHERE shipment_id = $1 AND document = 'Shipping Instructions'`, [sD.id])).toEqual({ status: 'Sent', format: 'EDIFACT', channel: 'EDI by E-mail', to_address: 'edi-desk@carrier-desk.example' });
    expect((await conn('MSCU')).status).toBe('Connected');
    expect((await job(sD.id)).intg_si_status).toBe('Sent');

    const j = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: org['Zenith Textiles Pvt Ltd'], origin_id: port.INNSA, destination_id: port.DEHAM, carrier_id: carrier.CMDU, etd: D(10), commodity: 'Cotton yarn', gross_weight: 12000, intg_equipment: '2 x 40HC' });
    expect((await ops.action('shipment', j.id, 'intg_send_booking')).message).toBe('Booking Request prepared for Ocean booking desk (CMDU), EDI network. It is waiting: EDI over SFTP or AS2 needs a network partner to carry the files. '
      + 'Until one is connected, download each message from the job, or let the partner collect the waiting messages from the pick-up address.');
    const waiting = (await ops.get('/api/integrations/pickup?connection=CMDU')).body;
    expect(waiting.connection).toBe('Ocean booking desk (CMDU), EDI network');
    expect(waiting.messages).toHaveLength(1);
    expect(waiting.messages[0]).toMatchObject({ document: 'Booking Request', reference: j.number, format: 'EDIFACT' });
    for (const seg of ["+IFTMBF:D:99B:UN'", "EQD+CN++45G1:102:5+2'", "EQN+2:2'", "NAD+CA+CMDU:160:86'"]) expect(waiting.messages[0].text).toContain(seg);
    expect((await ops.post(`/api/integrations/messages/${waiting.messages[0].id}/delivered`, { reference: 'VAN-20261212-01' })).body).toEqual({ ok: true, id: waiting.messages[0].id, status: 'Sent' });
    expect((await ops.get('/api/integrations/pickup?connection=CMDU')).body.messages).toEqual([]);
    expect((await ops.post(`/api/integrations/messages/${waiting.messages[0].id}/delivered`)).status).toBe(404);
    expect((await sales.get('/api/integrations/pickup?connection=CMDU')).status).toBe(403);
  });
});

describe('L2: job data exchanged with overseas agents', () => {
  const key = 'altyn-shared-key-0001';
  const preAlert = (over: any = {}) => ({
    message: 'PRE-ALERT', version: '1.0', job: { job_no: 'ADL-EXP-2291', house_no: 'ADLTAS2600912', master_no: 'MAEU771002345', mode: 'SEA', load_type: 'FCL', freight_terms: 'COLLECT' },
    parties: { shipper: { name: 'Samarkand Dried Fruits', city: 'Samarkand', country: 'UZ' }, consignee: { code: 'TENGRI-01', name: 'Tengri Mining' } },
    routing: { port_of_loading: { code: 'HAM-SEA', name: 'Hamburg' }, port_of_discharge: { code: 'INNSA' }, carrier: { code: 'MAEU' }, vessel: 'Steppe Eagle', voyage: '118E', etd: D(3), eta: D(30) },
    cargo: { commodity: 'Dried apricots', packages: 800, package_type: 'CT', gross_weight_kg: 16400, volume_cbm: 52 },
    containers: [{ container_no: 'CSQU3054383', type: 'HC40', seal_no: 'UZ778', packages: 800, gross_weight_kg: 16400 }],
    documents: [{ name: 'Commercial invoice 2291' }],
    charges_to_collect: [{ charge: 'DOF', currency: 'USD', amount: 85 }, { charge: 'XYZ', description: 'Handling at origin', currency: 'USD', amount: 40 }],
    ...over,
  });
  const push = (data: any, signWith = key) => { const body = JSON.stringify(data); return app.inject({ method: 'POST', url: '/api/public/intg/inbound/ALTYN', payload: body, headers: { 'content-type': 'application/json', 'x-navigator-signature': signBody(signWith, body) } }); };

  it('sends a pre-alert to an agent: signed JSON to their webhook, or XML by e-mail', async () => {
    const usd = await ref(db, 'currency', 'code', 'USD');
    const j = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: org['Tengri Mining LLP'], shipper_id: org['Tengri Mining LLP'], consignee_id: org['Northwind Retail GmbH'], agent_id: org['Altyn Dala Logistics'],
      origin_id: port.INNSA, destination_id: port.DEHAM, carrier_id: carrier.MAEU, etd: D(6), eta: D(30), commodity: 'Copper cathodes', pkgs: 40, gross_weight: 20000,
      children: { charges: [{ charge_code_id: await ref(db, 'charge_code', 'code', 'DOF'), qty: 1, sell_currency_id: usd, sell_rate: 120, intg_collect: true }, { charge_code_id: await ref(db, 'charge_code', 'code', 'OFR'), qty: 1, sell_currency_id: usd, sell_rate: 900 }] } });
    await ops.action('shipment', j.id, 'book');
    expect((await ops.post(`/api/e/shipment/${j.id}/action/intg_send_agent`)).body.error).toBe('The pre-alert cannot be sent yet. Still needed on the job: House BL / AWB No..');
    await ops.put(`/api/e/shipment/${j.id}`, { hbl_no: 'NSLALA2600501' });
    expect((await ops.action('shipment', j.id, 'intg_send_agent')).message).toBe('Pre-alert data prepared for Altyn Dala Logistics, job data. It is waiting: not connected — set INTG_ALTYN_KEY');
    process.env.INTG_ALTYN_KEY = key;
    expect(await deliver()).toMatchObject({ sent: 1, failed: 0 });
    const [call] = sent('partners.altyn-dala.example');
    expect(call).toMatchObject({ url: 'https://partners.altyn-dala.example/navigator-one', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Navigator-Signature': signBody(key, call.body!), 'X-Navigator-Document': 'Pre-alert', 'X-Navigator-Reference': 'NSLALA2600501' } });
    const data = JSON.parse(call.body!);
    expect(data).toMatchObject({ message: 'PRE-ALERT', job: { job_no: j.number, house_no: 'NSLALA2600501', mode: 'SEA', direction: 'EXPORT' }, routing: { port_of_loading: { code: 'INNSA' }, port_of_discharge: { code: 'DEHAM' }, etd: D(6), eta: D(30) }, cargo: { packages: 40, gross_weight_kg: 20000 } });
    expect(data.parties.shipper.name).toBe('Tengri Mining LLP');
    expect(data.parties.consignee.name).toBe('Northwind Retail GmbH');
    expect(data.documents).toEqual([{ name: 'House bill of lading NSLALA2600501', category: 'Transport document' }]);
    expect(data.charges_to_collect).toHaveLength(1); // only what the agent is to collect, never our own selling prices
    expect(data.charges_to_collect[0]).toMatchObject({ charge: 'DOF', currency: 'USD', amount: 120 });
    expect(call.body).not.toContain(key);

    // an agent reached by e-mail gets the same data as an XML file
    expect((await ops.action('shipment', sA.id, 'intg_send_agent')).message).toBe('Pre-alert data prepared for Hanse Logistik, pre-alerts by e-mail. It goes by e-mail to prealerts@hanse-logistik.example within a minute.');
    await a.post('/api/outbox/deliver');
    const mail = mails.find((m) => m.to === 'prealerts@hanse-logistik.example')!;
    expect(mail.subject).toBe(`Pre-alert ${sA.number} / NSLBOM2600147`);
    expect(mail.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<pre_alert>')).toBe(true);
    for (const piece of ['<house_no>NSLBOM2600147</house_no>', '<name>Northwind Retail GmbH</name>', '<code>DEHAM</code>', '<seal_no>ML-IN0457781</seal_no>']) expect(mail.text).toContain(piece);
    const asJson = JSON.parse((await ops.get(`/api/export/shipment/intg_agent_json/${sA.id}`)).text);
    expect(asJson.containers).toHaveLength(2);
    expect(asJson.job.house_no).toBe('NSLBOM2600147');
  });

  it('turns a signed pre-alert from an agent into an import job in Draft, translating their codes', async () => {
    process.env.INTG_ALTYN_KEY = key;
    const before = (await one(`SELECT count(*)::int AS n FROM shipment`)).n;
    const refused = await push(preAlert(), 'a-key-they-do-not-have');
    expect(refused.statusCode).toBe(401);
    expect((await one(`SELECT count(*)::int AS n FROM shipment`)).n).toBe(before);

    const res = await push(preAlert());
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out.result).toMatch(/^Import job SI\d{2}-\d{5} created in Draft for review\. To check: /);
    expect(out.result).toContain('Shipper as sent by the agent (not in our records): Samarkand Dried Fruits, Samarkand, UZ; Vessel as sent by the agent: Steppe Eagle; To collect for the agent: XYZ Handling at origin USD 40; Documents the agent holds: Commercial invoice 2291');
    const m = await one(`SELECT shipment_id, status, document, reference FROM intg_message WHERE id = $1`, [out.id]);
    expect(m).toMatchObject({ status: 'Processed', document: 'Pre-alert from Agent', reference: 'ADLTAS2600912' });
    const s = await job(m.shipment_id);
    expect(s).toMatchObject({ status: 'Draft', mode: 'SEA', direction: 'IMPORT', load_type: 'FCL', freight_terms: 'COLLECT', hbl_no: 'ADLTAS2600912', mbl_no: 'MAEU771002345', customer_id: org['Tengri Mining LLP'], consignee_id: org['Tengri Mining LLP'], shipper_id: null,
      agent_id: org['Altyn Dala Logistics'], origin_id: port.DEHAM, destination_id: port.INNSA, carrier_id: carrier.MAEU, voyage_no: '118E', etd: D(3), eta: D(30), pkgs: 800, gross_weight: 16400, intg_agent_ref: 'ADL-EXP-2291', operator_id__label: 'Priya Nair' });
    expect(s.children.containers).toHaveLength(1);
    expect(s.children.containers[0]).toMatchObject({ container_no: 'CSQU3054383', container_type_id__label: '40HC', seal_no: 'UZ778', pkgs: 800 });
    expect(s.children.charges).toHaveLength(1);
    expect(s.children.charges[0]).toMatchObject({ sell_rate: 85, intg_collect: true, bill_to_id: org['Tengri Mining LLP'] });
    expect((await one(`SELECT count(*)::int AS n FROM shipment`)).n).toBe(before + 1);

    // a corrected pre-alert brings the same draft up to date; it never makes a second job
    const second = await push(preAlert({ cargo: { commodity: 'Dried apricots', packages: 820, package_type: 'CT', gross_weight_kg: 16810, volume_cbm: 53 } }));
    expect(second.json().result).toMatch(new RegExp(`^Draft import job ${s.number} brought up to date`));
    expect(await job(m.shipment_id)).toMatchObject({ pkgs: 820, gross_weight: 16810, status: 'Draft' });
    expect((await one(`SELECT count(*)::int AS n FROM shipment WHERE hbl_no = 'ADLTAS2600912'`)).n).toBe(1);
  });

  it('refuses a house document that is already on a job, and says which code still needs a mapping', async () => {
    const altyn = await conn('ALTYN');
    const xml = `<?xml version="1.0"?><pre_alert><message>PRE-ALERT</message><job><job_no>ADL-7</job_no><house_no>NSLBOM 2600147</house_no></job><parties><consignee><code>TENGRI-01</code><name>Tengri Mining</name></consignee></parties>
      <routing><port_of_loading><code>DEHAM</code></port_of_loading><port_of_discharge><code>INNSA</code></port_of_discharge></routing></pre_alert>`;
    const dup = (await ops.post('/api/integrations/inbound', { connection_id: altyn.id, text: xml })).body;
    expect(dup).toMatchObject({ applied: false, text: `House document NSLBOM 2600147 is already on job ${sA.number} (In Transit). No second job was made.` });
    expect((await ops.post('/api/integrations/inbound', { system: 'Overseas Agent', text: xml })).body.text).toBe('Choose the agent connection this message came from, so that their codes can be translated');
    expect((await ops.post('/api/integrations/inbound', { connection_id: altyn.id, text: '<!DOCTYPE x [<!ENTITY e "x">]><pre_alert><message>&e;</message></pre_alert>' })).body.text).toBe('This XML file declares its own entities, which is not accepted');

    process.env.INTG_ALTYN_KEY = key;
    const data = { message: 'PRE-ALERT', job: { job_no: 'ADL-RAIL-18', house_no: 'ADLTAS2600955', mode: 'SEA' }, parties: { consignee: { code: 'TENGRI-01', name: 'Tengri Mining' } }, routing: { port_of_loading: { code: 'TAS-RAIL', name: 'Tashkent rail terminal' }, port_of_discharge: { code: 'INNSA' } }, cargo: { packages: 12, gross_weight_kg: 9000 } };
    const body = JSON.stringify(data);
    const res = await app.inject({ method: 'POST', url: '/api/public/intg/inbound/ALTYN', payload: body, headers: { 'content-type': 'application/json', 'x-navigator-signature': signBody(key, body) } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ applied: false, problem: 'Port of loading "TAS-RAIL" is not a port we know. Add it to the code mapping of Altyn Dala Logistics, job data (kind Port), then read the message again.' });
    expect((await one(`SELECT count(*)::int AS n FROM shipment WHERE hbl_no = 'ADLTAS2600955'`)).n).toBe(0);

    const codes = (await a.get(`/api/e/intg_connection/${altyn.id}`)).body.children.codes;
    expect(codes.map((c: any) => `${c.kind} ${c.their_code}`)).toEqual(['Port HAM-SEA', 'Party TENGRI-01', 'Container Type HC40']);
    expect((await a.put(`/api/e/intg_connection/${altyn.id}`, { children: { codes: [...codes, { kind: 'Port', their_code: 'TAS-RAIL' }] } })).body.error).toBe('Their Codes and Ours line 4: choose our port for their code "TAS-RAIL"');
    expect((await a.put(`/api/e/intg_connection/${altyn.id}`, { children: { codes: [...codes, { kind: 'Port', their_code: 'TAS-RAIL', port_id: port.AEJEA }] } })).status).toBe(200);
    const done = await ops.action('intg_message', res.json().id, 'process');
    expect(done.message).toMatch(/^Import job SI\d{2}-\d{5} created in Draft for review$/);
    expect(await job(done.redirect.id)).toMatchObject({ status: 'Draft', hbl_no: 'ADLTAS2600955', origin_id: port.AEJEA, intg_agent_ref: 'ADL-RAIL-18' });
  });
});

describe('L3: Microsoft 365', () => {
  const tenant = '11111111-2222-4333-8444-555555555555', client = 'navigator-one-test-client';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', use: 'sig', alg: 'RS256' };
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const idToken = (claims: any, signer = privateKey) => { const head = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'test-key-1' })}.${b64(claims)}`; return `${head}.${crypto.sign('RSA-SHA256', Buffer.from(head), signer).toString('base64url')}`; };
  const claimsFor = (email: string, nonce: string, more: any = {}) => { const now = Math.floor(Date.now() / 1000); return { iss: `https://login.microsoftonline.com/${tenant}/v2.0`, tid: tenant, aud: client, iat: now, nbf: now - 10, exp: now + 600, nonce, preferred_username: email, name: 'Test Person', ...more }; };
  /** One whole sign-in through the fake Microsoft: start, then the answer coming back to the callback. */
  async function signIn(make: (nonce: string) => string, o: { state?: string; noCookie?: boolean } = {}) {
    const start = await app.inject({ method: 'GET', url: '/api/public/sso/microsoft/start' });
    const to = new URL(String(start.headers.location));
    const challenge = to.searchParams.get('code_challenge')!;
    answer = (req) => {
      if (req.url.endsWith('/discovery/v2.0/keys')) return { status: 200, body: { keys: [jwk] } };
      if (req.url.endsWith('/oauth2/v2.0/token')) {
        const f = new URLSearchParams(req.body ?? '');
        const pkce = crypto.createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') === challenge;
        return pkce && f.get('code') === 'code-from-microsoft' && f.get('client_secret') === 'ms-test-client-secret-0001' ? { status: 200, body: { id_token: make(to.searchParams.get('nonce')!) } } : { status: 400, body: { error_description: 'The code could not be redeemed' } };
      }
      return undefined;
    };
    return app.inject({ method: 'GET', url: `/api/public/sso/microsoft/callback?code=code-from-microsoft&state=${encodeURIComponent(o.state ?? to.searchParams.get('state')!)}`, headers: o.noCookie ? {} : { cookie: cookieOf(start, 'navigator_one_sso') } });
  }
  const me = async (res: any) => (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieOf(res, 'navigator_one_session') } })).json();

  it('offers Microsoft sign-in only when it is configured, and starts it with state, nonce and PKCE', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/public/sso/microsoft' })).json()).toEqual({ enabled: false, label: 'Sign in with Microsoft' });
    const off = await app.inject({ method: 'GET', url: '/api/public/sso/microsoft/start' });
    expect(off.statusCode).toBe(404);
    expect(off.body).toContain('Microsoft sign-in is not switched on');
    process.env.MS_TENANT_ID = 'common'; process.env.MS_CLIENT_ID = client; process.env.MS_CLIENT_SECRET = 'ms-test-client-secret-0001'; process.env.MS_REDIRECT_URL = 'https://erp.navigator.example/api/public/sso/microsoft/callback';
    expect((await app.inject({ method: 'GET', url: '/api/public/sso/microsoft' })).json().enabled).toBe(false); // any-tenant sign-in is refused
    expect((await a.action('intg_connection', (await conn('M365_SSO')).id, 'test')).message).toBe('MS_TENANT_ID must be the Directory (tenant) ID of your own Microsoft 365, a value like 0f8b0c1e-…, not a name or "common"');
    process.env.MS_TENANT_ID = tenant;
    expect((await app.inject({ method: 'GET', url: '/api/public/sso/microsoft' })).json().enabled).toBe(true);

    const start = await app.inject({ method: 'GET', url: '/api/public/sso/microsoft/start' });
    expect(start.statusCode).toBe(302);
    const to = new URL(String(start.headers.location));
    expect(`${to.origin}${to.pathname}`).toBe(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`);
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ client_id: client, response_type: 'code', redirect_uri: 'https://erp.navigator.example/api/public/sso/microsoft/callback', scope: 'openid profile email', code_challenge_method: 'S256' });
    expect(to.searchParams.get('state')).toMatch(/^[\w-]{32}$/);
    expect(to.searchParams.get('nonce')).toMatch(/^[\w-]{32}$/);
    expect(to.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(String(start.headers['set-cookie'])).toMatch(/^navigator_one_sso=.*Path=\/api\/public\/sso; HttpOnly; SameSite=Lax$/);
    expect(String(start.headers.location)).not.toContain('ms-test-client-secret');
  });

  it('signs an existing active user in with a normal session after checking the token\'s signature', async () => {
    forgetKeys();
    const sessions = (await one(`SELECT count(*)::int AS n FROM sessions`)).n;
    const res = await signIn((nonce) => idToken(claimsFor('OPS@navigatorsealand.com', nonce)));
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/');
    expect((await me(res)).user).toMatchObject({ email: 'ops@navigatorsealand.com', name: 'Priya Nair' });
    expect((await one(`SELECT count(*)::int AS n FROM sessions`)).n).toBe(sessions + 1);
    expect(sent('/discovery/v2.0/keys')).toHaveLength(1);
    expect(sent('/discovery/v2.0/keys')[0].url).toBe(`https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`);
    expect(await conn('M365_SSO')).toMatchObject({ status: 'Connected', last_error: null });
    expect(JSON.stringify(await conn('M365_SSO'))).not.toContain('ms-test-client-secret');
  });

  it('refuses a sign-in that was tampered with, and never creates a user', async () => {
    const users = (await one(`SELECT count(*)::int AS n FROM users`)).n, sessions = (await one(`SELECT count(*)::int AS n FROM sessions`)).n;
    const good = (nonce: string) => idToken(claimsFor('ops@navigatorsealand.com', nonce));
    const cases: [string, number, string, () => Promise<any>][] = [
      ['another state', 401, 'The sign-in answer does not match the request that was made. Start again.', () => signIn(good, { state: 'not-the-state-we-sent' })],
      ['no cookie', 401, 'This sign-in was not started from this browser, or it took too long. Start again.', () => signIn(good, { noCookie: true })],
      ['signed by someone else', 401, 'The signature of the sign-in token is not valid', () => signIn((nonce) => idToken(claimsFor('ops@navigatorsealand.com', nonce), stranger))],
      ['another nonce', 401, 'The sign-in answer does not belong to this sign-in attempt', () => signIn(() => idToken(claimsFor('ops@navigatorsealand.com', 'a-nonce-from-an-earlier-sign-in')))],
      ['another application', 401, 'The sign-in token was issued for another application', () => signIn((nonce) => idToken(claimsFor('ops@navigatorsealand.com', nonce, { aud: 'some-other-app' })))],
      ['another directory', 401, 'The sign-in token comes from another Microsoft 365 directory', () => signIn((nonce) => idToken(claimsFor('ops@navigatorsealand.com', nonce, { tid: '99999999-2222-4333-8444-555555555555' })))],
      ['unknown person', 403, 'There is no active Navigator One user for stranger@elsewhere.example. Ask an administrator to add you.', () => signIn((nonce) => idToken(claimsFor('stranger@elsewhere.example', nonce)))],
    ];
    for (const [what, status, message, run] of cases) {
      const res = await run();
      expect(res.statusCode, what).toBe(status);
      expect(res.body, what).toContain(message);
      expect(cookieOf(res, 'navigator_one_session'), what).toBe('');
    }
    expect((await one(`SELECT count(*)::int AS n FROM users`)).n).toBe(users);
    expect((await one(`SELECT count(*)::int AS n FROM sessions`)).n).toBe(sessions);
    expect((await signIn(good)).statusCode).toBe(302); // a good sign-in clears the count of failed ones
    // an e-mail claim that Microsoft has not verified does not count as a sign-in name; a customer portal user is not staff
    expect((await signIn((nonce) => idToken(claimsFor('', nonce, { preferred_username: undefined, email: 'ops@navigatorsealand.com' })))).body).toContain('Microsoft did not say which e-mail address signed in');
    expect((await signIn((nonce) => idToken(claimsFor('customer@zenithtextiles.example', nonce)))).body).toContain('There is no active Navigator One user for customer@zenithtextiles.example.');
  });

  it('lets an account with two-step sign-in in only when Microsoft reports multi-factor authentication', async () => {
    await db.query(`UPDATE users SET totp_enabled = true WHERE email = 'finance@navigatorsealand.com'`);
    try {
      const plain = await signIn((nonce) => idToken(claimsFor('finance@navigatorsealand.com', nonce, { amr: ['pwd'] })));
      expect(plain.statusCode).toBe(403);
      expect(plain.body).toContain('Your account uses two-step sign-in. Sign in to Microsoft with multi-factor authentication, or use your password and authenticator code.');
      expect(cookieOf(plain, 'navigator_one_session')).toBe('');
      const strong = await signIn((nonce) => idToken(claimsFor('finance@navigatorsealand.com', nonce, { amr: ['pwd', 'mfa'] })));
      expect(strong.statusCode).toBe(302);
      expect((await me(strong)).user.email).toBe('finance@navigatorsealand.com');
    } finally { await db.query(`UPDATE users SET totp_enabled = false WHERE email = 'finance@navigatorsealand.com'`); }
  });

  // ---- Outlook: one person's own mailbox ----
  let mailer: Api, mailerId: number, boxId: number, visitId: number;
  let inbox: any[] = [], calendar: any[] = [], round = 0;
  const graphAnswers = (req: HttpRequest): Answer => {
    const u = req.url;
    if (u.endsWith('/oauth2/v2.0/token')) {
      const f = new URLSearchParams(req.body ?? '');
      if (f.get('grant_type') === 'refresh_token') return f.get('refresh_token') === 'graph-refresh-1' ? { status: 200, body: { access_token: 'graph-access-2', expires_in: 3600 } } : { status: 400, body: {} };
      return { status: 200, body: { access_token: 'graph-access-1', refresh_token: 'graph-refresh-1', expires_in: 3600 } };
    }
    if (u.startsWith('https://graph.microsoft.com/v1.0/me?')) return { status: 200, body: { mail: 'Mailer@Test.Example', displayName: 'mailer' } };
    if (u.includes('/mailFolders/inbox/messages/delta')) return { status: 200, body: { value: inbox, '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-${round}` } };
    if (u.includes('/mailFolders/sentitems/messages/delta')) return { status: 200, body: { value: [], '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent-${round}` } };
    if (u.includes('/me/calendarView/delta')) return { status: 200, body: { value: calendar, '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=cal-${round}` } };
    if (u.endsWith('/me/events') && req.method === 'POST') return { status: 201, body: { id: 'evt-new-1', changeKey: 'ck-new-1' } };
    if (u.includes('/me/events/') && req.method === 'PATCH') return { status: 200, body: { id: 'evt-new-1', changeKey: 'ck-new-9' } };
    if (u.endsWith('/me/sendMail')) return { status: 202, body: '' };
    return { status: 500, body: 'unexpected call' };
  };
  const sync = async (mail: any[], cal: any[]) => { round++; inbox = mail; calendar = cal; calls.length = 0; answer = graphAnswers; return (await mailer.action('intg_mailbox', boxId, 'sync')).message; };
  const address = (x: string) => ({ emailAddress: { address: x } });

  it('connects a person\'s own mailbox and keeps its sign-in encrypted', async () => {
    mailer = await api(app, await addUser(a, db, 'mailer', 'Sales'));
    mailerId = await ref(db, 'users', 'email', 'mailer@test.example');
    const early = await mailer.get('/api/integrations/outlook/connect');
    expect(early.status).toBe(400);
    expect(early.body.error).toBe('Microsoft 365 is not connected — set INTG_TOKEN_KEY, MS_GRAPH_REDIRECT_URL (or PUBLIC_URL)');
    process.env.INTG_TOKEN_KEY = 'a-long-random-text-for-the-tests-0001'; process.env.MS_GRAPH_REDIRECT_URL = 'https://erp.navigator.example/api/integrations/outlook/callback';

    const start = await mailer.get('/api/integrations/outlook/connect');
    expect(start.status).toBe(302);
    const to = new URL(String(start.headers.location));
    expect(Object.fromEntries(to.searchParams)).toMatchObject({ client_id: client, redirect_uri: 'https://erp.navigator.example/api/integrations/outlook/callback', scope: 'offline_access User.Read Mail.ReadWrite Mail.Send Calendars.ReadWrite', code_challenge_method: 'S256' });
    answer = graphAnswers;
    const wrong = await mailer.get('/api/integrations/outlook/callback?code=abc&state=not-my-state');
    expect(wrong.status).toBe(400);
    expect(wrong.text).toContain('This answer does not belong to a mailbox you started connecting in the last 15 minutes. Start again.');
    expect((await ops.get(`/api/integrations/outlook/callback?code=abc&state=${to.searchParams.get('state')}`)).status).toBe(400); // somebody else's answer
    const back = await mailer.get(`/api/integrations/outlook/callback?code=abc&state=${to.searchParams.get('state')}`);
    expect(back.status).toBe(302);
    boxId = (await one(`SELECT id FROM intg_mailbox WHERE user_id = $1`, [mailerId])).id;
    expect(back.headers.location).toBe(`/e/intg_mailbox/${boxId}`);
    const shown = (await mailer.get(`/api/e/intg_mailbox/${boxId}`)).body;
    expect(shown).toMatchObject({ status: 'Connected', address: 'mailer@test.example', sync_mail: true, sync_calendar: true });
    for (const hidden of ['access_token', 'refresh_token', 'oauth_state', 'oauth_verifier', 'graph-access-1', 'graph-refresh-1']) expect(JSON.stringify(shown)).not.toContain(hidden);
    const kept = await one(`SELECT access_token, refresh_token, oauth_state FROM intg_mailbox WHERE id = $1`, [boxId]);
    expect(kept.access_token).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.stringify(kept)).not.toContain('graph-');
    expect(kept.oauth_state).toBeNull();
    expect((await ops.post(`/api/e/intg_mailbox/${boxId}/action/sync`)).body.error).toBe('Only the owner of a mailbox can synchronise it');
    expect((await ops.put(`/api/e/intg_mailbox/${boxId}`, { sync_mail: false })).body.error).toBe('This is another person\'s mailbox');
  });

  it('files e-mail from known contacts and about jobs, and keeps the calendar in step both ways', async () => {
    visitId = (await mailer.create('activity', { type: 'Visit', subject: 'Visit Tengri Mining', due_at: `${D(3)}T10:00:00.000Z`, organization_id: org['Tengri Mining LLP'] })).id;
    const said = await sync([
      { id: 'AAMk-1', internetMessageId: '<m1@tengri-mining.example>', subject: 'Rates for January', from: address('Logistics@Tengri-Mining.example'), toRecipients: [address('mailer@test.example')], receivedDateTime: `${D(-1)}T08:15:00Z`, bodyPreview: 'Could you send your January rates?', webLink: 'https://outlook.office.example/mail/1' },
      { id: 'AAMk-2', internetMessageId: '<m2@unknown.example>', subject: `RE: ${sA.number} documents`, from: address('clerk@unknown.example'), toRecipients: [address('mailer@test.example')], receivedDateTime: `${D(-1)}T09:00:00Z`, bodyPreview: 'Please find the packing list attached.' },
      { id: 'AAMk-3', internetMessageId: '<m3@personal.example>', subject: 'Lunch on Friday?', from: address('friend@personal.example'), toRecipients: [address('mailer@test.example')], receivedDateTime: `${D(-1)}T10:00:00Z`, bodyPreview: 'Are you free?' },
    ], [{ id: 'evt-1', changeKey: 'ck-1', subject: 'Contract review with Tengri', start: { dateTime: `${D(2)}T09:00:00.0000000`, timeZone: 'UTC' }, end: { dateTime: `${D(2)}T10:00:00.0000000`, timeZone: 'UTC' }, organizer: address('mailer@test.example'), attendees: [address('logistics@tengri-mining.example')],
      lastModifiedDateTime: new Date().toISOString(), bodyPreview: 'Agenda: renewal' }]);
    expect(said).toBe('2 e-mails filed (1 from people we do not know left alone); calendar: 1 taken from Outlook, 1 sent to Outlook');
    expect(calls.filter((c) => c.url.startsWith('https://graph.microsoft.com/')).every((c) => c.headers?.Authorization === 'Bearer graph-access-1')).toBe(true);
    const filed = await rows(`SELECT type, subject, organization_id, intg_shipment_id, intg_direction, intg_email_to, done, owner_id FROM activity WHERE intg_message_id IS NOT NULL ORDER BY id`);
    expect(filed).toEqual([
      { type: 'Email', subject: 'Rates for January', organization_id: org['Tengri Mining LLP'], intg_shipment_id: null, intg_direction: 'Received', intg_email_to: 'logistics@tengri-mining.example', done: true, owner_id: mailerId },
      { type: 'Email', subject: `RE: ${sA.number} documents`, organization_id: null, intg_shipment_id: sA.id, intg_direction: 'Received', intg_email_to: 'clerk@unknown.example', done: true, owner_id: mailerId },
    ]);
    const meeting = await one(`SELECT type, subject, organization_id, owner_id, due_at, intg_change_key FROM activity WHERE intg_event_id = 'evt-1'`);
    expect(meeting).toMatchObject({ type: 'Meeting', subject: 'Contract review with Tengri', organization_id: org['Tengri Mining LLP'], owner_id: mailerId, intg_change_key: 'ck-1' });
    expect(new Date(meeting.due_at).toISOString()).toBe(`${D(2)}T09:00:00.000Z`);
    const made = calls.filter((c) => c.url === 'https://graph.microsoft.com/v1.0/me/events');
    expect(made).toHaveLength(1);
    expect(JSON.parse(made[0].body!)).toMatchObject({ subject: 'Visit Tengri Mining', start: { dateTime: `${D(3)}T10:00:00`, timeZone: 'UTC' }, end: { dateTime: `${D(3)}T11:00:00`, timeZone: 'UTC' } });
    expect(await one(`SELECT intg_event_id, intg_change_key FROM activity WHERE id = $1`, [visitId])).toEqual({ intg_event_id: 'evt-new-1', intg_change_key: 'ck-new-1' });

    // next time Outlook is asked only for what changed since (the delta links), and nothing is filed twice
    expect(await sync([{ id: 'AAMk-1', internetMessageId: '<m1@tengri-mining.example>', subject: 'Rates for January', from: address('logistics@tengri-mining.example'), receivedDateTime: `${D(-1)}T08:15:00Z` }], [])).toBe('0 e-mails filed; calendar: 0 taken from Outlook, 0 sent to Outlook');
    expect(calls.map((c) => c.url).filter((u) => u.includes('delta'))).toEqual([
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=inbox-1', 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent-1', 'https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=cal-1']);
    expect((await ops.get(`/api/e/activity?f.intg_shipment_id=${sA.id}`)).body.rows.map((r: any) => r.subject)).toEqual([`RE: ${sA.number} documents`]);
  });

  it('settles a meeting changed on both sides by the later change, renews the sign-in, and sends mail from the mailbox', async () => {
    const outlook = (changeKey: string, subject: string, modified: Date) => [{ id: 'evt-new-1', changeKey, subject, start: { dateTime: `${D(4)}T10:00:00.0000000`, timeZone: 'UTC' }, end: { dateTime: `${D(4)}T11:00:00.0000000`, timeZone: 'UTC' }, organizer: address('mailer@test.example'), attendees: [], lastModifiedDateTime: modified.toISOString() }];
    // changed here ten minutes ago, changed in Outlook just now: Outlook's version is the later one
    await db.query(`UPDATE activity SET intg_synced_at = now() - interval '1 hour', updated_at = now() - interval '10 minutes' WHERE id = $1`, [visitId]);
    expect(await sync([], outlook('ck-new-2', 'Visit Tengri Mining (moved in Outlook)', new Date()))).toBe('0 e-mails filed; calendar: 1 taken from Outlook, 0 sent to Outlook, 1 changed on both sides (the later change was kept)');
    const taken = await one(`SELECT subject, due_at, intg_change_key FROM activity WHERE id = $1`, [visitId]);
    expect(taken).toMatchObject({ subject: 'Visit Tengri Mining (moved in Outlook)', intg_change_key: 'ck-new-2' });
    expect(new Date(taken.due_at).toISOString()).toBe(`${D(4)}T10:00:00.000Z`);

    // changed in Outlook half an hour ago, changed here just now: ours is the later one and goes to Outlook. The sign-in has run out and is renewed first.
    await db.query(`UPDATE activity SET subject = 'Visit Tengri Mining (moved here)', intg_synced_at = now() - interval '1 hour', updated_at = now() WHERE id = $1`, [visitId]);
    await db.query(`UPDATE intg_mailbox SET token_expires_at = now() - interval '1 minute' WHERE id = $1`, [boxId]);
    expect(await sync([], outlook('ck-new-3', 'Outlook wording', new Date(Date.now() - 30 * 60_000)))).toBe('0 e-mails filed; calendar: 0 taken from Outlook, 1 sent to Outlook, 1 changed on both sides (the later change was kept)');
    const renew = sent('/oauth2/v2.0/token');
    expect(renew).toHaveLength(1);
    expect(new URLSearchParams(renew[0].body!).get('grant_type')).toBe('refresh_token');
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch).toMatchObject({ url: 'https://graph.microsoft.com/v1.0/me/events/evt-new-1', headers: { Authorization: 'Bearer graph-access-2' } });
    expect(JSON.parse(patch.body!).subject).toBe('Visit Tengri Mining (moved here)');
    expect((await one(`SELECT subject FROM activity WHERE id = $1`, [visitId])).subject).toBe('Visit Tengri Mining (moved here)');

    const note = await mailer.create('activity', { type: 'Email', subject: 'Your booking is confirmed', notes: 'Dear Aigerim,\nyour booking is confirmed for next week.', organization_id: org['Tengri Mining LLP'] });
    calls.length = 0;
    expect((await mailer.action('activity', note.id, 'intg_send_mail')).message).toBe('Sent from mailer@test.example to logistics@tengri-mining.example');
    const mail = sent('/me/sendMail');
    expect(mail).toHaveLength(1);
    expect(JSON.parse(mail[0].body!)).toEqual({ message: { subject: 'Your booking is confirmed', body: { contentType: 'Text', content: 'Dear Aigerim,\nyour booking is confirmed for next week.' }, toRecipients: [address('logistics@tengri-mining.example')] }, saveToSentItems: true });
    expect(await one(`SELECT done, intg_direction, intg_email_to FROM activity WHERE id = $1`, [note.id])).toEqual({ done: true, intg_direction: 'Sent', intg_email_to: 'logistics@tengri-mining.example' });
    const twice = await mailer.post(`/api/e/activity/${note.id}/action/intg_send_mail`);
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe('This e-mail has already been sent');
    expect((await sales.post(`/api/e/activity/${(await sales.create('activity', { type: 'Email', subject: 'Hello', notes: 'Text', intg_email_to: 'someone@customer.example' })).id}/action/intg_send_mail`)).body.error).toBe('Connect your mailbox first (Tools → My Mailbox)');

    expect((await mailer.action('intg_mailbox', boxId, 'disconnect')).message).toBe('Mailbox disconnected. Navigator One no longer holds any sign-in for it.');
    expect(await one(`SELECT status, access_token, refresh_token, inbox_delta FROM intg_mailbox WHERE id = $1`, [boxId])).toEqual({ status: 'Not Connected', access_token: null, refresh_token: null, inbox_delta: null });
  });

  it('posts job exceptions, approvals waiting and the daily digest to Teams, each with its own switch', async () => {
    const teams = await conn('TEAMS');
    const cards = (document: string) => rows(`SELECT * FROM intg_message WHERE system = 'Microsoft Teams' AND document = $1 ORDER BY id`, [document]);
    const title = (m: any) => JSON.parse(m.payload).attachments[0].content.body[0].text;
    await a.put(`/api/e/intg_connection/${teams.id}`, { notify_exceptions: false });
    await runDailyJobs({ db, user: SYSTEM_USER, system: true });
    expect(await cards('Job exception')).toHaveLength(0);
    const digest = await cards('Daily digest');
    expect(digest).toHaveLength(1);
    expect(digest[0]).toMatchObject({ reference: today(), status: 'Queued', error: 'Waiting: not connected — set TEAMS_WEBHOOK_URL' });
    expect(title(digest[0])).toBe(`Navigator One: ${today()}`);
    expect(JSON.parse(digest[0].payload).attachments[0].content.body[2].facts.map((f: any) => f.title)).toEqual(['Jobs in progress', 'Departing today', 'Arriving today', 'Late against their dates', 'Approvals waiting', 'Messages that could not be sent (last day)']);

    await a.put(`/api/e/intg_connection/${teams.id}`, { notify_exceptions: true });
    await runDailyJobs({ db, user: SYSTEM_USER, system: true });
    expect(await cards('Daily digest')).toHaveLength(1); // once a day
    const late = (await cards('Job exception')).find((m) => m.reference === `${sD.number}|not departed ${sD.etd}`)!;
    expect(title(late)).toBe(`Not departed: job ${sD.number}`);
    expect(JSON.parse(late.payload).attachments[0].content.body[1].text).toBe(`Planned to depart on ${sD.etd} and not yet reported as departed.`);
    const told = await one(`SELECT system, to_address FROM intg_message WHERE document = 'Operational Alert alert' AND reference = $1`, [late.reference]);
    expect(told).toEqual({ system: 'WhatsApp', to_address: '77275550118' }); // the job's owner asked for operational alerts
    const exceptions = (await cards('Job exception')).length;
    await runDailyJobs({ db, user: SYSTEM_USER, system: true });
    expect(await cards('Job exception')).toHaveLength(exceptions); // each exception is told once

    // an approval that starts waiting is posted too, unless that switch is off
    const rule = await a.create('approval_rule', { name: 'Booking sign-off', entity: 'shipment', action: 'book', children: { levels: [{ seq: 1, min_amount: 0, approver_role_id: await ref(db, 'roles', 'name', 'Operations'), label: 'Operations Manager' }] } });
    const mk = () => ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: org['Zenith Textiles Pvt Ltd'], origin_id: port.INNSA, destination_id: port.DEHAM });
    try {
      const held = await ops.action('shipment', (await mk()).id, 'book');
      expect(held.held).toBe(true);
      const waiting = await cards('Approval waiting');
      expect(waiting).toHaveLength(1);
      expect(waiting[0].reference).toMatch(/^APR\d\d-\d+$/);
      expect(title(waiting[0])).toMatch(/^Approval needed: Confirm Booking /);
      await a.put(`/api/e/intg_connection/${teams.id}`, { notify_approvals: false });
      expect((await ops.action('shipment', (await mk()).id, 'book')).held).toBe(true);
      expect(await cards('Approval waiting')).toHaveLength(1);
    } finally { await a.put(`/api/e/approval_rule/${rule.id}`, { active: false }); await a.put(`/api/e/intg_connection/${teams.id}`, { notify_approvals: true }); }

    process.env.TEAMS_WEBHOOK_URL = 'https://teams.example/hooks/secret-path-778899';
    calls.length = 0;
    expect((await a.action('intg_connection', teams.id, 'test')).message).toBe('Connected. A test card was posted to the Teams channel');
    await deliver();
    const posted = sent('teams.example');
    expect(posted.every((c) => c.url === 'https://teams.example/hooks/secret-path-778899' && c.method === 'POST')).toBe(true);
    expect(posted.map((c) => JSON.parse(c.body!).attachments[0].content.body[0].text)).toEqual(expect.arrayContaining(['Navigator One is connected', `Navigator One: ${today()}`, `Not departed: job ${sD.number}`]));
    expect((await cards('Daily digest'))[0].status).toBe('Sent');
    answer = () => ({ status: 500, body: 'cannot post to https://teams.example/hooks/secret-path-778899' });
    expect((await a.action('intg_connection', teams.id, 'test')).message).toBe('Teams notifications did not answer as expected: Microsoft Teams answered 500: cannot post to ***');
    expect((await rows(`SELECT id FROM intg_connection WHERE last_error LIKE '%secret-path%' OR needs LIKE '%secret-path%'`)).length + (await rows(`SELECT id FROM intg_message WHERE payload LIKE '%secret-path%' OR error LIKE '%secret-path%' OR response LIKE '%secret-path%'`)).length).toBe(0);
  });

  it('builds the SharePoint folder link of a job and a customer', async () => {
    const zenith = org['Zenith Textiles Pvt Ltd'];
    expect((await ops.action('shipment', sA.id, 'intg_sharepoint')).reveal.text).toBe(`https://navigator-one.sharepoint.example/sites/Freight/Shared%20Documents/Customers/Zenith%20Textiles%20Pvt%20Ltd/${sA.number}`);
    expect((await a.action('organization', zenith, 'intg_sharepoint')).reveal.text).toBe('https://navigator-one.sharepoint.example/sites/Freight/Shared%20Documents/Customers/Zenith%20Textiles%20Pvt%20Ltd');
    expect((await a.put(`/api/e/organization/${zenith}`, { intg_sharepoint_url: 'ftp://files.example/zenith' })).body.error).toBe('A SharePoint address starts with https:// and has no spaces (copy it from the browser)');
    await a.put(`/api/e/organization/${zenith}`, { intg_sharepoint_url: 'https://navigator-one.sharepoint.example/sites/KeyAccounts/Shared%20Documents/Zenith/' });
    expect((await ops.action('shipment', sA.id, 'intg_sharepoint')).reveal.text).toBe(`https://navigator-one.sharepoint.example/sites/KeyAccounts/Shared%20Documents/Zenith/${sA.number}`);
    await ops.put(`/api/e/shipment/${sA.id}`, { intg_sharepoint_url: 'https://navigator-one.sharepoint.example/sites/Freight/Shared%20Documents/Special/Autumn%20collection' });
    expect((await ops.action('shipment', sA.id, 'intg_sharepoint')).reveal.text).toBe('https://navigator-one.sharepoint.example/sites/Freight/Shared%20Documents/Special/Autumn%20collection');
    expect((await a.action('intg_connection', (await conn('SHAREPOINT')).id, 'test')).message).toBe('Connected. Links are built like this: https://navigator-one.sharepoint.example/sites/Freight/Shared%20Documents/Customers/Customer%20Name/SE26-00001. They open with each person\'s own Microsoft sign-in.');
  });
});

describe('L4: WhatsApp and Telegram alerts', () => {
  let tj: any, marat: any;
  const wa = (data: any, secret = 'wa-app-secret-0001') => { const body = JSON.stringify(data); return app.inject({ method: 'POST', url: '/api/public/intg/whatsapp', payload: body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody(secret, body) } }); };
  const tg = (text: string, chat = 880011, secret = 'tg-webhook-secret-0001') => app.inject({ method: 'POST', url: '/api/public/intg/telegram', payload: JSON.stringify({ update_id: 1, message: { chat: { id: chat }, from: { first_name: 'Daniyar' }, text } }), headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret } });
  const alerts = (document: string) => rows(`SELECT * FROM intg_message WHERE shipment_id = $1 AND document = $2 ORDER BY id`, [tj.id, document]);

  it('sends a WhatsApp template only to contacts who agreed, for the events they chose', async () => {
    const bad = await ops.post('/api/e/intg_subscriber', { name: 'No number', kind: 'Customer Contact', channel: 'WhatsApp', organization_id: org['Tengri Mining LLP'], phone: '12' });
    expect(bad.body.error).toBe('Enter the mobile number with its country code, for example +7 701 555 0142');
    marat = await ops.create('intg_subscriber', { name: 'Marat Suleimenov', kind: 'Customer Contact', channel: 'WhatsApp', organization_id: org['Tengri Mining LLP'], phone: '+7 705 555 0199', on_departed: false });
    expect(marat.status).toBe('Pending');
    expect((await ops.post(`/api/e/intg_subscriber/${marat.id}/action/opt_in`)).body.error).toBe('Write down how consent was given (Consent Given How) before recording it');
    tj = await ops.create('shipment', { mode: 'SEA', direction: 'EXPORT', load_type: 'FCL', customer_id: org['Tengri Mining LLP'], origin_id: port.INNSA, destination_id: port.DEHAM, carrier_id: carrier.MAEU, hbl_no: 'NSLALA2600777', etd: D(5), eta: D(29) });
    await ops.action('shipment', tj.id, 'book');
    // only the contact who had agreed before is told; the pending ones are not
    const booked = await alerts('Booked alert');
    expect(booked.map((m) => m.to_address)).toEqual(['77015550142']);
    expect(JSON.parse(booked[0].payload)).toEqual({ messaging_product: 'whatsapp', to: '77015550142', type: 'template',
      template: { name: 'shipment_booked', language: { code: 'ru' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'NSLALA2600777' }, { type: 'text', text: D(5) }] }] } });

    await ops.put(`/api/e/intg_subscriber/${marat.id}`, { consent_note: 'Asked by e-mail on 10 December 2026' });
    expect((await ops.action('intg_subscriber', marat.id, 'opt_in')).message).toBe('Marat Suleimenov will now receive alerts on WhatsApp');
    expect((await ops.get(`/api/e/intg_subscriber/${marat.id}`)).body).toMatchObject({ status: 'Active', opted_in: true, opt_in_source: 'Asked by e-mail on 10 December 2026 — recorded by Priya Nair' });
    await ops.action('shipment', tj.id, 'depart'); // Marat switched "Departed" off
    expect((await alerts('Departed alert')).map((m) => m.to_address)).toEqual(['77015550142']);
    expect(JSON.parse((await alerts('Departed alert'))[0].payload).template.components[0].parameters.map((p: any) => p.text)).toEqual(['NSLALA2600777', 'Nhava Sheva (JNPT)', 'Hamburg', D(29)]);

    // nothing goes out until the WhatsApp settings are there
    calls.length = 0;
    await deliver();
    expect(sent('graph.facebook.com')).toHaveLength(0);
    expect((await alerts('Booked alert'))[0]).toMatchObject({ status: 'Queued', error: 'Waiting: not connected — set WHATSAPP_TOKEN, WHATSAPP_PHONE_ID' });
    process.env.WHATSAPP_TOKEN = 'wa-test-token-0001'; process.env.WHATSAPP_PHONE_ID = '109900001111';
    let n = 0;
    answer = (req) => (req.url.includes('graph.facebook.com') ? { status: 200, body: { messages: [{ id: `wamid.TEST${++n}` }] } } : undefined);
    await deliver();
    const out = sent('graph.facebook.com');
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out.every((c) => c.url === 'https://graph.facebook.com/v20.0/109900001111/messages' && c.headers?.Authorization === 'Bearer wa-test-token-0001')).toBe(true);
    const first = (await alerts('Booked alert'))[0];
    expect(first).toMatchObject({ status: 'Sent', error: null });
    expect(first.external_id).toMatch(/^wamid\.TEST\d+$/);
    expect((await ops.action('intg_subscriber', marat.id, 'send_test')).message).toBe('Test message queued for Marat Suleimenov');
    expect(JSON.parse((await one(`SELECT payload FROM intg_message WHERE document = 'Test alert' AND about_id = $1`, [marat.id])).payload).template).toMatchObject({ name: 'connection_test', language: { code: 'en' } });
  });

  it('takes delivery receipts and STOP from WhatsApp on a signed webhook', async () => {
    process.env.WHATSAPP_VERIFY_TOKEN = 'wa-verify-0001'; process.env.WHATSAPP_APP_SECRET = 'wa-app-secret-0001';
    const hello = await app.inject({ method: 'GET', url: '/api/public/intg/whatsapp?hub.mode=subscribe&hub.verify_token=wa-verify-0001&hub.challenge=1158201444' });
    expect([hello.statusCode, hello.body]).toEqual([200, '1158201444']);
    expect((await app.inject({ method: 'GET', url: '/api/public/intg/whatsapp?hub.mode=subscribe&hub.verify_token=guess&hub.challenge=1158201444' })).statusCode).toBe(403);
    const first = (await alerts('Booked alert'))[0];
    const receipt = { entry: [{ changes: [{ value: { statuses: [{ id: first.external_id, status: 'delivered' }] } }] }] };
    expect((await wa(receipt, 'not-the-app-secret')).statusCode).toBe(401);
    expect((await wa(receipt)).json()).toEqual({ ok: true, opted_out: 0, opted_in: 0, receipts: 1 });
    expect((await one(`SELECT status FROM intg_message WHERE id = $1`, [first.id])).status).toBe('Acknowledged');

    const stop = { entry: [{ changes: [{ value: { messages: [{ id: 'wamid.IN1', from: '77055550199', text: { body: 'STOP' } }] } }] }] };
    expect((await wa(stop)).json()).toEqual({ ok: true, opted_out: 1, opted_in: 0, receipts: 0 });
    expect((await ops.get(`/api/e/intg_subscriber/${marat.id}`)).body).toMatchObject({ status: 'Opted Out', opted_in: false, opt_out_source: 'Sent STOP on WhatsApp' });
    const test = await ops.post(`/api/e/intg_subscriber/${marat.id}/action/send_test`);
    expect(test.status).toBe(409); // nothing more can be sent to someone who said STOP
    await ops.action('shipment', tj.id, 'arrive');
    expect((await alerts('Arrived alert')).map((m) => m.to_address)).toEqual(['77015550142']);
    expect((await rows(`SELECT id FROM intg_message WHERE to_address = '77055550199' AND direction = 'Outbound' AND document LIKE '%alert' AND created_at > (SELECT opted_out_at FROM intg_subscriber WHERE id = $1)`, [marat.id]))).toHaveLength(0);
  });

  it('links a Telegram chat with a one-time code, alerts it, and stops on STOP', async () => {
    const daniyar = await one(`SELECT id FROM intg_subscriber WHERE name = 'Daniyar Akhmetov'`);
    const got = await ops.action('intg_subscriber', daniyar.id, 'link_telegram');
    const code: string = got.reveal.text;
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(JSON.stringify((await ops.get(`/api/e/intg_subscriber/${daniyar.id}`)).body)).not.toContain(code);
    expect((await one(`SELECT link_code FROM intg_subscriber WHERE id = $1`, [daniyar.id])).link_code).not.toContain(code); // only its hash is kept

    expect((await tg(`/start ${code}`)).statusCode).toBe(401); // no secret set yet: nobody can link
    process.env.TELEGRAM_WEBHOOK_SECRET = 'tg-webhook-secret-0001';
    expect((await tg(`/start ${code}`, 880011, 'a-guess')).statusCode).toBe(401);
    expect((await tg('/start ZZZZ9999')).json()).toEqual({ ok: true, result: 'unknown code' });
    expect((await tg('hello')).json().result).toBe('help sent');
    expect((await tg(`/start ${code.toLowerCase()}`)).json()).toEqual({ ok: true, result: 'linked' });
    expect((await ops.get(`/api/e/intg_subscriber/${daniyar.id}`)).body).toMatchObject({ status: 'Active', opted_in: true, telegram_chat_id: '880011', opt_in_source: 'Linked Telegram with a one-time code', link_code_expires_at: null });
    expect((await tg(`/start ${code}`, 990022)).json().result).toBe('unknown code'); // the code works once
    expect((await rows(`SELECT id FROM intg_message WHERE system = 'Telegram' AND payload LIKE $1`, [`%${code}%`]))).toHaveLength(0);

    await ops.action('shipment', tj.id, 'deliver');
    const alert = (await alerts('Delivered alert')).find((m) => m.system === 'Telegram')!;
    expect(JSON.parse(alert.payload)).toEqual({ chat_id: '880011', text: 'Shipment NSLALA2600777 has been delivered.' });
    calls.length = 0;
    await deliver();
    expect(sent('api.telegram.org')).toHaveLength(0);
    expect((await one(`SELECT error FROM intg_message WHERE id = $1`, [alert.id])).error).toBe('Waiting: not connected — set TELEGRAM_BOT_TOKEN');
    process.env.TELEGRAM_BOT_TOKEN = '123456:test-bot-token-0001';
    answer = (req) => (req.url.includes('api.telegram.org') ? { status: 200, body: { ok: true, result: { message_id: 55 } } } : undefined);
    await deliver();
    const out = sent('api.telegram.org');
    expect(out.every((c) => c.url === 'https://api.telegram.org/bot123456:test-bot-token-0001/sendMessage')).toBe(true);
    expect(out.map((c) => JSON.parse(c.body!).text)).toContain('Shipment NSLALA2600777 has been delivered.');
    expect(await one(`SELECT status, external_id FROM intg_message WHERE id = $1`, [alert.id])).toEqual({ status: 'Sent', external_id: '55' });
    expect((await rows(`SELECT id FROM intg_message WHERE payload LIKE '%test-bot-token%' OR error LIKE '%test-bot-token%' OR response LIKE '%test-bot-token%' OR to_address LIKE '%test-bot-token%'`))).toHaveLength(0);

    expect((await tg('STOP')).json()).toEqual({ ok: true, result: 'opted out' });
    expect((await ops.get(`/api/e/intg_subscriber/${daniyar.id}`)).body).toMatchObject({ status: 'Opted Out', opt_out_source: 'Sent STOP in Telegram' });
    expect((await tg('stop', 123)).json().result).toBe('stop from an unknown chat');
  });
});

describe('L5: reporting feed for Power BI and nightly files', () => {
  let key: string;
  const bi = (url: string, token = key) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  const keyFor = async (email: string) => { const k = await a.create('api_key', { name: `Power BI ${email}`, user_id: await ref(db, 'users', 'email', email) }); return (await a.action('api_key', k.id, 'generate')).reveal.text as string; };
  const all = async (table: string, top: number, token = key) => {
    const out: any[] = [];
    let url: string | undefined = `/api/bi/${table}?$top=${top}`, pages = 0;
    while (url) { const r: any = (await bi(url, token)).json(); out.push(...r.value); pages++; url = r['@odata.nextLink']; }
    return { rows: out, pages };
  };

  it('serves the star schema in pages to a key that can read nothing else', async () => {
    key = await keyFor(await addUser(a, db, 'bireader', 'BI Reader'));
    const list = (await bi('/api/bi')).json();
    expect(list.value.map((t: any) => t.name)).toEqual(['dim_date', 'dim_customer', 'dim_legal_entity', 'dim_branch', 'dim_product', 'dim_charge', 'dim_salesperson', 'dim_port', 'dim_carrier', 'fact_job', 'fact_charge', 'fact_invoice', 'fact_payment', 'fact_ledger']);
    for (const t of list.value) { const r = await bi(`/api/bi/${t.name}?$top=3`); expect(r.statusCode, t.name).toBe(200); expect(Array.isArray(r.json().value), t.name).toBe(true); }
    for (const url of ['/api/e/shipment', '/api/e/invoice', '/api/e/user', '/api/e/intg_connection', '/api/e/intg_message', '/api/boards/intg_connections']) expect((await bi(url)).statusCode, url).toBe(403);
    expect((await ops.get('/api/bi/fact_job')).status).toBe(403);
    expect((await sales.get('/api/bi')).status).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/bi/fact_job' })).statusCode).toBe(401);

    const jobs = (await one(`SELECT count(*)::int AS n FROM shipment`)).n;
    const page = (await bi('/api/bi/fact_job?$top=4')).json();
    expect(page.value).toHaveLength(4);
    expect(page['@odata.nextLink']).toMatch(/\/api\/bi\/fact_job\?\$top=4&\$skiptoken=\d+$/);
    const got = await all('fact_job', 4);
    expect(got.rows).toHaveLength(jobs);
    expect(got.pages).toBe(Math.ceil(jobs / 4)); // the last page carries no link to an empty one
    expect(new Set(got.rows.map((r) => r.job_key)).size).toBe(jobs);
    const s = await job(sA.id), row = got.rows.find((r) => r.job_no === sA.number);
    expect(row).toMatchObject({ job_key: sA.id, status: 'In Transit', customer_key: org['Zenith Textiles Pvt Ltd'], carrier_key: carrier.MAEU, origin_port_key: port.INNSA, destination_port_key: port.DEHAM, etd_date_key: Number(ymd(D(-12))), eta_date_key: Number(ymd(D(12))),
      transit_days: 24, job_count: 1, entity_currency: 'INR' });
    expect([Number(row.packages), Number(row.gross_weight_kg), Number(row.teu)]).toEqual([1840, 36800, 4]);
    expect(Number(row.revenue_entity)).toBe(Number(s.revenue_total));
    expect(Number(row.revenue_entity)).toBeGreaterThan(0);
    expect(Number(row.profit_entity)).toBeCloseTo(Number(s.revenue_total) - Number(s.cost_total), 2);
    expect(Object.keys(row)).not.toContain('_id');
    const product = (await all('dim_product', 5000)).rows.find((p) => p.product_key === row.product_key);
    expect(product).toMatchObject({ mode: 'SEA', direction: 'EXPORT', load_type: 'FCL' });

    expect((await all('fact_invoice', 5000)).rows).toHaveLength((await one(`SELECT count(*)::int AS n FROM invoice WHERE status <> 'Draft'`)).n);
    const ledger = (await all('fact_ledger', 5000)).rows;
    expect(ledger).toHaveLength((await one(`SELECT count(*)::int AS n FROM journal_line jl JOIN journal j ON j.id = jl.journal_id WHERE j.status = 'Posted'`)).n);
    expect(Math.abs(Math.round(ledger.reduce((t, l) => t + Number(l.debit_entity) - Number(l.credit_entity), 0) * 100))).toBe(0); // the books balance in the feed too

    expect((await bi(`/api/bi/fact_job?modified_since=${D(2)}`)).json().value).toEqual([]);
    expect((await bi(`/api/bi/fact_job?modified_since=${D(-1)}T00:00:00Z&$top=5000`)).json().value.length).toBeGreaterThan(0);
    expect((await bi('/api/bi/fact_job?modified_since=yesterday')).json().error).toBe('"modified_since" must be a date or a date and time, for example 2026-12-01 or 2026-12-01T08:00:00Z');
    expect((await bi('/api/bi/fact_job?$top=0')).json().error).toBe('"$top" must be a whole number from 1 to 5000');
    expect((await bi('/api/bi/fact_job?$skiptoken=abc')).json().error).toBe('"$skiptoken" is not valid. Use the "@odata.nextLink" of the page before.');
    expect((await bi('/api/bi/users')).statusCode).toBe(404);
    const csv = await bi('/api/bi/dim_carrier?$format=csv');
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(csv.body.split('\r\n')[0]).toBe(Object.keys((await bi('/api/bi/dim_carrier?$top=1')).json().value[0]).join(','));
    expect(csv.body.split('\r\n').length - 2).toBe((await one(`SELECT count(*)::int AS n FROM carrier`)).n);
  });

  it('keeps the caller\'s data scope and hides costs from roles that may not see them', async () => {
    const chennai = await ref(db, 'branch', 'code', 'MAA');
    const role = await a.create('role', { name: 'BI Reader Without Costs', permissions: { 'entity:intg_bi_export': 1 }, hide_costs: true });
    await a.create('user', { name: 'Chennai reporting', email: 'bi-chennai@test.example', password: 'Navigator#2026x', role_id: role.id, branch_id: chennai, data_scope: 'Own branch' });
    const mine = await keyFor('bi-chennai@test.example');
    const expected = (await one(`SELECT count(*)::int AS n FROM shipment WHERE branch_id = $1 OR branch_id IS NULL`, [chennai])).n;
    const total = (await one(`SELECT count(*)::int AS n FROM shipment`)).n;
    expect(expected).toBeLessThan(total);
    const got = (await all('fact_job', 5000, mine)).rows;
    expect(got).toHaveLength(expected);
    expect(got.every((r) => r.branch_key === chennai || r.branch_key == null)).toBe(true);
    const one1 = (await bi('/api/bi/fact_job?$top=1', key)).json().value[0];
    expect(Object.keys(one1)).toEqual(expect.arrayContaining(['revenue_entity', 'cost_entity', 'profit_entity', 'cost_reporting', 'profit_reporting']));
    const meta = (await bi('/api/bi/metadata', mine)).json();
    const cols = meta.tables.find((t: any) => t.name === 'fact_job').columns.map((c: any) => c.name);
    expect(cols).toContain('revenue_entity');
    for (const hidden of ['cost_entity', 'profit_entity', 'cost_reporting', 'profit_reporting']) expect(cols).not.toContain(hidden);
    const charge = (await bi('/api/bi/fact_charge?$top=1', key)).json().value[0];
    expect(Object.keys(charge)).toContain('cost_entity');
    const dims = (await all('dim_customer', 5000, mine)).rows; // dimensions describe; they are not cut by scope
    expect(dims).toHaveLength((await one(`SELECT count(*)::int AS n FROM organization`)).n);
  });

  it('writes the same tables as CSV files, logs the run, and explains every column on the dictionary page', async () => {
    const powerbi = await conn('POWERBI');
    const jobs = (await one(`SELECT count(*)::int AS n FROM shipment`)).n;
    const done = await a.action('intg_connection', powerbi.id, 'export_now');
    expect(done.message).toMatch(new RegExp(`^14 tables with \\d+ rows written to ${biDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    const files = fs.readdirSync(biDir).sort();
    expect(files).toEqual(['data_dictionary.csv', 'dim_branch.csv', 'dim_carrier.csv', 'dim_charge.csv', 'dim_customer.csv', 'dim_date.csv', 'dim_legal_entity.csv', 'dim_port.csv', 'dim_product.csv', 'dim_salesperson.csv', 'fact_charge.csv', 'fact_invoice.csv', 'fact_job.csv', 'fact_ledger.csv', 'fact_payment.csv']);
    const text = fs.readFileSync(path.join(biDir, 'fact_job.csv'), 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(jobs + 1);
    expect(lines[0].startsWith('job_key,job_no,status,product_key,customer_key,legal_entity_key,branch_key,')).toBe(true);
    expect(lines.some((l) => l.includes(`,${sA.number},In Transit,`))).toBe(true);
    expect(fs.readFileSync(path.join(biDir, 'data_dictionary.csv'), 'utf8')).toContain('fact_job,Jobs,Fact,One row per job (shipment),revenue_reporting,Revenue (Reporting),money,Revenue at today\'s rate into the reporting currency');
    const log = (await a.get('/api/e/intg_bi_export')).body.rows[0];
    expect(log).toMatchObject({ status: 'Done', kind: 'On Request', tables: 14, folder: biDir, run_by_id__label: 'Administrator' });
    expect(done.message).toContain(`with ${log.rows_written} rows`);
    expect(log.detail).toContain(`fact_job: ${jobs}`);
    expect((await a.post('/api/e/intg_bi_export', { status: 'Done' })).status).toBeGreaterThanOrEqual(400); // the log is read-only
    expect((await a.action('intg_connection', powerbi.id, 'test')).message).toMatch(new RegExp(`^Connected\\. 14 tables are ready to read, with ${jobs} jobs and \\d+ invoices\\.`));
    expect((await a.post(`/api/e/intg_connection/${(await conn('TEAMS')).id}/action/export_now`)).body.error).toBe('Reporting files are written from the Power BI connection');

    const board = (await a.get('/api/boards/intg_bi_dictionary')).body;
    expect(board.tiles.slice(0, 3).map((t: any) => [t.label, t.value])).toEqual([['Tables', 14], ['Fact Tables', 5], ['Dimension Tables', 9]]);
    expect(board.tables[0].rows.find((r: any) => r.name === 'fact_job')).toMatchObject({ kind: 'Fact', label: 'Jobs', grain: 'One row per job (shipment)', rows: jobs });
    expect(board.tables.find((t: any) => t.title === 'fact_ledger: General Ledger').rows.map((r: any) => r.name)).toEqual(expect.arrayContaining(['debit_entity', 'credit_entity', 'amount_reporting']));
    expect((await ops.get('/api/boards/intg_bi_dictionary')).status).toBe(403);
  });
});
