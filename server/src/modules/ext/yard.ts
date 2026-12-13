// Yard, storage billing and bonded stock: the warehouse department's additions.
//   services/ext/yard-laydown.ts — laydown yards for project cargo: plots, cargo, moves, equipment, preservation, gate-out
//   services/ext/yard-storage.ts — storage agreements and the billing run that turns stock-days into draft invoices
//   services/ext/yard-bonded.ts  — temporary-storage and bonded stock: entries, releases, limits, ledger, stock-take
import { getRecord, updateRecord } from '../../core/crud.ts';
import { addDemoSeed, addNav, addTones } from '../../core/registry.ts';
import '../../services/ext/yard-laydown.ts';
import '../../services/ext/yard-storage.ts';
import '../../services/ext/yard-bonded.ts';
import { previousMonth } from '../../services/ext/yard-common.ts';

addTones({
  Free: 'green', Reserved: 'blue', Occupied: 'amber', Blocked: 'red', Expected: 'blue', 'In Yard': 'teal', Booked: 'blue',
  Calculated: 'amber', Invoiced: 'green', Ended: 'gray', 'In Storage': 'teal', 'Due Soon': 'amber', 'Past the Limit': 'red',
});

addNav('Warehouse', [
  ['Yard Plot Map', '/board/yard_map', 'yard_plot'],
  ['Yard Items', '/e/yard_item', 'yard_item'],
  ['Equipment Schedule', '/board/yard_schedule', 'yard_booking'],
  ['Preservation Checks', '/e/yard_check', 'yard_check'],
  ['Storage Agreements', '/e/stor_agreement', 'stor_agreement'],
  ['Storage Billing', '/e/stor_run', 'stor_run'],
  ['Bonded Stock Entries', '/e/bond_entry', 'bond_entry'],
  ['Bonded Stock Control', '/board/bond_control', 'bond_entry'],
]);

