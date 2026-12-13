// Consolidation, warehouse, customs, transport, CRM, HR, customer portal, tracking, documents — on the demo data set.
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { today as serverToday } from '../src/core/errors.ts';
import type { Db } from '../src/db/adapter.ts';
import { REPORTS } from '../src/services/reports.ts';
import { containerNo } from '../src/seed/demo.ts';
import { ADMIN, DEMO_PASSWORD, api, ledgerDiff, makeApp, ref, type Api } from './helpers.ts';

let app: FastifyInstance, db: Db, a: Api;
const today = serverToday(); // the business date the server uses (local, not UTC)
beforeAll(async () => { ({ app, db } = await makeApp({ demo: true })); a = await api(app, ADMIN); });
afterAll(async () => { await app.close(); await db.close(); });

describe('demo data set', () => {
  it('loads with balanced books', async () => {
    expect(await ledgerDiff(db)).toBe(0);
    expect((await a.get('/api/reports/balance_sheet')).body.note).toBe('Assets equal liabilities plus equity.');
    expect((await a.get('/api/e/shipment')).body.total).toBeGreaterThanOrEqual(10); // department modules add demo jobs of their own
  });
  it('runs every report and the dashboard for every staff user', async () => {
    for (const r of REPORTS) {
      const q = r.key === 'general_ledger' ? `?account_id=${await ref(db, 'account', 'code', '1010')}` : r.key === 'party_statement' ? `?party_id=${await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd')}` : '';
      const res = await a.get(`/api/reports/${r.key}${q}`);
      expect(res.status, r.key).toBe(200);
      expect(res.body.columns.length, r.key).toBeGreaterThan(2);
      expect(res.body.rows.length, r.key).toBeGreaterThan(0);
    }
    for (const u of ['ops', 'sales', 'finance', 'warehouse', 'customs', 'manager', 'hr']) {
      const s = await api(app, `${u}@navigatorsealand.com`);
      expect((await s.get('/api/dashboard')).status, u).toBe(200);
      expect((await s.get('/api/auth/me')).body.nav.length, u).toBeGreaterThan(0);
    }
    const dash = (await a.get('/api/dashboard')).body;
    expect(dash.kpis.map((k: any) => k.label)).toEqual(['Active shipments', 'New jobs this month', 'Revenue this month', 'Receivables', 'Payables', 'Open quotations']);
    expect(dash.charts.revenueTrend).toHaveLength(6);
    expect(dash.charts.revenueTrend.reduce((s: number, m: any) => s + m.revenue, 0)).toBeGreaterThan(0);
  });
  it('finds records through global search', async () => {
    const hits = (await a.get('/api/search?q=zenith')).body;
    expect(hits.some((h: any) => h.entity === 'organization')).toBe(true);
    const byBl = (await a.get('/api/search?q=NSLBOM2600147')).body;
    expect(byBl[0].entity).toBe('shipment');
    const byBox = (await a.get(`/api/search?q=${containerNo('MSKU', 741125)}`)).body;
    expect(byBox[0].title).toContain('Container');
  });
  it('renders every printable document', async () => {
    const first = async (e: string, f = '') => (await a.get(`/api/e/${e}?size=1&sort=id:asc${f}`)).body.rows[0].id;
    const docs: [string, string, number][] = [
      ['shipment', 'booking_confirmation', await first('shipment')], ['shipment', 'hbl', await first('shipment')], ['shipment', 'hawb', await first('shipment', '&f.mode=AIR')],
      ['shipment', 'arrival_notice', await first('shipment')], ['shipment', 'delivery_order', await first('shipment')], ['shipment', 'job_sheet', await first('shipment')],
      ['quotation', 'quotation', await first('quotation')], ['invoice', 'invoice', await first('invoice')], ['payment', 'payment', await first('payment')],
      ['consolidation', 'manifest', await first('consolidation')], ['transport_order', 'consignment_note', await first('transport_order')],
      ['wh_receipt', 'warehouse_receipt', await first('wh_receipt')], ['wh_dispatch', 'delivery_note', await first('wh_dispatch')], ['customs_declaration', 'customs_checklist', await first('customs_declaration')],
    ];
    for (const [e, d, id] of docs) {
      const r = await a.get(`/api/print/${e}/${d}/${id}`);
      expect(r.status, `${e}/${d}`).toBe(200);
      expect(r.text, `${e}/${d}`).toContain('Navigator Sea Land');
      expect(r.text).not.toContain('undefined');
      expect(r.text).not.toContain('[object Object]');
    }
    expect((await a.get(`/api/print/shipment/nope/${docs[0][2]}`)).status).toBe(404);
  });
  it('escapes user text in documents', async () => {
    const o = await a.create('organization', { name: '<script>alert(1)</script> & Sons', is_customer: true });
    const q = await a.create('quotation', { customer_id: o.id, valid_until: today, origin_id: await ref(db, 'port', 'code', 'INNSA'), destination_id: await ref(db, 'port', 'code', 'DEHAM'), remarks: '<img src=x onerror=alert(1)>' });
    const html = (await a.get(`/api/print/quotation/quotation/${q.id}`)).text;
    expect(html).not.toContain('<script>alert(1)');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
  });
});

