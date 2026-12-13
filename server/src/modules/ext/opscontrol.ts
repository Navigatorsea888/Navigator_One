// Operations Control department: workflow templates with SLA, exceptions and escalation (wf_), automatic tracking and
// the demurrage / detention clock (track_), container and equipment control (eq_), and purchase-order management for
// shippers (spo_). The objects, rules, boards and reports live in services/ext/opscontrol-*.ts; this file ties them
// together: menu, set-up at start, the hourly checks and the demo data.
import { SYSTEM_USER } from '../../core/auth.ts';
import { LEVEL, updateRecord } from '../../core/crud.ts';
import { addHooks, asSystem, type Ctx } from '../../core/meta.ts';
import { addDaily, addDemoSeed, addEnsure, addNav, addRoutes } from '../../core/registry.ts';
import { validContainerNo } from '../common.ts';
import { applyTemplate, runEscalations } from '../../services/ext/opscontrol-workflow.ts';
import { pollFeeds, runClockChecks, showConnections, wagonNoValid } from '../../services/ext/opscontrol-tracking.ts';
import { refreshUnits } from '../../services/ext/opscontrol-equipment.ts';
import { runPoChecks } from '../../services/ext/opscontrol-po.ts';
import { HOUR, now, staffOnly } from '../../services/ext/opscontrol-util.ts';

addNav('Operations', [
  ['Operations Control', '/board/ops_control', '@operations'], ['Job Exceptions', '/e/wf_exception', 'wf_exception'],
  ['Container Free Time', '/board/track_free_time', 'track_clock'], ['Tracking Events', '/e/track_event', 'track_event'],
  ['Equipment Control', '/board/eq_control', 'eq_unit'], ['Equipment Register', '/e/eq_unit', 'eq_unit'],
  ['Customer POs', '/e/spo_order', 'spo_order'], ['PO Follow-Up', '/board/spo_followup', 'spo_order'],
]);
// customers signed in to the portal see their own purchase orders
addNav('Purchase Orders', [['My Purchase Orders', '/e/spo_order']], { module: 'portal', icon: 'file' });

addEnsure('opscontrol', async (db) => {
  await db.query(`INSERT INTO track_settings (id, name, alert_days, idle_days, poll_feeds) SELECT 1, 'Operations control settings', 3, 14, true WHERE NOT EXISTS (SELECT 1 FROM track_settings)`);
  await showConnections({ db, user: SYSTEM_USER, system: true });
  // portal roles may read purchase orders (their own only: the object is scoped to the buyer). Set the level to 0 on the role to take it away.
  for (const r of (await db.query(`SELECT id, permissions FROM roles WHERE coalesce(is_portal, false)`)).rows) {
    const p = (typeof r.permissions === 'string' ? JSON.parse(r.permissions) : r.permissions) ?? {};
    if (p['entity:spo_order'] === undefined) await db.query(`UPDATE roles SET permissions = $1 WHERE id = $2`, [JSON.stringify({ ...p, 'entity:spo_order': 1 }), r.id]);
  }
});

/** The checks of the department: SLA and escalation, free-time alerts, idle days and lease cost, purchase orders. */
export async function runChecks(ctx: Ctx) {
  const workflow = await runEscalations(ctx), clocks = await runClockChecks(ctx), units = await refreshUnits(ctx), orders = await runPoChecks(ctx);
  await ctx.db.query(`UPDATE track_settings SET last_check_at = $1`, [now().toISOString()]);
  return { workflow, clocks, equipment: { refreshed: units }, orders };
}
addDaily('opscontrol checks', async (ctx) => { await runChecks(ctx); });
addDaily('opscontrol tracking feeds', async (ctx) => { await pollFeeds(ctx); });
addHooks('track_settings', {
  actions: {
    async check_now(ctx) {
      const r = await runChecks(asSystem(ctx));
      return { message: `Checks done. Overdue steps: ${r.workflow.reminded} reminded, ${r.workflow.escalated} escalated. Free time: ${r.clocks.warned} ending soon, ${r.clocks.over} over. Purchase orders flagged: ${r.orders.told}.` };
    },
  },
});
addRoutes((app) => {
  app.post('/api/opscontrol/housekeeping', async (req) => {
    staffOnly(req.ctx, 'track_settings', LEVEL.write, 'run the checks of');
    return runChecks(asSystem(req.ctx));
  });
});

