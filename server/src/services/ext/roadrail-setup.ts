// Road and rail: the starter registers (places, border posts, rail stations, route templates), the control tower,
// the reports, the daily alerts and the demo jobs.
import { getRecord, updateRecord } from '../../core/crud.ts';
import { addDays, n, r2, today } from '../../core/errors.ts';
import type { Ctx } from '../../core/meta.ts';
import { kzBinValid } from '../../core/packs.ts';
import { addBoard, addDaily, addDemoSeed, addEnsure, type BoardTile } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { validContainerNo } from '../../modules/common.ts';
import { notify } from '../notify.ts';
import { P, REPORTS } from '../reports.ts';
import { count, wagonNo } from './roadrail-lib.ts';

// ---------------- starter registers (added once; everything can be changed on screen afterwards) ----------------
// The place codes follow the UN/LOCODE pattern and the station codes the 5/6-digit pattern of the tariff guides.
// They are a starting point: check each against the official lists before it goes onto a waybill.
const PLACES: [code: string, name: string, country: string, type: string][] = [
  ['KZALA', 'Almaty', 'KZ', 'INLAND'], ['KZAST', 'Astana', 'KZ', 'INLAND'], ['KZAAU', 'Aktau Port', 'KZ', 'SEA'], ['KZKUR', 'Kuryk Port', 'KZ', 'SEA'],
  ['KZDOS', 'Dostyk', 'KZ', 'RAIL'], ['KZALT', 'Altynkol', 'KZ', 'RAIL'], ['KZNZH', 'Nur Zholy', 'KZ', 'INLAND'],
  ['CNURC', 'Urumqi', 'CN', 'INLAND'], ['CNKHG', 'Khorgos', 'CN', 'INLAND'], ['CNAKL', 'Alashankou', 'CN', 'RAIL'], ['CNSIA', "Xi'an", 'CN', 'RAIL'], ['CNCDU', 'Chengdu', 'CN', 'RAIL'],
  ['UZTAS', 'Tashkent', 'UZ', 'INLAND'], ['AZBAK', 'Baku (Alat Port)', 'AZ', 'SEA'], ['GEPTI', 'Poti', 'GE', 'SEA'], ['GETBS', 'Tbilisi', 'GE', 'RAIL'], ['ROCND', 'Constanta', 'RO', 'SEA'],
];
const BORDERS: [code: string, name: string, a: string, b: string, type: string, gaugeChange: boolean, usualWait: number, alertAfter: number, hours: string, notes: string][] = [
  ['NZH-KHG', 'Nur Zholy – Khorgos', 'KZ', 'CN', 'Road', false, 18, 36, '24 hours', 'Main road crossing between Kazakhstan and China. Electronic queue booking.'],
  ['ALT-KHG', 'Altynkol – Khorgos', 'KZ', 'CN', 'Rail', true, 24, 48, '24 hours', 'Rail crossing with change of gauge 1435 / 1520 mm at the Khorgos dry port.'],
  ['DOS-ALA', 'Dostyk – Alashankou', 'KZ', 'CN', 'Rail', true, 30, 48, '24 hours', 'Rail crossing with change of gauge 1435 / 1520 mm. Strong winds in winter can stop transhipment.'],
  ['KAI-BUG', 'Kairak – Bugristoye', 'KZ', 'RU', 'Road', false, 6, 24, '24 hours', 'Road crossing to Russia (Kostanay – Chelyabinsk).'],
  ['ZHZ-GKU', 'Zhibek Zholy – Gisht Kuprik', 'KZ', 'UZ', 'Road', false, 8, 24, '24 hours', 'Road crossing to Uzbekistan near Tashkent.'],
  ['SAR-KEL', 'Saryagash – Keles', 'KZ', 'UZ', 'Rail', false, 6, 24, '24 hours', 'Rail crossing to Uzbekistan.'],
  ['KOR-AKZ', 'Kordai – Ak-Zhol', 'KZ', 'KG', 'Road', false, 4, 24, '24 hours', 'Road crossing to Kyrgyzstan (Almaty – Bishkek).'],
  ['TAZ-DAU', 'Tazhen – Daut-Ata', 'KZ', 'UZ', 'Road', false, 6, 24, '24 hours', 'Road crossing to Uzbekistan in the west (Beineu – Nukus).'],
  ['AKT-ALT', 'Aktau / Kuryk – Baku (Alat) Caspian Ferry', 'KZ', 'AZ', 'Sea / Ferry', false, 48, 96, 'By ferry schedule', 'Caspian Sea ferry of the Middle Corridor. Sailings depend on the weather.'],
  ['BKE-GAR', 'Beyuk Kesik – Gardabani', 'AZ', 'GE', 'Rail', false, 8, 24, '24 hours', 'Rail crossing between Azerbaijan and Georgia.'],
  ['SRP-SRP', 'Sarpi – Sarp', 'GE', 'TR', 'Road', false, 6, 24, '24 hours', 'Road crossing between Georgia and Turkey.'],
  ['AKH-KAR', 'Akhalkalaki – Kars', 'GE', 'TR', 'Rail', true, 24, 48, '24 hours', 'Baku – Tbilisi – Kars line: change of gauge 1520 / 1435 mm at Akhalkalaki.'],
  ['BRE-MAL', 'Brest – Malaszewicze', 'BY', 'PL', 'Rail', true, 36, 72, '24 hours', 'Entry to the European Union by rail: change of gauge 1520 / 1435 mm.'],
];
const STATIONS: [code: string, name: string, railway: string, country: string, gauge: string, border: boolean, transhipment: boolean, place: string | null][] = [
  ['700007', 'Almaty-1', 'KZH (27) Kazakhstan', 'KZ', '1520', false, false, 'KZALA'], ['690004', 'Astana (Sorokovaya)', 'KZH (27) Kazakhstan', 'KZ', '1520', false, false, 'KZAST'],
  ['708507', 'Dostyk', 'KZH (27) Kazakhstan', 'KZ', '1520', true, true, 'KZDOS'], ['707709', 'Altynkol', 'KZH (27) Kazakhstan', 'KZ', '1520', true, true, 'KZALT'],
  ['663208', 'Aktau-Port', 'KZH (27) Kazakhstan', 'KZ', '1520', false, false, 'KZAAU'], ['698905', 'Saryagash', 'KZH (27) Kazakhstan', 'KZ', '1520', true, false, null],
  ['42810', 'Alashankou', 'KZD (33) China', 'CN', '1435', true, true, 'CNAKL'], ['42850', 'Khorgos', 'KZD (33) China', 'CN', '1435', true, true, 'CNKHG'],
  ['39270', "Xi'an International Port", 'KZD (33) China', 'CN', '1435', false, false, 'CNSIA'], ['47320', 'Chengdu International Railway Port', 'KZD (33) China', 'CN', '1435', false, false, 'CNCDU'],
  ['722400', 'Tashkent-Tovarny', 'UTI (29) Uzbekistan', 'UZ', '1520', false, false, 'UZTAS'], ['548606', 'Alat', 'AZ (57) Azerbaijan', 'AZ', '1520', false, false, 'AZBAK'],
  ['572207', 'Poti', 'GR (28) Georgia', 'GE', '1520', false, false, 'GEPTI'], ['560008', 'Tbilisi-Uzlovaya', 'GR (28) Georgia', 'GE', '1520', false, false, 'GETBS'],
  ['51025', 'Malaszewicze', 'PKP (51) Poland', 'PL', '1435', true, true, null],
];
export const MIDDLE_CORRIDOR = 'China – Kazakhstan – Caspian – Caucasus – Europe (Middle Corridor)';
export const ROAD_VIA_KHORGOS = 'China – Kazakhstan by Road via Khorgos';
export const RAIL_VIA_DOSTYK = 'China – Kazakhstan by Rail via Dostyk';
const TEMPLATES: [name: string, kind: string, description: string, legs: [transport: string, from: string, to: string, days: number, border: string | null, documents: string][]][] = [
  [MIDDLE_CORRIDOR, 'Multimodal', 'Trans-Caspian route: rail across China and Kazakhstan, the Caspian ferry Aktau / Kuryk – Baku (Alat), rail across Azerbaijan and Georgia, then the Black Sea to Europe.', [
    ['Rail', 'CNSIA', 'KZALT', 6, 'ALT-KHG', 'CIM/SMGS waybill'], ['Rail', 'KZALT', 'KZAAU', 5, null, 'SMGS waybill'], ['Ferry', 'KZAAU', 'AZBAK', 3, 'AKT-ALT', 'Ferry bill of lading'],
    ['Rail', 'AZBAK', 'GEPTI', 3, 'BKE-GAR', 'SMGS waybill'], ['Sea', 'GEPTI', 'ROCND', 4, null, 'Sea waybill'],
  ]],
  [ROAD_VIA_KHORGOS, 'Road', 'Full truck from western China to Almaty through the Nur Zholy – Khorgos road crossing, under CMR and a TIR carnet.', [
    ['Truck', 'CNURC', 'KZNZH', 2, 'NZH-KHG', 'CMR, TIR carnet'], ['Truck', 'KZNZH', 'KZALA', 1, null, 'CMR, TIR carnet'],
  ]],
  [RAIL_VIA_DOSTYK, 'Rail', 'Container train from China to Almaty with the change of gauge at Dostyk – Alashankou.', [
    ['Rail', 'CNCDU', 'CNAKL', 6, null, 'SMGS waybill'], ['Rail', 'CNAKL', 'KZDOS', 1, 'DOS-ALA', 'SMGS waybill'], ['Rail', 'KZDOS', 'KZALA', 3, null, 'SMGS waybill'],
  ]],
];