// ---------------- demo data ----------------
addDemoSeed('yard', async (ctx, { mk, run, idOf, d }) => {
  const one = (sql: string, params: any[] = []) => ctx.db.one(sql, params);
  const usd = await idOf('currency', 'code', 'USD');
  const kz = (await one(`SELECT id FROM country WHERE code = 'KZ'`))?.id ?? null;
  const customer = async (name: string, city: string, address: string) => {
    const found = await one(`SELECT id, is_customer FROM organization WHERE name = $1 ORDER BY id LIMIT 1`, [name]);
    if (found && !found.is_customer) await ctx.db.query(`UPDATE organization SET is_customer = true WHERE id = $1`, [found.id]);
    return found?.id ?? (await mk('organization', { name, city, address, country_id: kz, is_customer: true, currency_id: usd, payment_terms_days: 30 })).id;
  };
  const tengri = await customer('Tengri Mining LLP', 'Almaty', 'Suyunbay Avenue 263'), altyn = await customer('Altyn Dala Logistics', 'Aktau', 'Industrial Zone 4, Building 12');
  const at = (offset: number, hour: number) => { const [y, m, day] = d(offset).split('-').map(Number); return new Date(y, m - 1, day, hour, 0, 0).toISOString(); };

  // ---- the laydown yard ----
  const yard = await mk('yard_site', { code: 'AKT1', name: 'Aktau Laydown Yard', address: 'Industrial Zone 4, Aktau', area_sqm: 5200, gate_contact: 'Gate office, +7 700 000 0144' });
  const plot = async (code: string, row: number, col: number, l: number, w: number, surface: string, cap: number, more: any = {}) =>
    (await mk('yard_plot', { yard_id: yard.id, code, grid_row: row, grid_col: col, length_m: l, width_m: w, surface, bearing_capacity: cap, ...more })).id;
  const a1 = await plot('A1', 1, 1, 20, 12, 'Concrete', 10), a2 = await plot('A2', 1, 2, 20, 12, 'Concrete', 10), a3 = await plot('A3', 1, 3, 15, 10, 'Compacted Gravel', 5);
  const b1 = await plot('B1', 2, 1, 12, 8, 'Concrete', 8, { covered: true }), b2 = await plot('B2', 2, 2, 20, 12, 'Compacted Gravel', 4);
  const b3 = await plot('B3', 2, 3, 15, 10, 'Compacted Soil', 2, { block_reason: 'Drainage repair until spring' });
  await run('yard_plot', b3, 'block');

  const cargo = async (data: any, plotId: number | null, received: number | null) => {
    const item = await mk('yard_item', { yard_id: yard.id, plot_id: plotId, received_date: received == null ? null : d(received), ...data });
    if (received != null) await run('yard_item', item.id, 'receive');
    return item.id as number;
  };
  const transformer = await cargo({ customer_id: tengri, item_type: 'Transformer', description: 'Power transformer 40 MVA, main tank', unit_ref: 'TR-40-001', length_m: 6.2, width_m: 3.1, height_m: 3.9, weight_kg: 48500,
    condition_notes: 'Impact recorder checked on arrival: no event above 2 g.', photos_note: 'Four sides and the nitrogen gauge photographed at the gate.' }, a1, -75);
  await cargo({ customer_id: tengri, item_type: 'Rotating Equipment', description: 'Ball mill pinion shaft assembly, crated', unit_ref: 'BM-PS-07', length_m: 4.8, width_m: 1.6, height_m: 1.5, weight_kg: 9200, needs_cover: true }, b1, -40);
  const pipes = await cargo({ customer_id: altyn, item_type: 'Pipes & Tubulars', description: 'Line pipe 24 in, bundle of 12', unit_ref: 'LP-24-B03', pkgs: 12, length_m: 12.2, width_m: 2.4, height_m: 1.3, weight_kg: 21600 }, a3, -30);
  const steel = await cargo({ customer_id: tengri, item_type: 'Steel Structure', description: 'Conveyor gallery steel, 3 bundles', unit_ref: 'CG-ST-11', pkgs: 3, length_m: 11, width_m: 2.5, height_m: 2.2, weight_kg: 14300 }, b2, -50);
  const panel = await cargo({ customer_id: tengri, item_type: 'Electrical Panel', description: 'Motor control centre MCC-2, crated', unit_ref: 'MCC-2', length_m: 3.6, width_m: 1.2, height_m: 2.4, weight_kg: 3200, needs_cover: true, expected_date: d(3) }, null, null);

  // pipes moved to make room, then the freed plot held for the next Tengri delivery
  const move = await mk('yard_move', { item_id: pipes, to_plot_id: a2, move_date: d(-12), reason: 'Make Room', moved_by: 'Ravi Kumar' });
  await run('yard_move', move.id, 'confirm');
  await updateRecord(ctx, 'yard_plot', a3, { reserved_for_id: tengri, reserved_until: d(20) });

  // the steel left through the gate
  const out = await mk('yard_release', { yard_id: yard.id, customer_id: tengri, release_date: d(-5), release_order_ref: 'TM-RO-2026-118', released_to: 'Altyn Dala Logistics, for site delivery', vehicle_no: '418 ABK 12',
    driver_name: 'Yerlan Sadykov', children: { lines: [{ item_id: steel }] } });
  await run('yard_release', out.id, 'release');

  // a preservation round on the transformer two months ago; the weekly nitrogen reading has fallen due since
  const chk = await mk('yard_check', { item_id: transformer, check_date: d(-61), checked_by: 'Ravi Kumar', photos_note: 'Nitrogen gauge and desiccant indicator photographed.' });
  await updateRecord(ctx, 'yard_check', chk.id, { children: { results: (chk.children.results as any[]).map((r) => ({ ...r, result: 'OK', reading: r.check_type === 'Nitrogen Pressure' ? '0.22 bar' : null })) } });
  await run('yard_check', chk.id, 'complete');

  // ---- equipment and today's schedule ----
  const crane = await mk('yard_equipment', { code: 'CR-01', name: 'Mobile crane 100 t', type: 'Mobile Crane', capacity_t: 100, yard_id: yard.id, inspection_due: d(95) });
  const stacker = await mk('yard_equipment', { code: 'RS-01', name: 'Reach stacker 45 t', type: 'Reach Stacker', capacity_t: 45, yard_id: yard.id, inspection_due: d(40) });
  await mk('yard_equipment', { code: 'FL-01', name: 'Forklift 16 t', type: 'Forklift', capacity_t: 16, yard_id: yard.id, inspection_due: d(150) });
  await mk('yard_booking', { equipment_id: crane.id, start_at: at(0, 8), end_at: at(0, 11), purpose: 'Receiving', item_id: panel, operator: 'Daniyar Akhmetov' });
  await mk('yard_booking', { equipment_id: stacker.id, start_at: at(0, 13), end_at: at(0, 15), purpose: 'Move', item_id: pipes, operator: 'Askar Zhunusov' });

  // ---- storage agreements and billing ----
  const tengriDeal = await mk('stor_agreement', { customer_id: tengri, reference: 'TM/LOG/2026-07', currency_id: usd, valid_from: d(-120), free_days: 7, min_charge: 500,
    children: { rates: [{ applies_to: 'Yard (Open Plot)', basis: 'Per m²', period: 'Per Day', rate: 0.85, handling_in_rate: 4, handling_out_rate: 4 }, { applies_to: 'Yard (Covered Plot)', basis: 'Per m²', period: 'Per Day', rate: 1.6, handling_in_rate: 4, handling_out_rate: 4 }] } });
  await run('stor_agreement', tengriDeal.id, 'activate');
  const zenith = await one(`SELECT id FROM organization WHERE name = 'Zenith Textiles Pvt Ltd'`);
  if (zenith) {
    await ctx.db.query(`UPDATE wh_item SET stor_units_per_pallet = 20 WHERE owner_id = $1 AND stor_units_per_pallet IS NULL`, [zenith.id]);
    const deal = await mk('stor_agreement', { customer_id: zenith.id, reference: 'ZT/WH/2026', valid_from: d(-200), free_days: 3, min_charge: 5000,
      children: { rates: [{ applies_to: 'Warehouse Stock', basis: 'Per Pallet', period: 'Per Day', rate: 35, handling_in_rate: 120, handling_out_rate: 120 }] } });
    await run('stor_agreement', deal.id, 'activate');
  }
  // the month before last is invoiced (a draft invoice waits in Finance); last month is calculated and waits for review
  const [lastFrom, lastTo] = previousMonth(d(0)), [olderFrom, olderTo] = previousMonth(lastFrom);
  const billed = await mk('stor_run', { period_from: olderFrom, period_to: olderTo, customer_id: tengri, invoice_date: olderTo });
  await run('stor_run', billed.id, 'calculate');
  if ((await getRecord(ctx, 'stor_run', billed.id)).children.summary.length) await run('stor_run', billed.id, 'invoice');
  const open = await mk('stor_run', { period_from: lastFrom, period_to: lastTo });
  await run('stor_run', open.id, 'calculate');

  // ---- bonded warehouse with a temporary-storage zone ----
  const bw = await mk('warehouse', { code: 'ALA-BW1', name: 'Almaty Bonded Terminal', type: 'Bonded', address: 'Ryskulov Avenue 103, Almaty', area_sqm: 1800, branch_id: ctx.user.branch_id,
    bond_status: 'Bonded Warehouse', bond_licence_no: 'CW-0412/26', bond_licence_valid_from: d(-300), bond_licence_valid_to: d(430), bond_customs_office: 'Almaty Customs Post — Centre',
    bond_guarantee_amount: 250000, bond_guarantee_currency_id: usd, bond_guarantee_ref: 'BG-2026-0381', bond_guarantee_valid_to: d(200) });
  const rack = await mk('wh_location', { warehouse_id: bw.id, code: 'BW-A-01', zone: 'Bonded racks', type: 'Rack' });
  const cage = await mk('wh_location', { warehouse_id: bw.id, code: 'TS-01', zone: 'Temporary storage cage', type: 'Floor', bond_status: 'Temporary Storage' });
  const entry = async (data: any) => { const e = await mk('bond_entry', { warehouse_id: bw.id, ...data }); await run('bond_entry', e.id, 'receive'); return e.id as number; };
  const nearing = await entry({ location_id: cage.id, customer_id: tengri, doc_type: 'Transit Declaration', doc_no: 'T1-55301/0004127', doc_date: d(-52), date_in: d(-50), permitted_period: 60, period_unit: 'Days',
    children: { lines: [{ description: 'Hydraulic cylinders for excavator', hs_code: '8412210000', pkgs: 6, qty: 24, unit: 'pcs', gross_weight: 4320, customs_value: 86400 }, { description: 'Wear plates, hardened steel', hs_code: '7326909000', pkgs: 9, qty: 180, unit: 'pcs', gross_weight: 7650, customs_value: 30600 }] } });
  await entry({ location_id: cage.id, customer_id: altyn, doc_type: 'Transport Document', doc_no: 'CMR 0418822', doc_date: d(-72), date_in: d(-70), permitted_period: 60, period_unit: 'Days',
    children: { lines: [{ description: 'Drilling mud additives, bagged', hs_code: '3824999300', pkgs: 20, qty: 400, unit: 'bags', gross_weight: 10200, customs_value: 18800 }] } });
  await entry({ location_id: rack.id, customer_id: tengri, doc_type: 'Customs Warehouse Declaration', doc_no: '55301/151026/0003391', doc_date: d(-58), date_in: d(-58),
    children: { lines: [{ description: 'Conveyor belt, steel cord, reels', hs_code: '4010110000', pkgs: 6, qty: 6, unit: 'reels', gross_weight: 27000, customs_value: 141000 }, { description: 'Idler rollers', hs_code: '8431390000', pkgs: 16, qty: 320, unit: 'pcs', gross_weight: 5440, customs_value: 22400 }] } });

  // ten cylinders cleared for import; then a stock-take that found two wear plates short
  const rel = await mk('bond_release', { entry_id: nearing, release_date: d(-20), release_doc_type: 'Import Declaration', release_doc_no: '55301/221126/0019344', release_doc_date: d(-21), released_to: 'Tengri Mining LLP central store', vehicle_no: '702 KZA 02' });
  await updateRecord(ctx, 'bond_release', rel.id, { children: { lines: (rel.children.lines as any[]).map((l) => ({ ...l, qty: l.description.startsWith('Hydraulic') ? 10 : 0 })) } });
  await run('bond_release', rel.id, 'release');
  const count = await mk('bond_count', { warehouse_id: bw.id, count_date: d(-3), counted_by: 'Ravi Kumar', customs_officer: 'Inspector A. Nurlanov' });
  await updateRecord(ctx, 'bond_count', count.id, { children: { lines: (count.children.lines as any[]).map((l) => (l.description.startsWith('Wear plates')
    ? { ...l, counted_qty: 178, remarks: 'Two plates not found at the count; recount ordered' } : { ...l, counted_qty: l.book_qty })) } });
  await run('bond_count', count.id, 'complete');
});