// ---------- demo data: fictional companies on the routes through Kazakhstan ----------
const unitNo = (prefix: string, serial: number): string => {
  const b = prefix + String(serial).padStart(6, '0');
  for (let c = 0; c < 10; c++) if (validContainerNo(b + c)) return b + c;
  throw new Error('no check digit');
};
const wagon = (seven: string): string => { for (let c = 0; c < 10; c++) if (wagonNoValid(seven + c)) return seven + c; throw new Error('no check digit'); };

addDemoSeed('opscontrol', async (ctx, { mk, run, idOf, d }) => {
  const sys = asSystem(ctx);
  const one = async (sql: string, params: any[] = []) => (await ctx.db.one(sql, params))?.id as number | undefined;
  const [kz, uz, cn, usd] = [await idOf('country', 'code', 'KZ'), await idOf('country', 'code', 'UZ'), await idOf('country', 'code', 'CN'), await idOf('currency', 'code', 'USD')];
  // other departments may have set these up already: use what is there
  const org = async (name: string, city: string, country: number, flags: Record<string, boolean>) => (await one(`SELECT id FROM organization WHERE lower(name) = lower($1) ORDER BY id LIMIT 1`, [name])) ?? (await mk('organization', { name, city, country_id: country, ...flags })).id;
  const port = async (code: string, name: string, type: string) => (await one(`SELECT id FROM port WHERE code = $1`, [code])) ?? (await mk('port', { code, name, country_id: kz, type })).id;
  const role = (name: string) => one(`SELECT id FROM roles WHERE name = $1`, [name]);
  const user = (email: string) => one(`SELECT id FROM users WHERE email = $1`, [email]);
  const ctype = (code: string) => idOf('container_type', 'code', code);
  const job = (hbl: string) => one(`SELECT id FROM shipment WHERE hbl_no = $1`, [hbl]);

  const [aktau, almaty, altynkol] = [await port('KZAAU', 'Aktau Port', 'SEA'), await port('KZALA', 'Almaty', 'INLAND'), await port('KZALT', 'Altynkol', 'RAIL')];
  const railVendor = await org('Steppe Rail Logistics LLP', 'Astana', kz, { is_vendor: true, is_carrier: true });
  const rail = (await one(`SELECT id FROM carrier WHERE code = 'SRLK'`)) ?? (await mk('carrier', { code: 'SRLK', name: 'Steppe Rail Logistics', mode: 'RAIL', organization_id: railVendor })).id;
  const [opsRole, customsRole, ops, manager] = [await role('Operations'), await role('Customs'), await user('ops@navigatorsealand.com'), await user('manager@navigatorsealand.com')];

  // ---- workflow templates per product ----
  type Step = [name: string, role: number | undefined, offset: number, unit: 'Hours' | 'Days', from: string, mandatory?: boolean];
  const template = async (name: string, match: Record<string, string>, steps: Step[], notes: string) => (await mk('wf_template', {
    name, ...match, at_risk_hours: match.transport === 'Sea' ? 24 : 12, escalate_after_hours: 24, escalate_to_id: manager ?? null, notes,
    children: { steps: steps.map(([step, r, due_offset, due_unit, due_from, mandatory], i) => ({ seq: i + 1, name: step, role_id: r ?? null, due_offset, due_unit, due_from, mandatory: mandatory !== false })) },
  })).id;
  await template('Rail Import FCL', { transport: 'Rail', direction: 'IMPORT', load_type: 'FCL' }, [
    ['Shipping documents received from the shipper', opsRole, 1, 'Days', 'Job Creation'], ['Wagon and container numbers confirmed with the railway', opsRole, 2, 'Days', 'Previous Step'],
    ['Pre-alert sent to the consignee', opsRole, -3, 'Days', 'ETA'], ['Transit declaration filed at the border station', customsRole, -1, 'Days', 'ETA'],
    ['Arrival notice and delivery order issued', opsRole, 0, 'Days', 'ETA'], ['Customs release obtained', customsRole, 2, 'Days', 'ETA'],
    ['Container delivered to the consignee', opsRole, 4, 'Days', 'ETA'], ['Empty container returned to the depot', opsRole, 7, 'Days', 'ETA', false],
  ], 'Container trains arriving through Altynkol and Dostyk.');
  await template('Road Export FTL', { transport: 'Road', direction: 'EXPORT', load_type: 'FTL' }, [
    ['Truck and driver confirmed with the haulier', opsRole, 1, 'Days', 'Job Creation'], ['Cargo-ready confirmation received from the shipper', opsRole, -2, 'Days', 'ETD'],
    ['CMR and export invoice set prepared', opsRole, -1, 'Days', 'ETD'], ['Export customs declaration released', customsRole, 0, 'Days', 'ETD'],
    ['Loading supervised and seal recorded', opsRole, 0, 'Days', 'ETD'], ['Border crossing confirmed', opsRole, 48, 'Hours', 'Previous Step'], ['Signed proof of delivery received', opsRole, 2, 'Days', 'ETA'],
  ], 'Full truck loads leaving Kazakhstan under CMR.');
  await template('Project Cargo', { cargo_type: 'Project Cargo' }, [
    ['Route survey completed', opsRole, 3, 'Days', 'Job Creation'], ['Oversize transport permits obtained', opsRole, -7, 'Days', 'ETD'], ['Lifting and lashing plan approved', opsRole, -5, 'Days', 'ETD'],
    ['Escort vehicles booked', opsRole, -3, 'Days', 'ETD'], ['Loading supervised on site', opsRole, 0, 'Days', 'ETD'], ['Position report sent to the customer', opsRole, 24, 'Hours', 'Previous Step', false],
    ['Hand-over certificate signed at delivery', opsRole, 1, 'Days', 'ETA'],
  ], 'Used for every job whose cargo type is Project Cargo, whatever the transport.');
  const seaExport = await template('Sea Export FCL', { transport: 'Sea', direction: 'EXPORT', load_type: 'FCL' }, [
    ['Booking confirmed with the carrier', opsRole, 1, 'Days', 'Job Creation'], ['Empty container picked up', opsRole, -6, 'Days', 'ETD'], ['Cargo stuffed and sealed', opsRole, -4, 'Days', 'ETD'],
    ['Verified gross mass submitted', opsRole, -3, 'Days', 'ETD'], ['Export customs clearance obtained', customsRole, -2, 'Days', 'ETD'], ['Bill of lading draft approved', opsRole, 2, 'Days', 'ETD'],
    ['Pre-alert sent to the destination agent', opsRole, 3, 'Days', 'ETD'], ['Arrival confirmed with the consignee', opsRole, 0, 'Days', 'ETA'],
  ], '');
  const seaImport = await template('Sea Import FCL', { transport: 'Sea', direction: 'IMPORT', load_type: 'FCL' }, [
    ['Pre-alert received from the origin agent', opsRole, 2, 'Days', 'Job Creation'], ['Arrival notice sent to the consignee', opsRole, -4, 'Days', 'ETA'], ['Import customs declaration filed', customsRole, -1, 'Days', 'ETA'],
    ['Delivery order collected from the carrier', opsRole, 1, 'Days', 'ETA'], ['Container delivered to the consignee', opsRole, 3, 'Days', 'ETA'], ['Empty container returned to the depot', opsRole, 7, 'Days', 'ETA', false],
  ], '');

  // jobs already in the demo follow them; what was done, and when, is filled in so the SLA has something to show
  const follow = async (shipmentId: number | undefined, templateId: number, openFrom: string, late: string) => {
    if (!shipmentId) return;
    const made = await applyTemplate(ctx, shipmentId, { templateId });
    const steps: any[] = made!.job.children.steps;
    const stop = steps.findIndex((s) => s.name === openFrom);
    await updateRecord(sys, 'wf_job', made!.job.id, { children: { steps: steps.map((s, i) => {
      if (i >= (stop < 0 ? steps.length : stop)) return s;
      const due = s.due_at ? new Date(s.due_at).getTime() : now().getTime() - 48 * HOUR;
      return { ...s, done: true, completed_by_id: s.assignee_id ?? ops ?? null, completed_at: new Date(Math.min(now().getTime() - HOUR, due + (s.name === late ? 30 : -3) * HOUR)).toISOString() };
    }) } });
  };
  const [jobA, jobD, jobB] = [await job('NSLBOM2600147'), await job('GSFDXB2600310'), await one(`SELECT id FROM shipment WHERE status = 'Closed' ORDER BY id LIMIT 1`)];
  await follow(jobA, seaExport, 'Pre-alert sent to the destination agent', 'Bill of lading draft approved');
  await follow(jobD, seaImport, 'Arrival notice sent to the consignee', '');

  // ---- exceptions ----
  if (jobA) await mk('wf_exception', { shipment_id: jobA, type: 'Delay', cause: 'Carrier', severity: 'Medium', owner_id: ops ?? null, delay_days: 5, cost_impact: 0,
    description: 'The vessel omitted its transhipment call; the onward connection moved by one sailing.' });
  if (jobD) await mk('wf_exception', { shipment_id: jobD, type: 'Document Missing', cause: 'Supplier / Shipper', severity: 'High', owner_id: ops ?? null,
    description: 'The original certificate of origin has not arrived from the shipper. Without it the import declaration cannot be filed at the preferential rate.' });
  if (jobB) {
    const x = await mk('wf_exception', { shipment_id: jobB, type: 'Damage', cause: 'Transporter', severity: 'Medium', owner_id: ops ?? null, cost_impact: 18500,
      description: 'Two pallets arrived with crushed corners after the last-mile delivery.', resolution: 'Survey report issued; the haulier accepted the claim and credited the repacking cost.' });
    await run('wf_exception', x.id, 'resolve');
  }

  // ---- free-time terms and containers on the clock ----
  const customer = await org('Alatau Home Goods LLP', 'Almaty', kz, { is_customer: true });
  await mk('track_terms', { name: 'Aktau Port — standard free time', port_id: aktau, currency_id: usd, demurrage_free_days: 5, detention_free_days: 7, alert_days: 2,
    notes: 'Sample terms. Replace the free days and rates with those of the carrier contract.',
    children: { tiers: [{ kind: 'Demurrage', from_day: 1, to_day: 7, rate: 40 }, { kind: 'Demurrage', from_day: 8, to_day: 14, rate: 60 }, { kind: 'Demurrage', from_day: 15, rate: 90 }, { kind: 'Detention', from_day: 1, rate: 20 }] } });
  await mk('track_terms', { name: 'Steppe Rail Logistics — Altynkol terminal', carrier_id: rail, port_id: altynkol, currency_id: usd, demurrage_free_days: 3, detention_free_days: 5, alert_days: 2,
    notes: 'Sample terms. Replace the free days and rates with those of the carrier contract.',
    children: { tiers: [{ kind: 'Demurrage', from_day: 1, to_day: 5, rate: 25 }, { kind: 'Demurrage', from_day: 6, rate: 45 }, { kind: 'Detention', from_day: 1, to_day: 7, rate: 15 }, { kind: 'Detention', from_day: 8, rate: 30 }] } });
  const hc = await ctype('40HC'), gp = await ctype('20GP');
  const clock = async (serial: number, portId: number, place: string, carrierId: number | null, type: number, events: [event: string, offset: number][]) => {
    const no = unitNo('SRLU', serial);
    await mk('track_clock', { container_no: no, port_id: portId, carrier_id: carrierId, container_type_id: type, customer_id: customer, owner_id: ops ?? null, remarks: 'Followed for the customer without a job of ours.' });
    for (const [event, offset] of events) await mk('track_event', { unit_type: 'Container', unit_no: no, event, location: place, event_at: `${d(offset)}T06:30:00Z` });
  };
  await clock(410021, aktau, 'Aktau Port', null, hc, [['Discharged from vessel', -9]]);
  await clock(410022, aktau, 'Aktau Port', null, hc, [['Discharged from vessel', -3]]);
  await clock(410023, altynkol, 'Altynkol', rail, hc, [['Unloaded from wagon', -8], ['Gate out', -6]]);
  await clock(410024, altynkol, 'Altynkol', rail, gp, [['Unloaded from wagon', -1]]);
  await clock(410025, aktau, 'Aktau Port', null, gp, [['Discharged from vessel', -20], ['Gate out', -12], ['Empty return', -2]]);
  await mk('track_event', { unit_type: 'Wagon', unit_no: wagon('5941207'), event: 'Passed station Arys-1', location: 'Arys-1', event_at: `${d(-1)}T11:10:00Z` });

  // ---- equipment: depots, own and leased units, their moves ----
  const terminalOperator = await org('Dostyk Terminal Services LLP', 'Almaty', kz, { is_vendor: true });
  const lessor = await org('Caspian Container Leasing LLP', 'Aktau', kz, { is_vendor: true });
  const depot = async (code: string, name: string, portId: number, city: string, t20: number, t40: number) => (await mk('eq_depot', { code, name, port_id: portId, city, country_id: kz, operator_id: terminalOperator, target_20: t20, target_40: t40 })).id;
  const [dAla, dAkt, dAlt] = [await depot('ALA', 'Almaty Container Depot', almaty, 'Almaty', 0, 1), await depot('AKT', 'Aktau Port Depot', aktau, 'Aktau', 1, 2), await depot('ALT', 'Altynkol Dry Port Depot', altynkol, 'Altynkol', 0, 1)];
  const own = async (serial: number, type: number, kind: string, depotId: number, onHire: number) => (await mk('eq_unit', { number: unitNo('NVGU', serial), kind, container_type_id: type, ownership: 'Own', soc_coc: 'SOC', on_hire_date: d(onHire), on_hire_depot_id: depotId })).id;
  const leased = async (serial: number, type: number, kind: string, depotId: number, onHire: number, rate: number) => (await mk('eq_unit', {
    number: unitNo('CCLU', serial), kind, container_type_id: type, ownership: 'Leased', soc_coc: 'SOC', lessor_id: lessor, lease_contract_no: 'CCL-2026-014', per_diem_rate: rate, per_diem_currency_id: usd, on_hire_date: d(onHire), on_hire_depot_id: depotId })).id;
  const move = (unit: number, type: string, offset: number, more: Record<string, any> = {}) => mk('eq_move', { unit_id: unit, move_type: type, move_at: `${d(offset)}T08:00:00Z`, ...more });
  await own(100101, hc, 'Container', dAla, -400);
  const u2 = await own(100102, hc, 'Container', dAla, -380), u3 = await own(100103, gp, 'Container', dAkt, -300);
  await own(100104, hc, 'Container', dAla, -10);
  await leased(200201, hc, 'Container', dAkt, -60, 4.5);
  const l2 = await leased(200202, hc, 'Container', dAkt, -45, 4.5), l3 = await leased(200203, await ctype('40FR'), 'Flat Rack', dAkt, -20, 9);
  await move(u2, 'Gate Out', -6, { truck_no: '418 ABK 02', location: 'Shipper’s warehouse, Almaty' }); await move(u2, 'Loaded', -5, { seal_no: 'KZ0418852', location: 'Almaty-1 station' });
  await move(u3, 'Gate Out', -20, { location: 'Shipper’s warehouse, Aktau' }); await move(u3, 'Loaded', -19, { location: 'Aktau Port' }); await move(u3, 'Discharged', -8, { location: 'Altynkol' });
  await move(u3, 'Empty Return', -3, { to_depot_id: dAlt, condition: 'Damaged', remarks: 'Dent in the left side panel, door gasket torn.' }); await move(u3, 'Repair', -2, { remarks: 'Panel straightening and a new door gasket.', move_cost: 85, currency_id: usd });
  await move(l2, 'Repositioning', -30, { to_depot_id: dAla, truck_no: '077 KZA 05', move_cost: 420, currency_id: usd, remarks: 'Moved empty to cover export bookings from Almaty.' });
  await move(l3, 'Gate Out', -4, { location: 'Project site, Mangystau region', truck_no: '552 BRN 12' });

  // ---- customers' purchase orders ----
  const zenith = await one(`SELECT id FROM organization WHERE name = 'Zenith Textiles Pvt Ltd'`);
  const mill = await org('Fergana Cotton Mills LLC', 'Fergana', uz, { is_vendor: true });
  const appliances = await org('Tian Shan Appliance Trading Co.', 'Urumqi', cn, { is_vendor: true });
  const fca = await one(`SELECT id FROM incoterm WHERE code = 'FCA'`);
  await mk('spo_order', { po_number: 'AHG-2026-0188', customer_id: customer, supplier_id: appliances, incoterm_id: fca ?? null, origin_id: altynkol, destination_id: almaty, order_date: d(-12), cargo_ready_date: d(10), required_delivery_date: d(40), owner_id: ops ?? null,
    children: { lines: [{ sku: 'TS-KET-17', description: 'Electric kettle 1.7 l, carton of 12', uom: 'CTN', qty_ordered: 600 }, { sku: 'TS-VAC-900', description: 'Vacuum cleaner 900 W', uom: 'PCS', qty_ordered: 450 }, { sku: 'TS-IRN-22', description: 'Steam iron 2200 W, carton of 8', uom: 'CTN', qty_ordered: 300 }] } });
  if (zenith) {
    await mk('spo_order', { po_number: 'ZT-PO-2702', customer_id: zenith, supplier_id: mill, incoterm_id: fca ?? null, order_date: d(-30), cargo_ready_date: d(-5), required_delivery_date: d(30), owner_id: ops ?? null,
      children: { lines: [{ sku: 'FCM-NE30-CB', description: 'Combed cotton yarn Ne 30/1, cones', uom: 'KG', qty_ordered: 18000 }, { sku: 'FCM-NE40-CB', description: 'Combed cotton yarn Ne 40/1, cones', uom: 'KG', qty_ordered: 6000 }] } });
    const delivered = await ctx.db.one(`SELECT s.id, o.id AS supplier FROM shipment s JOIN organization o ON o.id = s.shipper_id WHERE s.consignee_id = $1 AND s.status = 'Delivered' ORDER BY s.id LIMIT 1`, [zenith]);
    if (delivered) {
      const po = await mk('spo_order', { po_number: 'ZT-PO-2611', customer_id: zenith, supplier_id: delivered.supplier, order_date: d(-90), cargo_ready_date: d(-72), actual_ready_date: d(-72), required_delivery_date: d(-60), owner_id: ops ?? null,
        children: { lines: [{ sku: 'CA-KM-GEAR', description: 'Gear housings for knitting machines, crate', uom: 'CRT', qty_ordered: 12 }, { sku: 'CA-KM-SHAFT', description: 'Drive shafts for knitting machines, crate', uom: 'CRT', qty_ordered: 6 }] } });
      await mk('spo_booking', { order_id: po.id, line_no: 1, shipment_id: delivered.id, qty_booked: 12 });
      const short = await mk('spo_booking', { order_id: po.id, line_no: 2, shipment_id: delivered.id, qty_booked: 6 });
      await updateRecord(ctx, 'spo_booking', short.id, { qty_shipped: 4, qty_delivered: 4, remarks: 'Two crates were not ready at pick-up.' });
    }
  }
});