addEnsure('roadrail registers', async (db: Db) => {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:roadrail', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  const country = new Map<string, number>((await db.query(`SELECT id, code FROM country`)).rows.map((r) => [r.code, r.id]));
  for (const [code, name, cc, type] of PLACES) {
    if (country.has(cc)) await db.query(`INSERT INTO port (code, name, country_id, type, active) SELECT $1, $2, $3, $4, true WHERE NOT EXISTS (SELECT 1 FROM port WHERE code = $1)`, [code, name, country.get(cc), type]);
  }
  const place = new Map<string, number>((await db.query(`SELECT id, code FROM port WHERE code IN (${PLACES.map((_, i) => `$${i + 1}`).join(',')})`, PLACES.map((p) => p[0]))).rows.map((r) => [r.code, r.id]));
  for (const [code, name, a, b, type, gauge, wait, alert, hours, notes] of BORDERS) {
    if (!country.has(a) || !country.has(b)) continue;
    await db.query(`INSERT INTO route_border_post (code, name, country_a_id, country_b_id, type, gauge_change, typical_wait_hours, alert_after_hours, working_hours, notes, active)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true WHERE NOT EXISTS (SELECT 1 FROM route_border_post WHERE code = $1)`, [code, name, country.get(a), country.get(b), type, gauge, wait, alert, hours, notes]);
  }
  const border = new Map<string, number>((await db.query(`SELECT id, code FROM route_border_post`)).rows.map((r) => [r.code, r.id]));
  for (const [code, name, railway, cc, gauge, isBorder, transhipment, at] of STATIONS) {
    if (!country.has(cc)) continue;
    await db.query(`INSERT INTO rail_station (code, name, railway, country_id, gauge, is_border, transhipment, port_id, active)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,true WHERE NOT EXISTS (SELECT 1 FROM rail_station WHERE code = $1)`, [code, name, railway, country.get(cc), gauge, isBorder, transhipment, at ? place.get(at) ?? null : null]);
  }
  for (const [name, kind, description, legs] of TEMPLATES) {
    if (legs.some((l) => !place.has(l[1]) || !place.has(l[2]))) continue;
    const t = await db.one(`INSERT INTO route_template (name, kind, transit_days, description, active) SELECT $1,$2,$3,$4,true WHERE NOT EXISTS (SELECT 1 FROM route_template WHERE name = $1) RETURNING id`,
      [name, kind, legs.reduce((s, l) => s + l[3], 0), description]);
    if (!t) continue;
    for (const [i, [transport, from, to, days, post, documents]] of legs.entries()) {
      await db.query(`INSERT INTO route_template_leg (route_template_id, seq, transport, from_port_id, to_port_id, transit_days, border_post_id, documents) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [t.id, i + 1, transport, place.get(from), place.get(to), days, post ? border.get(post) ?? null : null, documents]);
    }
  }
});

// ---------------- what a user may see ----------------
/** Staff limited to their own branch or legal entity see only those jobs in the figures below. */
const scoped = (ctx: Ctx, alias: string): string => {
  const sc = ctx.user.data_scope;
  if (ctx.system || !sc || sc === 'All') return '';
  return sc === 'Own legal entity' ? ` AND ${alias}.entity_id = ${Number(ctx.user.entity_id) || 0}` : ` AND ${alias}.branch_id = ${Number(ctx.user.branch_id) || 0}`;
};
const LIVE = `('Draft', 'Booked', 'In Transit', 'Arrived')`;
const job = (id: number) => ({ entity: 'shipment', id });

// ---------------- the control tower ----------------
addBoard({
  key: 'roadrail_tower', label: 'Road & Rail Control Tower', module: 'operations',
  description: 'Trucks and wagons at the borders, road permits, TIR carnets, gauge changes and legs running late',
  async run(ctx) {
    const db = ctx.db, t = today(), s = scoped(ctx, 's');
    const waiting = (await db.query(
      `SELECT s.id, s.number, p.name AS post, x.unit_no, x.arrived_at, x.queue_reason, x.status, round((extract(epoch FROM (now() - x.arrived_at)) / 3600)::numeric, 1) AS hours, p.alert_after_hours
       FROM route_crossing x JOIN shipment s ON s.id = x.shipment_id JOIN route_border_post p ON p.id = x.border_post_id
       WHERE x.arrived_at IS NOT NULL AND x.left_at IS NULL AND s.status IN ${LIVE}${s} ORDER BY x.arrived_at LIMIT 50`)).rows;
    const byPost = (await db.query(
      `SELECT p.name, round(avg(x.waiting_hours)::numeric, 1) AS hours, count(*)::int AS crossings
       FROM route_crossing x JOIN shipment s ON s.id = x.shipment_id JOIN route_border_post p ON p.id = x.border_post_id
       WHERE x.waiting_hours IS NOT NULL AND x.left_at >= now() - interval '180 days'${s} GROUP BY p.id, p.name ORDER BY 2 DESC LIMIT 12`)).rows;
    const done = byPost.reduce((sum, r) => sum + r.crossings, 0);
    const average = done ? Math.round((byPost.reduce((sum, r) => sum + n(r.hours) * r.crossings, 0) / done) * 10) / 10 : null;
    const permits = (await db.query(
      `SELECT s.id, s.number, c.name AS customer, s.etd, s.road_permit_state, s.road_permit_note FROM shipment s LEFT JOIN organization c ON c.id = s.customer_id
       WHERE s.road_permit_state IN ('Missing', 'Expired') AND s.status IN ${LIVE}${s} ORDER BY s.etd NULLS LAST, s.id LIMIT 50`)).rows;
    const carnets = await db.one(
      `SELECT (count(*) FILTER (WHERE c.status = 'Open'))::int AS open, (count(*) FILTER (WHERE c.status IN ('Issued', 'Open') AND c.valid_until <= $1))::int AS expiring
       FROM road_tir_carnet c WHERE true${scoped(ctx, 'c')}`, [addDays(t, 30)]);
    const wagons = await db.one(`SELECT count(*)::int AS n FROM rail_wagon w JOIN rail_waybill b ON b.id = w.rail_waybill_id WHERE b.status = 'In Transit'${scoped(ctx, 'b')}`);
    const gauge = (await db.query(
      `SELECT b.id, b.number, coalesce(b.waybill_no, '') AS waybill_no, s.number AS job, p.name AS post, m.planned_date, m.old_wagon_no, m.to_gauge
       FROM rail_transhipment m JOIN rail_waybill b ON b.id = m.rail_waybill_id JOIN route_border_post p ON p.id = m.border_post_id LEFT JOIN shipment s ON s.id = b.shipment_id
       WHERE m.actual_date IS NULL AND b.status IN ('Issued', 'In Transit')${scoped(ctx, 'b')} ORDER BY m.planned_date NULLS LAST, m.id LIMIT 50`)).rows;
    const late = (await db.query(
      `SELECT s.id, s.number, l.seq, l.route_transport, f.name AS from_name, d.name AS to_name, o.name AS carrier, l.eta, ($1::date - l.eta) AS days_late
       FROM shipment_leg l JOIN shipment s ON s.id = l.shipment_id LEFT JOIN port f ON f.id = l.from_port_id LEFT JOIN port d ON d.id = l.to_port_id LEFT JOIN organization o ON o.id = l.route_carrier_id
       WHERE s.route_kind IS NOT NULL AND s.status IN ('Booked', 'In Transit', 'Arrived') AND l.ata IS NULL AND l.eta < $1 AND coalesce(l.route_status, 'Planned') <> 'Cancelled'${s}
       ORDER BY l.eta, s.id LIMIT 50`, [t])).rows;
    const edocs = await db.one(`SELECT count(*)::int AS n FROM road_edoc e WHERE e.status IN ('Issued', 'Signed by Sender', 'Signed by Carrier')${scoped(ctx, 'e')}`);
    const overdue = waiting.filter((w) => n(w.hours) > n(w.alert_after_hours ?? 24)).length;
    const tiles: BoardTile[] = [
      { label: 'Waiting at a Border Now', value: waiting.length, format: 'number', tone: overdue ? 'bad' : waiting.length ? 'warn' : 'good', hint: overdue ? `${overdue} longer than the alert time of the border post` : 'Trucks and wagons that arrived and have not left' },
      { label: 'Average Border Wait (hours)', value: average, format: 'number', hint: `${count(done, 'crossing')} completed in the last 180 days` },
      { label: 'Jobs with a Permit Problem', value: permits.length, format: 'number', tone: permits.length ? 'bad' : 'good', hint: 'A road permit is missing or expired' },
      { label: 'TIR Carnets Open', value: carnets.open, format: 'number', tone: carnets.expiring ? 'warn' : undefined, hint: `${carnets.expiring} not yet returned expire within 30 days`, to: '/e/road_tir_carnet' },
      { label: 'Wagons in Transit', value: wagons.n, format: 'number', to: '/e/rail_waybill' },
      { label: 'Gauge Changes Due', value: gauge.length, format: 'number', tone: gauge.length ? 'warn' : 'good', hint: 'Planned and not yet carried out' },
      { label: 'Legs Running Late', value: late.length, format: 'number', tone: late.length ? 'bad' : 'good', hint: 'Planned arrival has passed' },
      { label: 'eCMR / eTIR Awaiting Signature', value: edocs.n, format: 'number', to: '/e/road_edoc' },
    ];
    return {
      tiles,
      bars: [{ title: 'Average Waiting Time by Border Post', sub: 'Hours from arrival to leaving, last 180 days', format: 'number', rows: byPost.map((r) => ({ label: r.name, value: n(r.hours) })) }],
      tables: [
        { title: 'At the Border Now', empty: 'Nothing is waiting at a border.', columns: [{ key: 'number', label: 'Job' }, { key: 'post', label: 'Border Post' }, { key: 'unit_no', label: 'Truck / Wagon' }, { key: 'arrived', label: 'Arrived' }, { key: 'hours', label: 'Hours So Far', type: 'number' }, { key: 'queue_reason', label: 'Reason' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: waiting.map((w) => ({ ...w, hours: n(w.hours), arrived: new Date(w.arrived_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC', _link: job(w.id) })) },
        { title: 'Road Permit Problems', empty: 'Every job has the road permits it needs.', columns: [{ key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'etd', label: 'Departure', type: 'date' }, { key: 'road_permit_state', label: 'Permits', type: 'status' }, { key: 'road_permit_note', label: 'What Is Wrong' }],
          rows: permits.map((p) => ({ ...p, _link: job(p.id) })) },
        { title: 'Gauge Changes Due', empty: 'No gauge change is waiting.', columns: [{ key: 'number', label: 'Waybill' }, { key: 'waybill_no', label: 'Waybill No.' }, { key: 'job', label: 'Job' }, { key: 'post', label: 'At' }, { key: 'planned_date', label: 'Planned', type: 'date' }, { key: 'old_wagon_no', label: 'From Wagon' }, { key: 'to_gauge', label: 'Onto Gauge (mm)' }],
          rows: gauge.map((g) => ({ ...g, _link: { entity: 'rail_waybill', id: g.id } })) },
        { title: 'Legs Running Late', empty: 'Every leg is on time.', columns: [{ key: 'number', label: 'Job' }, { key: 'seq', label: 'Leg', type: 'int' }, { key: 'route_transport', label: 'Transport' }, { key: 'route', label: 'From – To' }, { key: 'carrier', label: 'Carrier' }, { key: 'eta', label: 'Planned Arrival', type: 'date' }, { key: 'days_late', label: 'Days Late', type: 'int' }],
          rows: late.map((l) => ({ ...l, route: `${l.from_name ?? '?'} – ${l.to_name ?? '?'}`, days_late: n(l.days_late), _link: job(l.id) })) },
      ],
    };
  },
});

// ---------------- reports ----------------
const ago180 = () => addDays(today(), -180), ahead60 = () => addDays(today(), 60);
REPORTS.push(
  {
    key: 'route_border_waiting', label: 'Border Waiting Times', group: 'Operations', module: 'operations', description: 'Crossings and waiting hours at each border post in a period (by planned date, or the day of arrival)', params: [P.from(ago180), P.to(ahead60)],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT p.name AS post, p.type, count(*)::int AS crossings, (count(*) FILTER (WHERE x.arrived_at IS NOT NULL AND x.left_at IS NULL))::int AS waiting_now,
                round(avg(x.waiting_hours)::numeric, 1) AS average_wait, max(x.waiting_hours) AS longest_wait, p.typical_wait_hours AS usual_wait
         FROM route_crossing x JOIN route_border_post p ON p.id = x.border_post_id JOIN shipment s ON s.id = x.shipment_id
         WHERE s.status <> 'Cancelled' AND coalesce(x.planned_date, x.arrived_at::date, s.etd) BETWEEN $1 AND $2${scoped(ctx, 's')}
         GROUP BY p.id, p.name, p.type, p.typical_wait_hours ORDER BY p.name`, [p.from, p.to])).rows;
      return {
        columns: [{ key: 'post', label: 'Border Post' }, { key: 'type', label: 'Type' }, { key: 'crossings', label: 'Crossings', type: 'int' }, { key: 'waiting_now', label: 'Waiting Now', type: 'int' },
          { key: 'average_wait', label: 'Average Wait (hours)', type: 'number' }, { key: 'longest_wait', label: 'Longest Wait (hours)', type: 'number' }, { key: 'usual_wait', label: 'Usual Wait (hours)', type: 'number' }],
        rows, note: 'The average and the longest wait count the crossings already completed (arrival to leaving).',
      };
    },
  },
  {
    key: 'rail_wagon_register', label: 'Wagon Register', group: 'Operations', module: 'operations', description: 'Every wagon on the rail waybills of a period, with its container, seals, weight and gauge change', params: [P.from(ago180), P.to(ahead60)],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT b.number, b.waybill_no, b.status, s.number AS job, w.wagon_no, w.gauge, w.wagon_type, w.container_no, w.seal_no, w.weight_kg, w.wagon_after, d.name AS from_station, a.name AS to_station, b.dispatch_date
         FROM rail_wagon w JOIN rail_waybill b ON b.id = w.rail_waybill_id LEFT JOIN shipment s ON s.id = b.shipment_id
         LEFT JOIN rail_station d ON d.id = b.departure_station_id LEFT JOIN rail_station a ON a.id = b.destination_station_id
         WHERE b.status <> 'Cancelled' AND coalesce(b.dispatch_date, b.waybill_date, b.created_at::date) BETWEEN $1 AND $2${scoped(ctx, 'b')} ORDER BY b.id, w.id`, [p.from, p.to])).rows;
      return {
        columns: [{ key: 'number', label: 'Waybill' }, { key: 'waybill_no', label: 'Waybill No.' }, { key: 'status', label: 'Status' }, { key: 'job', label: 'Job' }, { key: 'wagon_no', label: 'Wagon No.' }, { key: 'gauge', label: 'Gauge (mm)' },
          { key: 'wagon_type', label: 'Type' }, { key: 'container_no', label: 'Container No.' }, { key: 'seal_no', label: 'Seals' }, { key: 'weight_kg', label: 'Cargo Weight (kg)', type: 'number' },
          { key: 'wagon_after', label: 'Wagon After Gauge Change' }, { key: 'from_station', label: 'From Station' }, { key: 'to_station', label: 'To Station' }, { key: 'dispatch_date', label: 'Dispatched', type: 'date' }],
        rows, note: `${count(rows.length, 'wagon')}, ${r2(rows.reduce((t, r) => t + n(r.weight_kg), 0))} kg of cargo.`,
      };
    },
  },
  {
    key: 'route_cost_check', label: 'Route Cost Check', group: 'Operations', module: 'operations', costs: true, description: 'Legs, transit days and the cost agreed for the legs of each job against the cost on the job', params: [P.from(ago180), P.to(ahead60)],
    async run(ctx, p) {
      const rows = (await ctx.db.query(
        `SELECT s.number, c.name AS customer, s.route_kind, s.status, s.route_leg_count, s.route_transit_days, coalesce(s.route_leg_cost, 0) AS leg_cost, coalesce(s.cost_total, 0) AS job_cost,
                coalesce(s.cost_total, 0) - coalesce(s.route_leg_cost, 0) AS difference
         FROM shipment s LEFT JOIN organization c ON c.id = s.customer_id
         WHERE s.route_kind IS NOT NULL AND coalesce(s.route_leg_count, 0) > 0 AND s.status <> 'Cancelled' AND coalesce(s.etd, s.created_at::date) BETWEEN $1 AND $2${scoped(ctx, 's')} ORDER BY s.etd NULLS LAST, s.id`, [p.from, p.to])).rows;
      return {
        columns: [{ key: 'number', label: 'Job' }, { key: 'customer', label: 'Customer' }, { key: 'route_kind', label: 'Inland Transport' }, { key: 'status', label: 'Status' }, { key: 'route_leg_count', label: 'Legs', type: 'int' },
          { key: 'route_transit_days', label: 'Transit Days', type: 'int' }, { key: 'leg_cost', label: 'Leg Cost (Base)', type: 'money' }, { key: 'job_cost', label: 'Job Cost (Base)', type: 'money' }, { key: 'difference', label: 'Job Cost Less Leg Cost', type: 'money' }],
        rows: rows.map((r) => ({ ...r, leg_cost: r2(n(r.leg_cost)), job_cost: r2(n(r.job_cost)), difference: r2(n(r.difference)) })),
        note: 'A difference below zero: a leg cost agreed with a carrier is not on the Charges tab of the job yet.',
      };
    },
  },
);

// ---------------- daily alerts (safe to run again: each alert is given once) ----------------
addDaily('roadrail alerts', async (ctx0) => {
  const ctx: Ctx = { ...ctx0, system: true, quiet: true }, db = ctx.db, t = today();
  await db.query(`UPDATE road_permit SET status = 'Expired', updated_at = now() WHERE status = 'Available' AND valid_to < $1`, [t]);
  await db.query(`UPDATE road_tir_carnet SET status = 'Expired', updated_at = now() WHERE status = 'Issued' AND valid_until < $1`, [t]);
  // a permit that ran out since the job was last saved: work the check out again
  const stale = (await db.query(`SELECT DISTINCT s.id FROM road_job_permit l JOIN shipment s ON s.id = l.shipment_id WHERE s.status IN ${LIVE} AND l.number IS NOT NULL AND l.valid_to < $1 AND l.state = 'In Order'`, [t])).rows;
  for (const s of stale) { try { await updateRecord(ctx, 'shipment', s.id, {}); } catch (e) { console.error(`roadrail alerts: the permit check of job ${s.id} could not be refreshed`, e); } }
  // tell the operations owner once about a missing or expired permit of a job that leaves within a week or is on the road
  const problems = (await db.query(
    `SELECT s.id, s.number, s.operator_id, s.road_permit_state, s.road_permit_note FROM shipment s
     WHERE s.status IN ${LIVE} AND s.road_permit_state IN ('Missing', 'Expired') AND (s.etd IS NULL OR s.etd <= $1)
       AND EXISTS (SELECT 1 FROM road_job_permit l WHERE l.shipment_id = s.id AND l.state IN ('Missing', 'Expired') AND l.alerted_on IS NULL) ORDER BY s.id`, [addDays(t, 7)])).rows;
  for (const s of problems) {
    await notify(ctx, [s.operator_id], { title: `Road permit ${String(s.road_permit_state).toLowerCase()} on job ${s.number}`, body: s.road_permit_note ?? undefined, entity: 'shipment', recordId: s.id });
    await db.query(`UPDATE road_job_permit SET alerted_on = $2 WHERE shipment_id = $1 AND state IN ('Missing', 'Expired') AND alerted_on IS NULL`, [s.id, t]);
  }
  // a truck or wagon held at a border longer than the post allows
  const held = (await db.query(
    `SELECT x.id, s.id AS job_id, s.number, s.operator_id, p.name AS post, coalesce(p.alert_after_hours, 24) AS allow, x.unit_no, round((extract(epoch FROM (now() - x.arrived_at)) / 3600)::numeric, 0) AS hours
     FROM route_crossing x JOIN shipment s ON s.id = x.shipment_id JOIN route_border_post p ON p.id = x.border_post_id
     WHERE s.status IN ${LIVE} AND x.arrived_at IS NOT NULL AND x.left_at IS NULL AND NOT coalesce(x.alerted, false)
       AND x.arrived_at + (coalesce(p.alert_after_hours, 24) * interval '1 hour') < now() ORDER BY x.id`)).rows;
  for (const x of held) {
    await notify(ctx, [x.operator_id], { title: `Job ${x.number} has waited ${n(x.hours)} hours at ${x.post}`, body: `${x.unit_no ? `${x.unit_no} has` : 'The cargo has'} been at the border longer than the ${n(x.allow)} hours usual for this post. Check with the carrier and tell the customer.`, entity: 'shipment', recordId: x.job_id });
    await db.query(`UPDATE route_crossing SET alerted = true WHERE id = $1`, [x.id]);
  }
});

// ---------------- demo data: a road job through Khorgos, a rail job through Dostyk, a Middle Corridor job ----------------
const boxNo = (prefix: string, serial: number): string => { const b = prefix + String(serial).padStart(6, '0'); for (let c = 0; c < 10; c++) if (validContainerNo(b + c)) return b + c; return b + '0'; };
const bin = (first11: string): string | undefined => { for (let c = 0; c < 10; c++) if (kzBinValid(first11 + c)) return first11 + c; return undefined; };

addDemoSeed('roadrail', async (ctx, { mk, run, d }) => {
  const db = ctx.db;
  const find = async (table: string, col: string, val: string): Promise<number | null> => (await db.one(`SELECT id FROM ${table} WHERE ${col} = $1`, [val]))?.id ?? null;
  const [USD, KZ, CN] = [await find('currency', 'code', 'USD'), await find('country', 'code', 'KZ'), await find('country', 'code', 'CN')];
  const place: Record<string, number | null> = {};
  for (const c of ['CNURC', 'KZALA', 'CNCDU', 'CNAKL', 'KZDOS', 'CNSIA', 'ROCND', 'UZTAS']) place[c] = await find('port', 'code', c);
  const post: Record<string, number | null> = {};
  for (const c of ['NZH-KHG', 'DOS-ALA', 'ALT-KHG', 'ZHZ-GKU']) post[c] = await find('route_border_post', 'code', c);
  if (!USD || !KZ || !CN || Object.values(place).some((x) => !x) || Object.values(post).some((x) => !x)) return; // the starter registers are not there: nothing to show
  const operator = (await find('users', 'email', 'ops@navigatorsealand.com')) ?? ctx.user.id;
  const sales = await find('users', 'email', 'sales@navigatorsealand.com');
  const pallets = await find('package_type', 'code', 'PX'), crates = await find('package_type', 'code', 'CR'), hc40 = await find('container_type', 'code', '40HC');
  const charge = async (code: string, description: string, sell: number, vendor: number, cost: number) => ({ charge_code_id: await find('charge_code', 'code', code), description, qty: 1, basis: 'Per Shipment', sell_currency_id: USD, sell_rate: sell, vendor_id: vendor, cost_currency_id: USD, cost_rate: cost });
  const org = async (name: string, city: string, cc: string, flags: Record<string, boolean>, extra: Record<string, any> = {}): Promise<number> => {
    const have = await find('organization', 'name', name);
    if (have) { for (const f of Object.keys(flags)) if (/^is_(customer|vendor|carrier|agent)$/.test(f)) await db.query(`UPDATE organization SET ${f} = true WHERE id = $1 AND NOT coalesce(${f}, false)`, [have]); return have; }
    return (await mk('organization', { name, city, country_id: await find('country', 'code', cc), currency_id: USD, payment_terms_days: 30, sales_person_id: flags.is_customer ? sales : null, ...flags, ...extra })).id;
  };
  const tengri = await org('Tengri Mining LLP', 'Almaty', 'KZ', { is_customer: true }, { address: '42 Ryskulov Avenue', tax_id: bin('08034001245'), phone: '+7 727 555 0118' });
  const zhetysu = await org('Zhetysu Agro Trade LLP', 'Almaty', 'KZ', { is_customer: true }, { address: '15 Suyunbay Avenue', tax_id: bin('12074000931'), phone: '+7 727 555 0164' });
  const danube = await org('Danube Gate Distribution SRL', 'Constanta', 'RO', { is_customer: true }, { address: 'Incinta Port, Gate 5, Building C' });
  const altyn = await org('Altyn Dala Logistics', 'Almaty', 'KZ', { is_vendor: true, is_carrier: true }, { address: '7 Bokeikhanov Street, Zhetysu district', tax_id: bin('15094002277'), phone: '+7 727 555 0190' });
  const steppe = await org('Steppe Rail Forwarding LLP', 'Astana', 'KZ', { is_vendor: true, is_carrier: true }, { address: '21 Kabanbay Batyr Avenue', tax_id: bin('17024003318') });
  const caspian = await org('Caspian Bridge Shipping LLC', 'Baku', 'AZ', { is_vendor: true, is_carrier: true }, { address: 'Alat Port administrative building, office 12' });
  const kolkheti = await org('Kolkheti Rail Cargo LLC', 'Poti', 'GE', { is_vendor: true, is_carrier: true }, { address: '9 Port Street' });
  const tianshan = await org('Xinjiang Tianshan Machinery Co Ltd', 'Urumqi', 'CN', {}, { address: 'No. 88 Toutunhe Industrial Park' });
  const jinsha = await org('Sichuan Jinsha Equipment Co Ltd', 'Chengdu', 'CN', {}, { address: 'No. 16 Qingbaijiang Port Road' });
  const qinling = await org('Shaanxi Qinling Solar Co Ltd', "Xi'an", 'CN', {}, { address: 'No. 3 Gangwu Avenue, International Trade and Logistics Park' });
  const orient = await org('Orient Tools Trading LLC', 'Tashkent', 'UZ', {}, { address: '54 Amir Temur Avenue' });
  const attempt = async (what: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { console.error(`Road & Rail demo data: ${what} was skipped`, e); } };

  // ---- the register: road permits and TIR carnets ----
  let permitChina: any = null;
  await attempt('the road permits', async () => {
    permitChina = await mk('road_permit', { number: 'CN-2026-004518', permit_type: 'Bilateral', country_id: CN, holder_id: altyn, vehicle_plate: '747 ADL 02', valid_from: d(-120), valid_to: d(240), trips_allowed: 1, remarks: 'Single trip to or from China.' });
    await mk('road_permit', { number: 'UZ-2026-020931', permit_type: 'Bilateral', country_id: await find('country', 'code', 'UZ'), holder_id: altyn, valid_from: d(-200), valid_to: d(-10), trips_allowed: 2, remarks: 'Ran out before the second trip was made.' });
    await mk('road_permit', { number: 'ECMT-KZ-2026-0457', permit_type: 'ECMT', holder_id: altyn, vehicle_plate: '903 ADL 02', valid_from: d(-340), valid_to: d(19), trips_allowed: 0, remarks: 'Multilateral permit: any number of trips between member countries.' });
    await mk('road_tir_carnet', { carnet_no: 'XK 88104530', holder_id: altyn, holder_tir_id: 'KAZ/053/2041', association: 'National road carriers association', vouchers: 6, valid_until: d(52), remarks: 'In stock for the next departure.' });
  });

  // ---- 1. road: Urumqi to Almaty through Nur Zholy – Khorgos, under CMR and a TIR carnet ----
  await attempt('the road job through Khorgos', async () => {
    const s = await mk('shipment', {
      mode: 'LAND', direction: 'IMPORT', load_type: 'FTL', service_type: 'Door to Door', route_kind: 'Road', incoterm_id: await find('incoterm', 'code', 'FCA'), customer_id: tengri, shipper_id: tianshan, consignee_id: tengri, operator_id: operator, sales_person_id: sales,
      origin_id: place.CNURC, destination_id: place.KZALA, place_of_receipt: 'Urumqi, China', place_of_delivery: 'Almaty, Kazakhstan', etd: d(-4), eta: d(1), customer_ref: 'TM-PO-2026-118',
      commodity: 'Excavator spare parts', goods_description: '18 pallets hydraulic excavator spare parts: cylinders, pumps and track rollers', marks_numbers: 'TENGRI / ALMATY / 1-18', pkgs: 18, package_type_id: pallets, gross_weight: 14200, volume: 52, cargo_value: 96400, cargo_currency_id: USD,
      road_cmr_no: 'CMR-KZ-0004127', road_cmr_date: d(-4), road_takeover_place: 'No. 88 Toutunhe Industrial Park, Urumqi, China', road_takeover_date: d(-4), road_delivery_place: 'Tengri Mining central warehouse, 42 Ryskulov Avenue, Almaty, Kazakhstan', road_carrier_id: altyn,
      road_sender_instructions: 'Transit under TIR carnet. Customs clearance in Almaty by the consignee. Keep the load dry.', road_documents_attached: 'Commercial invoice TM-2026-118, packing list, certificate of origin',
      children: {
        legs: [{ seq: 1, route_transport: 'Truck', from_port_id: place.CNURC, to_port_id: place.KZALA, etd: d(-4), eta: d(1), atd: d(-4), route_carrier_id: altyn, route_cost: 2350, route_currency_id: USD, route_documents: 'CMR, TIR carnet',
          road_truck_plate: '747 ADL 02', road_trailer_plate: '48 ADA 02', road_driver_name: 'Yerzhan Abenov', road_driver_passport: 'N10457781', road_driver_phone: '+7 701 555 0143' }],
        route_crossings: [{ border_post_id: post['NZH-KHG'], unit_no: '747 ADL 02', planned_date: d(-3), arrived_at: `${d(-3)}T04:30:00Z`, cleared_at: `${d(-2)}T02:00:00Z`, left_at: `${d(-2)}T03:00:00Z`, queue_reason: 'Queue at Border', remarks: 'Electronic queue slot moved by one day' }],
        road_permits: permitChina ? [{ country_id: CN, permit_type: 'Bilateral', permit_id: permitChina.id }] : [],
        charges: [await charge('TRK', 'Road freight Urumqi – Almaty, full truck', 2900, altyn, 2350), await charge('DOC', 'CMR and TIR documents', 80, altyn, 0)],
      },
    });
    await run('shipment', s.id, 'book', { date: d(-6) }); await run('shipment', s.id, 'depart', { date: d(-4) });
    const carnet = await mk('road_tir_carnet', { carnet_no: 'XK 88104522', holder_id: altyn, holder_tir_id: 'KAZ/053/2041', association: 'National road carriers association', vouchers: 6, valid_until: d(45), shipment_id: s.id, vehicle_plate: '747 ADL 02', trailer_plate: '48 ADA 02',
      office_departure: 'Urumqi customs, China', office_destination: 'Almaty customs post "Zhetysu", Kazakhstan', offices_en_route: 'Khorgos customs, China\nNur Zholy customs post, Kazakhstan', seals: 'KZ0457781, KZ0457782' });
    await run('road_tir_carnet', carnet.id, 'open', { date: d(-4) });
    // the electronic consignment note: signed by the sender and the carrier at loading, waiting for the consignee
    const made = await run('shipment', s.id, 'road_ecmr');
    const doc = made.redirect?.id;
    if (!doc) return;
    await run('road_edoc', doc, 'issue');
    await run('road_edoc', doc, 'sign_sender', { name: 'Zhao Minghua', place: 'Urumqi', at: `${d(-4)}T03:10:00Z`, signature: 'SIG-TS-20418' });
    await run('road_edoc', doc, 'sign_carrier', { name: 'Yerzhan Abenov', place: 'Urumqi', at: `${d(-4)}T03:40:00Z`, signature: 'SIG-AD-77102' });
    await db.query(`UPDATE road_edoc SET issued_at = $2 WHERE id = $1`, [doc, `${d(-4)}T02:30:00Z`]);
    await db.query(`UPDATE road_edoc_event SET at = $2 WHERE road_edoc_id = $1 AND status IN ('Draft', 'Issued')`, [doc, `${d(-4)}T02:30:00Z`]);
  });

  // ---- 2. rail: Chengdu to Almaty through Alashankou – Dostyk on an SMGS waybill, with the change of gauge ----
  await attempt('the rail job through Dostyk', async () => {
    const [box1, box2] = [boxNo('NVGU', 771204), boxNo('NVGU', 771211)];
    const s = await mk('shipment', {
      mode: 'LAND', direction: 'IMPORT', load_type: 'FCL', service_type: 'Port to Door', route_kind: 'Rail', incoterm_id: await find('incoterm', 'code', 'CPT'), customer_id: zhetysu, shipper_id: jinsha, consignee_id: zhetysu, operator_id: operator, sales_person_id: sales,
      origin_id: place.CNCDU, destination_id: place.KZALA, place_of_delivery: 'Almaty, Kazakhstan', etd: d(-9), eta: d(3), customer_ref: 'ZAT-2026-077',
      commodity: 'Grain dryers', goods_description: '44 crates grain dryer units, disassembled, with spare parts', pkgs: 44, package_type_id: crates, gross_weight: 39600, volume: 118, cargo_value: 184000, cargo_currency_id: USD,
      children: {
        containers: hc40 ? [{ container_no: box1, container_type_id: hc40, seal_no: 'CN7781203', pkgs: 22, gross_weight: 19800, volume: 59 }, { container_no: box2, container_type_id: hc40, seal_no: 'CN7781204', pkgs: 22, gross_weight: 19800, volume: 59 }] : [],
        legs: [
          { seq: 1, route_transport: 'Rail', from_port_id: place.CNCDU, to_port_id: place.CNAKL, etd: d(-9), eta: d(-3), atd: d(-9), ata: d(-2), route_carrier_id: steppe, route_cost: 2600, route_currency_id: USD, route_documents: 'SMGS waybill' },
          { seq: 2, route_transport: 'Rail', from_port_id: place.CNAKL, to_port_id: place.KZDOS, etd: d(-2), eta: d(-1), atd: d(-2), ata: d(-1), route_carrier_id: steppe, route_cost: 450, route_currency_id: USD, route_documents: 'SMGS waybill' },
          { seq: 3, route_transport: 'Rail', from_port_id: place.KZDOS, to_port_id: place.KZALA, etd: d(0), eta: d(3), route_carrier_id: steppe, route_cost: 1900, route_currency_id: USD, route_documents: 'SMGS waybill' },
        ],
        route_crossings: [{ border_post_id: post['DOS-ALA'], unit_no: '5261781', planned_date: d(-1), arrived_at: new Date(Date.now() - 30 * 3_600_000).toISOString(), queue_reason: 'Wagon Shortage', remarks: 'One container moved; the second waits for a 1520 mm platform' }],
        charges: [await charge('OFR', 'Rail freight Chengdu – Almaty, 2 x 40HC', 6400, steppe, 4950), await charge('DOC', 'SMGS waybill and transit declaration', 120, steppe, 60)],
      },
    });
    await run('shipment', s.id, 'book', { date: d(-12) }); await run('shipment', s.id, 'depart', { date: d(-9) });
    const [from, to] = [await find('rail_station', 'code', '47320'), await find('rail_station', 'code', '700007')];
    if (!from || !to) return;
    const w = await mk('rail_waybill', {
      waybill_type: 'SMGS', waybill_no: '27184305', waybill_date: d(-9), shipment_id: s.id, consignment_kind: 'Container', sender_id: jinsha, sender_code: '4471', receiver_id: zhetysu, receiver_code: '8820', departure_station_id: from, destination_station_id: to,
      border_stations: 'Alashankou (exp.) / Dostyk (imp.)', cargo_name: 'Grain dryer units, disassembled, with spare parts', gng_code: '84193100', etsng_code: '351118', pkgs: 44, packing: 'Crates',
      sender_statements: 'Containers loaded and sealed by the sender. Transit through Kazakhstan paid by the forwarder named below.', documents_attached: 'Commercial invoice, packing list, certificate of origin, export declaration',
      carriers: 'China Railway: Chengdu – Alashankou\nKazakhstan railway: Dostyk – Almaty-1', dispatch_date: d(-9), expected_arrival: d(3),
      children: {
        wagons: [{ wagon_no: '5261774', gauge: '1435', wagon_type: 'Platform (Flat)', container_no: box1, seal_no: 'CN7781203', weight_kg: 19800, tare_kg: 3900, capacity_t: 70, axles: 4 },
          { wagon_no: '5261781', gauge: '1435', wagon_type: 'Platform (Flat)', container_no: box2, seal_no: 'CN7781204', weight_kg: 19800, tare_kg: 3900, capacity_t: 70, axles: 4 }],
        transhipments: [{ border_post_id: post['DOS-ALA'], to_gauge: '1520', planned_date: d(-1), actual_date: d(0), old_wagon_no: '5261774', new_wagon_no: wagonNo('9451236'), remarks: 'Moved by gantry crane' },
          { border_post_id: post['DOS-ALA'], to_gauge: '1520', planned_date: d(-1), old_wagon_no: '5261781', remarks: 'Waiting for a platform' }],
        payers: [{ railway: 'KZD (33) China', payer_name: 'Sichuan Jinsha Equipment Co Ltd', payer_code: '4471' }, { railway: 'KZH (27) Kazakhstan', payer_name: 'Steppe Rail Forwarding LLP', payer_code: '8803517' }],
      },
    });
    await run('rail_waybill', w.id, 'issue'); await run('rail_waybill', w.id, 'depart', { date: d(-9) });
  });

  // ---- 3. Middle Corridor: Xi'an to Constanta by rail, the Caspian ferry, rail again and the Black Sea ----
  await attempt('the Middle Corridor job', async () => {
    const template = await find('route_template', 'name', MIDDLE_CORRIDOR);
    if (!template) return;
    const s = await mk('shipment', {
      mode: 'LAND', direction: 'CROSS-TRADE', load_type: 'FCL', service_type: 'Door to Port', route_kind: 'Multimodal', route_template_id: template, incoterm_id: await find('incoterm', 'code', 'CIF'), customer_id: danube, shipper_id: qinling, consignee_id: danube, notify_id: danube,
      operator_id: operator, sales_person_id: sales, origin_id: place.CNSIA, destination_id: place.ROCND, place_of_receipt: "Xi'an, China", place_of_delivery: 'Constanta, Romania', etd: d(-13), customer_ref: 'DGD-SOLAR-0612',
      commodity: 'Solar inverters', goods_description: '1,120 cartons solar inverters and mounting kits on 56 pallets', pkgs: 56, package_type_id: pallets, gross_weight: 31400, volume: 124, cargo_value: 412000, cargo_currency_id: USD, hbl_no: 'FBL-NSL-2600057', bl_date: d(-13), bl_place: 'Almaty',
      children: {
        containers: hc40 ? [{ container_no: boxNo('NVGU', 482615), container_type_id: hc40, seal_no: 'XA5512907', pkgs: 28, gross_weight: 15700, volume: 62 }, { container_no: boxNo('NVGU', 482622), container_type_id: hc40, seal_no: 'XA5512908', pkgs: 28, gross_weight: 15700, volume: 62 }] : [],
        charges: [await charge('OFR', "Through freight Xi'an – Constanta, 2 x 40HC", 16500, steppe, 8600), await charge('OFR', 'Caspian ferry Aktau – Baku (Alat)', 0, caspian, 3000)],
      },
    });
    await run('shipment', s.id, 'route_apply');
    const now = await getRecord(ctx, 'shipment', s.id);
    const legs: any[] = [...now.children.legs].sort((a, b) => n(a.seq) - n(b.seq));
    const set: Record<number, any> = {
      1: { route_carrier_id: steppe, route_cost: 6200, route_currency_id: USD, atd: d(-13), ata: d(-7) }, 2: { route_carrier_id: steppe, route_cost: 2400, route_currency_id: USD, atd: d(-7) },
      3: { route_carrier_id: caspian, route_cost: 3000, route_currency_id: USD, vessel_name: 'Ferry "Kaspiy Zhuldyzy"' }, 4: { route_carrier_id: kolkheti, route_cost: 1800, route_currency_id: USD },
    };
    await updateRecord(ctx, 'shipment', s.id, { children: {
      legs: legs.map((l) => ({ id: l.id, ...(set[l.seq] ?? {}) })),
      route_crossings: (now.children.route_crossings as any[]).map((x) => (x.border_post_id === post['ALT-KHG'] ? { id: x.id, unit_no: '5310927', arrived_at: `${d(-8)}T09:00:00Z`, cleared_at: `${d(-7)}T06:00:00Z`, left_at: `${d(-7)}T15:00:00Z`, queue_reason: 'Transhipment Delay' } : { id: x.id })),
    } });
    await run('shipment', s.id, 'book', { date: d(-15) }); await run('shipment', s.id, 'depart', { date: d(-13) });
    await run('shipment', s.id, 'route_orders');
    const orders = (await db.query(`SELECT id, leg_seq FROM route_carrier_order WHERE shipment_id = $1 ORDER BY leg_seq`, [s.id])).rows;
    for (const o of orders) { if (o.leg_seq <= 2) await run('route_carrier_order', o.id, 'confirm'); else if (o.leg_seq === 3) await run('route_carrier_order', o.id, 'send'); }
  });

  // ---- 4. a road export that is about to leave without its permit ----
  await attempt('the road job to Tashkent', async () => {
    const s = await mk('shipment', {
      mode: 'LAND', direction: 'EXPORT', load_type: 'LTL', service_type: 'Door to Door', route_kind: 'Road', incoterm_id: await find('incoterm', 'code', 'DAP'), customer_id: tengri, shipper_id: tengri, consignee_id: orient, operator_id: operator, sales_person_id: sales,
      origin_id: place.KZALA, destination_id: place.UZTAS, place_of_receipt: 'Almaty, Kazakhstan', place_of_delivery: 'Tashkent, Uzbekistan', etd: d(3), eta: d(5), commodity: 'Drill bits and core boxes', goods_description: '9 pallets drill bits, core boxes and sampling tools',
      pkgs: 9, package_type_id: pallets, gross_weight: 4300, volume: 14, road_carrier_id: altyn, road_takeover_place: 'Tengri Mining central warehouse, 42 Ryskulov Avenue, Almaty, Kazakhstan', road_delivery_place: '54 Amir Temur Avenue, Tashkent, Uzbekistan',
      children: {
        legs: [{ seq: 1, route_transport: 'Truck', from_port_id: place.KZALA, to_port_id: place.UZTAS, etd: d(3), eta: d(5), route_carrier_id: altyn, route_cost: 1150, route_currency_id: USD, route_documents: 'CMR', road_truck_plate: '903 ADL 02' }],
        route_crossings: [{ border_post_id: post['ZHZ-GKU'], unit_no: '903 ADL 02', planned_date: d(4) }],
        charges: [await charge('TRK', 'Road freight Almaty – Tashkent, part load', 1480, altyn, 1150)],
      },
    });
    await run('shipment', s.id, 'book', { date: d(-1) });
    await run('shipment', s.id, 'road_permits');
  });
});