describe('consolidation', () => {
  it('apportions master costs across houses by volume without losing a cent', async () => {
    const con = (await a.get('/api/e/consolidation')).body.rows[0];
    const houses = (await a.get(`/api/e/shipment?f.consolidation_id=${con.id}`)).body.rows;
    expect(houses).toHaveLength(2);
    expect(houses.every((h: any) => h.mbl_no === con.mbl_no && h.status === 'Arrived')).toBe(true);
    let ofr = 0, cfs = 0;
    for (const h of houses) {
      const s = (await a.get(`/api/e/shipment/${h.id}`)).body;
      for (const c of s.children.charges) {
        if (/share of/.test(c.description) && /Ocean freight/.test(c.description)) ofr += c.cost_amount;
        if (/share of/.test(c.description) && /CFS/.test(c.description)) cfs += c.cost_amount;
      }
    }
    expect(Math.round(ofr * 100) / 100).toBe(1900);
    expect(Math.round(cfs * 100) / 100).toBe(28000);
    expect((await a.post(`/api/e/consolidation/${con.id}/action/apportion`)).body.error).toMatch(/no un-apportioned/);
    expect((await a.del(`/api/e/consolidation/${con.id}`)).status).toBe(409);
  });
});

describe('warehouse', () => {
  it('tracks stock and refuses to over-issue', async () => {
    const soh = (await a.get('/api/reports/stock_on_hand')).body.rows;
    expect(soh.find((r: any) => r.sku === 'ZT-TS-WHT-M').qty).toBe(144); // 240 received - 96 dispatched
    const wh = await ref(db, 'warehouse', 'code', 'BOM-WH1'), item = await ref(db, 'wh_item', 'sku', 'ZT-TS-WHT-M'), loc = (await db.one(`SELECT id FROM wh_location WHERE code = 'A-01-01'`)).id;
    const cust = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd');
    const over = await a.create('wh_dispatch', { warehouse_id: wh, customer_id: cust, children: { lines: [{ item_id: item, location_id: loc, lot_no: 'L2611', qty: 145 }] } });
    const r = await a.post(`/api/e/wh_dispatch/${over.id}/action/confirm`);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/Insufficient stock for ZT-TS-WHT-M at A-01-01 lot L2611: 144 on hand, 145 required/);
    const wrongLot = await a.create('wh_dispatch', { warehouse_id: wh, customer_id: cust, children: { lines: [{ item_id: item, location_id: loc, lot_no: 'OTHER', qty: 1 }] } });
    expect((await a.post(`/api/e/wh_dispatch/${wrongLot.id}/action/confirm`)).status).toBe(409);
    await a.put(`/api/e/wh_dispatch/${over.id}`, { children: { lines: [{ item_id: item, location_id: loc, lot_no: 'L2611', qty: 144 }] } });
    await a.action('wh_dispatch', over.id, 'confirm');
    expect((await a.get('/api/reports/stock_on_hand')).body.rows.find((r: any) => r.sku === 'ZT-TS-WHT-M')).toBeUndefined();
    expect((await a.post(`/api/e/wh_dispatch/${over.id}/action/confirm`)).status).toBe(409); // cannot confirm twice
    const adj = await a.create('wh_adjustment', { warehouse_id: wh, reason: 'Found', children: { lines: [{ item_id: item, location_id: loc, lot_no: 'L2611', qty: 3 }] } });
    await a.action('wh_adjustment', adj.id, 'confirm');
    expect((await a.get('/api/reports/stock_on_hand')).body.rows.find((r: any) => r.sku === 'ZT-TS-WHT-M').qty).toBe(3);
    expect((await a.post('/api/e/stock_ledger', { qty: 999 })).status).toBe(403); // ledger is read-only
  });
  it('will not issue another customer’s stock, or issue stock before it arrived', async () => {
    const wh = await ref(db, 'warehouse', 'code', 'BOM-WH1'), loc = (await db.one(`SELECT id FROM wh_location WHERE code = 'A-01-01'`)).id;
    const zenith = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd'), other = await ref(db, 'organization', 'name', 'Al Noor Trading LLC');
    const owned = await a.create('wh_item', { sku: 'OWN-001', name: 'Owned by Zenith', owner_id: zenith });
    const shared = await a.create('wh_item', { sku: 'GEN-001', name: 'No fixed owner' });
    for (const item of [owned, shared]) {
      const grn = await a.create('wh_receipt', { warehouse_id: wh, customer_id: zenith, children: { lines: [{ item_id: item.id, location_id: loc, qty: 10 }] } });
      await a.action('wh_receipt', grn.id, 'confirm');
    }
    const dispatch = async (customer: number, item: number, qty: number, extra: any = {}) => {
      const d = await a.create('wh_dispatch', { warehouse_id: wh, customer_id: customer, children: { lines: [{ item_id: item, location_id: loc, qty }] }, ...extra });
      return a.post(`/api/e/wh_dispatch/${d.id}/action/confirm`);
    };
    const r1 = await dispatch(other, owned.id, 6);
    expect(r1.status).toBe(409);
    expect(r1.body.error).toMatch(/OWN-001 belongs to another customer/);
    const r2 = await dispatch(other, shared.id, 6);
    expect(r2.status).toBe(409);
    expect(r2.body.error).toMatch(/only 0 of the 10 on hand belongs to this customer/);
    const d = new Date(today + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - 30);
    const r3 = await dispatch(zenith, owned.id, 6, { dispatch_date: d.toISOString().slice(0, 10) });
    expect(r3.status).toBe(409);
    expect(r3.body.error).toMatch(/0 on hand on that date/);
    expect((await dispatch(zenith, owned.id, 6)).status).toBe(200);
    const both = await Promise.all([dispatch(zenith, owned.id, 3), dispatch(zenith, owned.id, 3)]); // only 4 left
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe('customs and transport', () => {
  it('computes duty and import tax and follows the filing workflow', async () => {
    const d = (await a.get(`/api/e/customs_declaration/${(await a.get(`/api/e/customs_declaration?f.type=${encodeURIComponent('Import - Bill of Entry')}`)).body.rows[0].id}`)).body;
    expect(d.assessable_total).toBe(5439918); // 24200 kg * 2.54 USD * 88.5
    expect(d.duty_total).toBe(407993.85); // 7.5%
    expect(d.tax_total).toBe(1052624.13); // 18% of (assessable + duty)
    expect(d.total_payable).toBe(1460617.98);
    expect((await a.post(`/api/e/customs_declaration/${d.id}/action/file`)).body.error).toMatch(/declaration number/);
    await a.put(`/api/e/customs_declaration/${d.id}`, { declaration_no: 'BE/7741203', declaration_date: today });
    await a.action('customs_declaration', d.id, 'file');
    await a.action('customs_declaration', d.id, 'assess');
    await a.action('customs_declaration', d.id, 'pay_duty');
    const c = await a.action('customs_declaration', d.id, 'clear');
    expect(c.record.status).toBe('Cleared');
    expect(c.record.cleared_date).toBe(today);
  });
  it('needs a vehicle and driver to dispatch', async () => {
    const cust = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd');
    const t = await a.create('transport_order', { type: 'Pickup', customer_id: cust, pickup_address: 'A', delivery_address: 'B' });
    expect((await a.post(`/api/e/transport_order/${t.id}/action/dispatch`)).body.error).toMatch(/vehicle and a driver/);
    await a.put(`/api/e/transport_order/${t.id}`, { vehicle_id: await ref(db, 'vehicle', 'reg_no', 'TN22BV1907'), driver_id: await ref(db, 'driver', 'name', 'Murugan S') });
    expect((await a.action('transport_order', t.id, 'dispatch')).record.dispatched_at).toBeTruthy();
    expect((await a.action('transport_order', t.id, 'deliver')).record.status).toBe('Delivered');
  });
});

describe('CRM, rates and HR', () => {
  it('converts a lead into a customer and opportunity', async () => {
    const lead = (await a.get('/api/e/lead?f.status=Qualified')).body.rows[0];
    const r = await a.action('lead', lead.id, 'convert');
    expect(r.record.status).toBe('Converted');
    const org = (await a.get(`/api/e/organization/${r.redirect.id}`)).body;
    expect(org.name).toBe('Cedar Foods Trading');
    expect(org.is_customer).toBe(true);
    expect(org.children.contacts[0].name).toBe('Omar Haddad');
    expect((await a.get(`/api/e/opportunity?f.lead_id=${lead.id}`)).body.total).toBe(1);
  });
  it('turns an enquiry into a quotation', async () => {
    const enq = (await a.get('/api/e/enquiry')).body.rows[0];
    const r = await a.action('enquiry', enq.id, 'quote');
    expect(r.record.status).toBe('Quoted');
    const q = (await a.get(`/api/e/quotation/${r.redirect.id}`)).body;
    expect(q.customer_id).toBe(enq.customer_id);
    expect(q.enquiry_id).toBe(enq.id);
    expect((await a.post(`/api/e/quotation/${q.id}/action/send`)).body.error).toMatch(/at least one charge/);
  });
  it('searches valid rates cheapest first and builds a quotation from them', async () => {
    const o = await ref(db, 'port', 'code', 'INNSA'), d = await ref(db, 'port', 'code', 'DEHAM'), ct = await ref(db, 'container_type', 'code', '40HC');
    const rates = (await a.get(`/api/rates/search?origin_id=${o}&destination_id=${d}&container_type_id=${ct}&mode=SEA`)).body;
    expect(rates.map((r: any) => r.sell_rate)).toEqual([2100, 2150, 2250]);
    expect((await a.get(`/api/rates/search?origin_id=${o}&destination_id=${d}&date=2031-01-01`)).body).toHaveLength(0); // expired
    expect((await a.get('/api/rates/search')).status).toBe(400);
    const cust = await ref(db, 'organization', 'name', 'Al Noor Trading LLC');
    const q = await a.post('/api/rates/quote', { rate_ids: [rates[0].id], customer_id: cust, qty: 3 });
    expect(q.status).toBe(201);
    expect(q.body.children.charges[0].sell_amount).toBe(6300);
    expect(q.body.children.charges[0].cost_amount).toBe(5340);
    expect(q.body.containers).toBe('3 x 40HC');
  });
  it('approves leave and validates dates', async () => {
    const emp = (await a.get('/api/e/employee')).body.rows[0];
    expect((await a.post('/api/e/leave_request', { employee_id: emp.id, from_date: '2027-01-10', to_date: '2027-01-05' })).body.error).toMatch(/cannot be before/);
    const l = await a.create('leave_request', { employee_id: emp.id, from_date: '2027-01-05', to_date: '2027-01-09' });
    expect(l.days).toBe(5);
    const hr = await api(app, 'hr@navigatorsealand.com');
    expect((await hr.post(`/api/e/leave_request/${l.id}/action/approve`)).body.record.status).toBe('Approved');
  });
});

describe('customer portal and public tracking', () => {
  let p: Api, zenith: number;
  beforeAll(async () => { p = await api(app, 'customer@zenithtextiles.example'); zenith = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd'); });

  it('shows only the customer’s own records', async () => {
    const ships = (await p.get('/api/e/shipment')).body;
    expect(ships.total).toBe(2);
    expect(ships.rows.every((s: any) => s.customer_id === zenith)).toBe(true);
    const other = (await a.get(`/api/e/shipment?f.customer_id__ne=${zenith}&size=1`)).body.rows[0];
    expect((await p.get(`/api/e/shipment/${other.id}`)).status).toBe(404);
    expect((await p.get(`/api/print/shipment/hbl/${other.id}`)).status).toBe(404);
    expect((await p.get(`/api/e/shipment?f.customer_id=${other.customer_id}`)).body.total).toBe(0);
    const invs = (await p.get('/api/e/invoice')).body.rows;
    expect(invs.length).toBeGreaterThan(0);
    expect(invs.every((i: any) => i.party_id === zenith && i.type === 'Customer Invoice' && i.status !== 'Draft')).toBe(true);
    expect((await p.get('/api/e/organization')).body.total).toBe(1);
  });
  it('never exposes costs, margins or internal modules', async () => {
    const s = (await p.get(`/api/e/shipment/${(await p.get('/api/e/shipment')).body.rows[0].id}`)).body;
    for (const k of ['cost_total', 'profit', 'margin_pct', 'internal_notes', 'agent_id', 'sales_person_id']) expect(s[k], k).toBeUndefined();
    expect(s.children.charges).toBeUndefined();
    expect(s.children.milestones.length).toBeGreaterThan(0);
    const q = (await p.get('/api/e/quotation')).body.rows[0];
    const full = (await p.get(`/api/e/quotation/${q.id}`)).body;
    expect(full.children.charges[0].sell_rate).toBeGreaterThan(0);
    expect(full.children.charges[0].cost_rate).toBeUndefined();
    expect(full.children.charges[0].vendor_id).toBeUndefined();
    expect(JSON.stringify((await p.get('/api/auth/me')).body.entities.quotation_charge)).not.toContain('cost_rate');
    expect((await p.get('/api/e/shipment?sort=profit:desc')).status).toBe(400); // the order would give the hidden value away
    expect((await p.get('/api/e/shipment?f.profit__gt=1')).status).toBe(400);
    for (const url of ['/api/e/journal', '/api/e/user', '/api/e/freight_rate', '/api/e/lead', '/api/reports/trial_balance', '/api/e/audit_log', `/api/shipments/${s.id}/profit`, `/api/e/shipment/${s.id}/audit`]) {
      expect((await p.get(url)).status, url).toBe(403);
    }
    expect((await p.get(`/api/print/shipment/job_sheet/${s.id}`)).status).toBe(404); // the costing sheet does not exist for a customer
    expect((await p.get('/api/reports')).body).toEqual([]);
    expect((await p.put(`/api/e/shipment/${s.id}`, { remarks: 'hacked' })).status).toBe(403);
    expect((await p.post(`/api/e/shipment/${s.id}/action/cancel`)).status).toBe(403);
    expect((await p.get('/api/e/user/lookup')).status).toBe(403);
  });
  it('lets the customer raise an enquiry only for themselves', async () => {
    const other = await ref(db, 'organization', 'name', 'Al Noor Trading LLC');
    const e = await p.create('enquiry', { customer_id: other, mode: 'SEA', direction: 'EXPORT', origin_id: await ref(db, 'port', 'code', 'INNSA'), destination_id: await ref(db, 'port', 'code', 'AEJEA'), commodity: 'Yarn', assigned_to_id: 1 });
    expect(e.customer_id).toBe(zenith); // forced to own organisation
    expect((await a.get(`/api/e/enquiry/${e.id}`)).body.assigned_to_id).toBeNull(); // internal field ignored
    expect((await p.del(`/api/e/enquiry/${e.id}`)).status).toBe(403);
  });
  it('tracks a shipment publicly by BL or container number, exposing only public data', async () => {
    const anon = await api(app);
    const r = await anon.get('/api/public/track?ref=nslbom2600147');
    expect(r.status).toBe(200);
    expect(r.body.status).toBe('In Transit');
    expect(r.body.milestones.find((m: any) => m.name === 'Vessel departed').actual_date).toBeTruthy();
    expect(Object.keys(r.body)).not.toContain('id');
    expect(JSON.stringify(r.body)).not.toMatch(/customer|revenue|profit|Zenith/i);
    expect((await anon.get(`/api/public/track?ref=${containerNo('MSKU', 741126)}`)).body.number).toBe(r.body.number);
    expect((await anon.get('/api/public/track?ref=NOPE12345')).status).toBe(404);
    expect((await anon.get('/api/public/track?ref=SE')).status).toBe(400);
    const live = (await a.get('/api/e/shipment?f.status=In%20Transit')).body.rows[0];
    expect((await anon.get(`/api/public/track?ref=${live.number}`)).status).toBe(404); // job numbers run in sequence, so they are not accepted
    const draft = (await a.get('/api/e/shipment?f.status=Draft')).body.rows[0];
    await a.put(`/api/e/shipment/${draft.id}`, { hbl_no: 'DRAFTBL000111' });
    expect((await anon.get('/api/public/track?ref=DRAFTBL000111')).status).toBe(404); // drafts are not trackable
  });
  it('shares a file with the customer only when staff tick it', async () => {
    const shipId = (await p.get('/api/e/shipment')).body.rows[0].id;
    const boundary = '----t';
    const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="carrier-cost-sheet.txt"\r\nContent-Type: text/plain\r\n\r\nbuy rate 1700\r\n--${boundary}--\r\n`;
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: ADMIN, password: DEMO_PASSWORD } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const up = await app.inject({ method: 'POST', url: `/api/attachments?entity=shipment&id=${shipId}`, payload, headers: { cookie, 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(up.statusCode).toBe(200);
    const fileId = up.json().id;
    expect(up.json().customer_visible).toBe(false);
    expect((await p.get(`/api/attachments?entity=shipment&id=${shipId}`)).body).toEqual([]);
    expect((await p.get(`/api/attachments/${fileId}/download`)).status).toBe(404);
    expect((await p.put(`/api/attachments/${fileId}`, { customer_visible: true })).status).toBe(404); // customers cannot share files with themselves
    expect((await a.put(`/api/attachments/${fileId}`, { customer_visible: true })).status).toBe(200);
    expect((await p.put(`/api/attachments/${fileId}`, { customer_visible: false })).status).toBe(403);
    expect((await p.del(`/api/attachments/${fileId}`)).status).toBe(403);
    expect((await p.get(`/api/attachments?entity=shipment&id=${shipId}`)).body.map((f: any) => f.filename)).toEqual(['carrier-cost-sheet.txt']);
    expect((await p.get(`/api/attachments/${fileId}/download`)).text).toBe('buy rate 1700');
    expect((await a.put(`/api/attachments/${fileId}`, { customer_visible: false })).status).toBe(200);
    expect((await p.get(`/api/attachments/${fileId}/download`)).status).toBe(404);
  });
  it('lets the customer print only the documents meant for them', async () => {
    const shipId = (await p.get('/api/e/shipment')).body.rows[0].id;
    expect((await p.get('/api/auth/me')).body.entities.shipment.docs.map((d: any) => d.key)).toEqual(['booking_confirmation', 'arrival_notice']);
    for (const doc of ['booking_confirmation', 'arrival_notice']) expect((await p.get(`/api/print/shipment/${doc}/${shipId}`)).status, doc).toBe(200);
    for (const doc of ['hbl', 'delivery_order']) expect((await p.get(`/api/print/shipment/${doc}/${shipId}`)).status, doc).toBe(404); // a title document and a release order
    expect((await a.get(`/api/print/shipment/delivery_order/${shipId}`)).status).toBe(200);
    const inv = (await p.get('/api/e/invoice')).body.rows[0];
    expect((await p.get(`/api/print/invoice/invoice/${inv.id}`)).status).toBe(200);
  });
  it('hides internal milestones and milestone remarks from the customer', async () => {
    const shipId = (await p.get('/api/e/shipment')).body.rows[0].id;
    const s = (await a.get(`/api/e/shipment/${shipId}`)).body;
    const ms = s.children.milestones.map((m: any, i: number) => (i === 1 ? { ...m, is_public: false, remarks: 'carrier rolled the booking' } : i === 0 ? { ...m, remarks: 'customer is slow to pay' } : m));
    expect((await a.put(`/api/e/shipment/${shipId}`, { children: { milestones: ms } })).status).toBe(200);
    const seen = (await p.get(`/api/e/shipment/${shipId}`)).body.children.milestones;
    expect(seen).toHaveLength(s.children.milestones.length - 1);
    expect(seen.map((m: any) => m.name)).not.toContain(s.children.milestones[1].name);
    expect(JSON.stringify(seen)).not.toMatch(/slow to pay|rolled the booking|is_public/);
  });
});
