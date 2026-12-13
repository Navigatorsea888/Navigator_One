// Project cargo (project file, packing list, route survey, transport configuration against the road limits of the
// country, permits and escorts, lift plan, method statement, lashing certificate), dangerous goods (UN register,
// declarations with their checks, ADR / IMDG / IATA documents) and cargo insurance (certificates, claims, time-bars).
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, api, makeApp, ref, type Api } from './helpers.ts'; // first: it loads every module
import { SYSTEM_USER } from '../src/core/auth.ts';
import { addDays, today } from '../src/core/errors.ts';
import { packPart } from '../src/core/packs.ts';
import { runDailyJobs } from '../src/core/registry.ts';
import type { Db } from '../src/db/adapter.ts';
import { date } from '../src/print/documents.ts';
import { lashingCalc, liftCalc, limitCheck, readPackingCsv, transportCalc } from '../src/services/ext/projects-cargo.ts';
import { segregation } from '../src/services/ext/projects-dg.ts';
import { alertStage } from '../src/services/ext/projects-insurance.ts';

let app: FastifyInstance, db: Db, a: Api, ops: Api, sales: Api, hr: Api;
let zenith: number, nsa: number, jea: number, KZ: number, USD: number, opsId: number, adminId: number;
const t = today();
const d = (offset: number) => addDays(t, offset);
const get = async (who: Api, entity: string, id: number) => (await who.get(`/api/e/${entity}/${id}`)).body;
const daily = () => runDailyJobs({ db, user: SYSTEM_USER, system: true });
const titles = async (who: Api, about: string) => ((await who.get('/api/notifications')).body.items as any[]).map((x) => x.title).filter((x) => x.includes(about));
/** a job of the test customer */
const job = (extra: any = {}) => a.create('shipment', { mode: 'SEA', direction: 'EXPORT', customer_id: zenith, origin_id: nsa, destination_id: jea, commodity: 'Mill parts', ...extra });
/** a project cargo job with its project file */
async function project(extra: any = {}) {
  const s = await job({ cargo_type: 'Project Cargo', ...extra });
  const file = await a.create('proj_file', { shipment_id: s.id });
  return { s, file };
}
const modular = () => a.create('proj_trailer_type', { name: `Modular trailer, 10 axle lines (${Math.random().toString(36).slice(2, 8)})`, kind: 'Modular Hydraulic Trailer', axle_lines: 10, tare_t: 30, axle_spacing_m: 1.5, permitted_per_line_t: 18, deck_length_m: 15, deck_width_m: 3, deck_height_m: 1.2, tractor_weight_t: 12, tractor_length_m: 6 });
const transformer = { description: 'Power transformer 95 t', cargo_weight_t: 95, extras_t: 1.5, cargo_length_m: 14, cargo_width_m: 4.2, cargo_height_m: 3.9 };

beforeAll(async () => {
  ({ app, db } = await makeApp({ demo: true }));
  a = await api(app, ADMIN); ops = await api(app, 'ops@navigatorsealand.com'); sales = await api(app, 'sales@navigatorsealand.com'); hr = await api(app, 'hr@navigatorsealand.com');
  zenith = await ref(db, 'organization', 'name', 'Zenith Textiles Pvt Ltd'); nsa = await ref(db, 'port', 'code', 'INNSA'); jea = await ref(db, 'port', 'code', 'AEJEA');
  KZ = await ref(db, 'country', 'code', 'KZ'); USD = await ref(db, 'currency', 'code', 'USD');
  opsId = await ref(db, 'users', 'email', 'ops@navigatorsealand.com'); adminId = await ref(db, 'users', 'email', ADMIN);
});
afterAll(async () => { await app.close(); await db.close(); });

describe('demo data, menu and boards', () => {
  it('shows the demo project on the Project Board and the demo claims on the Claims Board', async () => {
    const tile = (board: any, label: string) => board.tiles.find((x: any) => x.label === label);
    const pb = (await ops.get('/api/boards/proj_board')).body;
    expect(pb.tiles.map((x: any) => [x.label, x.value])).toEqual([['Projects in Hand', 1], ['Permits Not Yet Issued', 1], ['Permits Running Out', 0], ['Escorts Due', 2], ['Lifts Planned', 1], ['Method Statements Awaiting Approval', 1], ['Road Limits by Country', 5]]);
    expect(tile(pb, 'Lifts Planned').hint).toBe('1 critical (above the warning level)');
    expect(tile(pb, 'Road Limits by Country').hint).toBe('5 not yet checked against current rules');
    const inHand = pb.tables.find((x: any) => x.title === 'Projects in Hand').rows[0];
    expect(inHand).toMatchObject({ title: 'Mining machinery for Tengri Mining LLP, Zhezkazgan', permits_open: 1, escorts_due: 2, lifts_planned: 1, statements_waiting: 1, _link: { entity: 'proj_file' } });
    expect(pb.tables.find((x: any) => x.title === 'Lifts Planned').rows[0]).toMatchObject({ lift_weight_t: 21.89, utilisation_pct: 84.19, critical: 'Yes', status: 'Planned' });

    const cb = (await ops.get('/api/boards/ins_claims')).body;
    expect(tile(cb, 'Open Claims').value).toBe(2);
    expect(tile(cb, 'Time-Bar Within 30 Days')).toMatchObject({ value: 1, tone: 'warn' });
    expect(tile(cb, 'Time-Bar Passed')).toMatchObject({ value: 0, tone: 'good' });
    expect(tile(cb, 'Awaiting Documents')).toMatchObject({ value: 1, hint: '5 documents missing' });
    expect(tile(cb, 'Policies and Open Covers in Force').value).toBe(1);
    expect(tile(cb, 'Jobs to Insure').value).toBe(0);
    const soonest = cb.tables.find((x: any) => x.title === 'Open Claims and Time-Bars').rows[0];
    expect(soonest).toMatchObject({ against: 'Carrier', cause: 'Damage', amount_claimed: 185000, status: 'Notified', time_bar_date: d(23), days_left: 23 });

    // the certificate of the demo: CIF 61,500 plus 10 % at 0.4 %, and the premium on the job
    const cert = (await a.get('/api/e/ins_certificate')).body.rows[0];
    expect(cert).toMatchObject({ status: 'Issued', cif_value: 61500, insured_value: 67650, premium: 270.6, sell_premium: 300, charged: true, conditions: 'ICC (A)', policy_no: 'OC-2026-00417' });
    const charge = (await get(a, 'shipment', cert.shipment_id)).children.charges.find((c: any) => c.id === cert.charge_id);
    expect(charge).toMatchObject({ description: `Cargo insurance premium, certificate ${cert.number}`, sell_rate: 300, cost_rate: 270.6, qty: 1 });
  });

  it('prints every document of the demo records', async () => {
    const first = async (e: string) => (await a.get(`/api/e/${e}?size=1&sort=id:asc`)).body.rows[0].id;
    const docs: [string, string, string][] = [
      ['proj_file', 'packing_list', 'TENGRI MINING / ZHEZKAZGAN / 1 OF 4'], ['proj_survey', 'route_survey', 'Altyn Dala Logistics LLP'], ['proj_transport_config', 'transport_config', 'Permit Required'],
      ['proj_lift_plan', 'lift_plan', 'CRITICAL LIFT'], ['proj_method_statement', 'method_statement', 'Trailer braked and chocked'], ['proj_lashing', 'lashing_certificate', '13 mm grade 8 chain with load binder'],
      ['dg_declaration', 'iata', 'HYDROGEN PEROXIDE, AQUEOUS SOLUTION'], ['ins_certificate', 'certificate', 'Saryarka Insurance JSC'],
    ];
    for (const [e, doc, text] of docs) {
      const r = await a.get(`/api/print/${e}/${doc}/${await first(e)}`);
      expect(r.status, `${e}/${doc}`).toBe(200);
      expect(r.text, `${e}/${doc}`).toContain('Navigator Sea Land');
      expect(r.text, `${e}/${doc}`).toContain(text);
      for (const junk of ['undefined', '[object Object]', 'NaN']) expect(r.text, `${e}/${doc}`).not.toContain(junk);
    }
    expect((await hr.get(`/api/print/ins_certificate/certificate/${await first('ins_certificate')}`)).status).toBe(403);
    expect((await a.get(`/api/print/proj_file/nope/${await first('proj_file')}`)).status).toBe(404);
  });

  it('adds its menu entries, and keeps people without access to operations out', async () => {
    const nav = (await ops.get('/api/auth/me')).body.nav;
    const items = (group: string) => nav.find((g: any) => g.label === group).items.map((i: any) => i.label);
    expect(items('Operations')).toEqual(expect.arrayContaining(['Project Files', 'Project Board', 'Dangerous Goods', 'Cargo Insurance', 'Cargo Claims', 'Claims Board']));
    expect(items('Masters')).toEqual(expect.arrayContaining(['UN Numbers', 'Trailer Types']));
    const hrNav = JSON.stringify((await hr.get('/api/auth/me')).body.nav);
    for (const label of ['Project Files', 'Project Board', 'Claims Board', 'UN Numbers']) expect(hrNav).not.toContain(label);
    expect((await hr.get('/api/boards/proj_board')).status).toBe(403);
    expect((await hr.get('/api/e/ins_claim')).status).toBe(403);
    expect((await hr.get('/api/reports/ins_claims_register')).status).toBe(403);
    // sales may look (read access to operations) but not change
    expect((await sales.get('/api/e/proj_file')).body.total).toBe(1);
    const s = await job();
    const refused = await sales.post('/api/e/proj_file', { shipment_id: s.id });
    expect(refused.status).toBe(403);
    expect((await sales.post(`/api/e/shipment/${s.id}/action/ins_insure`)).status).toBe(403);
  });

  it('runs its reports', async () => {
    const permits = (await a.get('/api/reports/proj_permits_register')).body;
    expect(permits.note).toBe('2 permits and 2 escort bookings.');
    expect(permits.rows.map((r: any) => [r.kind, r.status]).sort()).toEqual([['Escort', 'Confirmed'], ['Escort', 'Requested'], ['Permit', 'Applied'], ['Permit', 'Issued']]);
    expect((await a.get('/api/reports/proj_permits_register?open_only=Yes')).body.rows.map((r: any) => r.status).sort()).toEqual(['Applied', 'Confirmed', 'Requested']);
    const dg = (await a.get('/api/reports/dg_register')).body.rows;
    expect(dg.map((r: any) => [r.un_no, r.hazard_class, r.packing_group, r.total_qty, r.unit])).toEqual([['UN1170', '3', 'II', 4, 'L'], ['UN2014', '5.1', 'II', 2, 'L']]);
    expect((await a.get('/api/reports/dg_register?mode=Sea')).body.rows).toHaveLength(0);
    const claims = (await a.get('/api/reports/ins_claims_register')).body;
    expect(claims.note).toBe('2 open claims; 1 with a time-bar within 30 days or already passed. Amounts are in the currency of each claim.');
    expect(claims.rows[0]).toMatchObject({ status: 'Notified', docs_missing: 5, days_left: 23 });
    const premiums = (await a.get('/api/reports/ins_premium_register')).body.rows;
    expect(premiums).toHaveLength(1);
    expect(premiums[0]).toMatchObject({ insurer: 'Saryarka Insurance JSC', currency: 'USD', cif_value: 61500, uplift_pct: 10, insured_value: 67650, rate_pct: 0.4, premium: 270.6, on_job: 'Yes' });
  });
});

describe('project file and packing list', () => {
  it('opens one project file per job and adds up the packing list', async () => {
    const s = await job({ cargo_type: 'Project Cargo', commodity: 'Ball mill shell' });
    const opened = await a.action('shipment', s.id, 'proj_open_file');
    expect(opened.redirect.entity).toBe('proj_file');
    const file = await get(a, 'proj_file', opened.redirect.id);
    expect(opened.message).toBe(`Project file ${file.number} opened for job ${s.number}`);
    expect(file).toMatchObject({ status: 'Planning', title: 'Ball mill shell', customer_id: zenith, shipment_id: s.id });
    expect((await a.action('shipment', s.id, 'proj_open_file')).redirect.id).toBe(file.id); // the second time it only opens it
    const twice = await a.post('/api/e/proj_file', { shipment_id: s.id });
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe(`Job ${s.number} already has project file ${file.number}`);

    const packs = [
      { package_no: 'A', description: 'Gear unit', length_cm: 400, width_cm: 200, height_cm: 150, gross_kg: 5000, net_kg: 4500, cog_x_cm: 190, cog_y_cm: 100, cog_z_cm: 70, lifting_points: '4 lugs', stackable: true, marks: 'TM/1' },
      { package_no: 'B', description: 'Mill shell', length_cm: 1200, width_cm: 300, height_cm: 350, gross_kg: 42000, net_kg: 41000 },
    ];
    const saved = (await a.put(`/api/e/proj_file/${file.id}`, { children: { packages: packs } })).body;
    expect(saved).toMatchObject({ pkg_count: 2, total_gross_kg: 47000, total_net_kg: 45500, total_volume_cbm: 138, heaviest_kg: 42000, longest_cm: 1200, widest_cm: 300, highest_cm: 350 });
    expect(saved.children.packages.map((p: any) => p.volume_cbm)).toEqual([12, 126]);

    const bad = async (rows: any[]) => (await a.put(`/api/e/proj_file/${file.id}`, { children: { packages: rows } })).body.error;
    expect(await bad([packs[0], { ...packs[1], package_no: 'a' }])).toBe('Packages line 2: package no. a is entered twice');
    expect(await bad([{ ...packs[0], net_kg: 6000 }])).toBe('Packages line 1: the net weight (6,000.00 kg) is more than the gross weight (5,000.00 kg)');
    expect(await bad([{ ...packs[0], cog_x_cm: 450 }])).toBe('Packages line 1: the centre of gravity (450 cm) lies outside the length of the package (400 cm)');
    expect((await a.put(`/api/e/proj_file/${file.id}`, { load_plan_url: 'see the drawing' })).body.error).toBe('Load Plan Link: enter a web address (https://…) or the path of the shared file');
    expect((await a.put(`/api/e/proj_file/${file.id}`, { load_plan_url: 'https://plans.example/p/77', load_plan_ref: 'LP-77 rev. A' })).status).toBe(200);
    expect((await a.put(`/api/e/proj_file/${file.id}`, { planned_start: d(10), planned_end: d(5) })).body.error).toBe('The planned end cannot be before the planned start');
  });

  it('imports a packing list from CSV, prints it and exports the load plan files', async () => {
    const { s, file } = await project();
    const csv = 'Package No;Description;Length (mm);Width (mm);Height (mm);Gross Weight (t);Net Weight (kg);Stackable;Marks;Colour\n'
      + 'P-1;Transformer;6500;2800;3100;62,5;61000;No;TM/1;grey\nP-2;"Accessories; crated";2000;1500;1200;1,2;1000;Yes;TM/2;brown\n';
    const first = await a.post(`/api/projects/files/${file.id}/packing-list`, { csv });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ added: 2, updated: 0, total: 2, ignored: ['Colour'] });
    expect(first.body.message).toBe('2 packages imported: 2 added, 0 updated. The packing list now has 2 packages. Columns not used: Colour.');
    let f = await get(a, 'proj_file', file.id);
    expect(f.children.packages[0]).toMatchObject({ package_no: 'P-1', description: 'Transformer', length_cm: 650, width_cm: 280, height_cm: 310, gross_kg: 62500, net_kg: 61000, volume_cbm: 56.42, stackable: false, marks: 'TM/1' });
    expect(f.children.packages[1]).toMatchObject({ description: 'Accessories; crated', gross_kg: 1200, stackable: true });

    // the same through the form: paste, save, import. A package no. already on the list is updated.
    await a.put(`/api/e/proj_file/${file.id}`, { packing_csv: 'Package No,Gross Weight (kg)\nP-2,1300\nP-3,800\n' });
    expect((await a.action('proj_file', file.id, 'import_packages')).message).toBe('2 packages imported: 1 added, 1 updated. The packing list now has 3 packages.');
    f = await get(a, 'proj_file', file.id);
    expect(f).toMatchObject({ packing_csv: null, pkg_count: 3, total_gross_kg: 64600, total_volume_cbm: 60.02, heaviest_kg: 62500 });
    expect(f.children.packages[1]).toMatchObject({ package_no: 'P-2', gross_kg: 1300, description: 'Accessories; crated' });

    const refuse = async (text: string) => (await a.post(`/api/projects/files/${file.id}/packing-list`, { csv: text })).body.error;
    expect(await refuse('Description,Weight\nCrate,100')).toBe('The packing list needs a "Package No" column');
    expect(await refuse('Package No,Gross Weight (kg)\nP-9,heavy')).toBe('Row 2, Gross Weight (kg): "heavy" is not a number');
    expect(await refuse('Package No,Stackable\nP-9,perhaps')).toBe('Row 2, Stackable: write Yes or No');
    expect(await refuse('Package No\n')).toBe('The packing list needs a heading row and at least one package');
    expect(await refuse('')).toBe('Paste the packing list first (the rows of a CSV file, with a heading row)');
    expect((await sales.post(`/api/projects/files/${file.id}/packing-list`, { csv })).status).toBe(403);
    expect((await (await api(app)).get('/api/projects/packing-list-template')).status).toBe(401); // not signed in
    expect((await (await api(app)).post(`/api/projects/files/${file.id}/packing-list`, { csv })).status).toBe(401);
    expect((await a.get('/api/projects/packing-list-template')).text).toMatch(/^Package No,Description,Length \(cm\),Width \(cm\),Height \(cm\),Gross Weight \(kg\)/);
    // decimal commas or points: taken from the figures of the file; where a weight could be read two ways, the import asks
    expect(readPackingCsv('Pkg\tL (m)\tWeight\n7\t2.5\t1,250').rows).toEqual([{ package_no: '7', length_cm: 250, gross_kg: 1250 }]);
    expect(readPackingCsv('Pkg;L (m);Weight (t)\n7;2,5;1.250,5').rows).toEqual([{ package_no: '7', length_cm: 250, gross_kg: 1250500 }]);
    expect(readPackingCsv('Pkg,Weight\n7,"1,250"').rows).toEqual([{ package_no: '7', gross_kg: 1250 }]);
    expect(await refuse('Package No;Gross Weight (kg)\nP-9;1,250')).toBe('Row 2, Gross Weight (kg): "1,250" can be read as 1250 or as 1.250. Write the number without a thousands separator.');

    const out = await a.get(`/api/export/proj_file/loadplan_csv/${file.id}`);
    expect(out.status).toBe(200);
    expect(out.headers['content-disposition']).toBe(`attachment; filename="loadplan_${file.number}.csv"`);
    const lines = out.text.trim().split('\r\n');
    expect(lines[0]).toBe('ItemID,Description,Length_mm,Width_mm,Height_mm,Weight_kg,NetWeight_kg,Quantity,Stackable,CoG_X_mm,CoG_Y_mm,CoG_Z_mm,LiftingPoints,Marks');
    expect(lines[1]).toBe('P-1,Transformer,6500,2800,3100,62500,61000,1,0,,,,,TM/1');
    expect(lines[2]).toBe('P-2,"Accessories; crated",2000,1500,1200,1300,1000,1,1,,,,,TM/2');
    const json = JSON.parse((await a.get(`/api/export/proj_file/loadplan_json/${file.id}`)).text);
    expect(json).toMatchObject({ format: 'loadplan-items', units: { length: 'mm', weight: 'kg' }, project_file: file.number, totals: { items: 3, weight_kg: 64600, volume_m3: 60.02 } });
    expect(json.items[0]).toMatchObject({ item_id: 'P-1', length_mm: 6500, weight_kg: 62500, stackable: false, quantity: 1 });

    const page = await a.get(`/api/print/proj_file/packing_list/${file.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Packing List', 'P-1', 'Transformer', '62,500', '64,600', '3 pkgs']) expect(page.text).toContain(text);
    expect(page.text).not.toContain('undefined');

    expect((await a.action('proj_file', file.id, 'update_job')).message).toBe(`Job ${s.number} now shows 3 packages, 64,600 kg and 60.020 CBM`);
    expect(await get(a, 'shipment', s.id)).toMatchObject({ pkgs: 3, gross_weight: 64600, volume: 60.02, heaviest_piece_kg: 62500, longest_piece_m: 6.5 });
  });
});

describe('route survey and transport configuration', () => {
  it('keeps the tightest figures of a route survey and completes it only when it is whole', async () => {
    const { file } = await project();
    const survey = await a.create('proj_survey', { proj_file_id: file.id, route_from: 'Aktau Sea Port', route_to: 'Zhezkazgan', children: { segments: [
      { seq: 2, from_point: 'Beyneu', to_point: 'Zhezkazgan', distance_km: 1450, road_width_m: 6.5, bridge_limit_t: 80, clearance_m: 4.7, turn_radius_m: 14 },
      { seq: 1, from_point: 'Aktau Sea Port', to_point: 'Beyneu', distance_km: 470, road_width_m: 7.5, bridge_limit_t: 120, clearance_m: 5.2, turn_radius_m: 22, obstacles: 'Port gate' },
    ] } });
    expect(survey).toMatchObject({ status: 'Draft', shipment_id: file.shipment_id, total_km: 1920, min_clearance_m: 4.7, min_bridge_t: 80, min_road_width_m: 6.5, min_turn_radius_m: 14 });
    expect(survey.children.segments.map((g: any) => g.from_point)).toEqual(['Aktau Sea Port', 'Beyneu']);
    const complete = () => a.post(`/api/e/proj_survey/${survey.id}/action/complete`);
    expect((await complete()).body.error).toBe('Fill in the surveyor, the survey date, the conclusion before completing the survey');
    await a.put(`/api/e/proj_survey/${survey.id}`, { surveyor: 'Aidos Nurlanov', survey_date: d(-2), conclusion: 'Feasible With Conditions' });
    expect((await complete()).body.error).toBe('Write the conditions or the reasons under "Conclusion and Conditions"');
    await a.put(`/api/e/proj_survey/${survey.id}`, { conclusion_notes: 'Daylight movement only.' });
    const done = await complete();
    expect(done.body.message).toBe('Survey completed: Feasible With Conditions');
    expect(done.body.record.status).toBe('Completed');
    const locked = await a.put(`/api/e/proj_survey/${survey.id}`, { surveyor: 'Someone else' });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toBe('This route survey is Completed and can no longer be edited');
    const page = await a.get(`/api/print/proj_survey/route_survey/${survey.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Route Survey Report', 'Aidos Nurlanov', 'Feasible With Conditions', 'Daylight movement only.']) expect(page.text).toContain(text);
    // a survey that says the route cannot be used stops the project from starting
    const no = await a.create('proj_survey', { proj_file_id: file.id, route_from: 'A', route_to: 'B', conclusion: 'Not Feasible' });
    const start = await a.post(`/api/e/proj_file/${file.id}/action/start`);
    expect(start.status).toBe(409);
    expect(start.body.error).toBe(`This project cannot start yet: route survey ${no.number} concludes that the route is not feasible (must be solved)`);
  });

  it('works out the combination and says which legal limits of the country are exceeded', async () => {
    // the sums on their own
    const c = transportCalc({ ...transformer, axle_lines: 10, trailer_tare_t: 30, axle_spacing_m: 1.5, deck_length_m: 15, deck_width_m: 3, deck_height_m: 1.2, tractor_weight_t: 12, tractor_length_m: 6, wheelbase_m: 0, turn_radius_m: 0 });
    expect(c).toEqual({ gross_weight_t: 138.5, load_per_line_t: 12.65, total_height_m: 5.1, total_width_m: 4.2, total_length_m: 21, wheelbase_m: 8.25, swept_width_m: null, can_turn: true });
    const kz = packPart<any>('KZ', 'road_limits');
    expect(kz).toMatchObject({ max_gross_t: 44, max_axle_t: 10, max_height_m: 4, max_width_m: 2.55, max_length_m: 20 });
    expect(limitCheck(c, kz)).toMatchObject({ over: { gross: true, axle: true, height: true, width: true, length: true }, escort: 'Pilot Car', names: ['gross weight', 'load per axle line', 'height', 'width', 'length'] });

    const { file } = await project();
    const tt = await modular();
    const cfg = await a.create('proj_transport_config', { proj_file_id: file.id, country_id: KZ, trailer_type_id: tt.id, ...transformer });
    expect(cfg).toMatchObject({
      result: 'Permit Required', axle_lines: 10, trailer_tare_t: 30, permitted_per_line_t: 18, gross_weight_t: 138.5, load_per_line_t: 12.65, total_height_m: 5.1, total_width_m: 4.2, total_length_m: 21,
      limit_gross_t: 44, limit_axle_t: 10, limit_height_m: 4, limit_width_m: 2.55, limit_length_m: 20, over_gross: true, over_axle: true, over_height: true, over_width: true, over_length: true, escort_needed: 'Pilot Car',
    });
    expect(cfg.findings.split('\n')).toEqual([
      'Gross weight 138.50 t is over the limit of 44.00 t in Kazakhstan.', 'Load per axle line 12.65 t is over the limit of 10.00 t in Kazakhstan.', 'Height 5.10 m is over the limit of 4.00 m in Kazakhstan.',
      'Width 4.20 m is over the limit of 2.55 m in Kazakhstan.', 'Length 21.00 m is over the limit of 20.00 m in Kazakhstan.',
    ]);
    expect(cfg.permits_needed.split('\n')).toEqual([
      'Special permit for oversize and heavy vehicles (Kazakhstan) — apply to: Transport Committee of the Ministry of Transport (eLicense portal). Needed because of: gross weight, load per axle line, height, width, length.',
      'A pilot car must go with the load.', 'Agree the crossing of overhead power and communication lines with their owners.',
    ]);

    // the limits are data: the office keeps its own copy and the next check uses it
    const limit = (await a.get(`/api/e/proj_road_limit?f.country_id=${KZ}`)).body.rows[0];
    expect(limit).toMatchObject({ max_gross_t: 44, verified: false });
    expect((await a.put(`/api/e/proj_road_limit/${limit.id}`, { max_width_m: 0 })).body.error).toBe('Enter the limits as positive figures');
    await a.put(`/api/e/proj_road_limit/${limit.id}`, { police_width_m: 4, max_length_m: 22, verified: true });
    const again = await a.action('proj_transport_config', cfg.id, 'recheck');
    expect(again.message).toBe('Permit Required: gross weight 138.50 t, 12.65 t per axle line, 21.00 m long, 4.20 m wide, 5.10 m high.');
    expect(again.record).toMatchObject({ escort_needed: 'Police Escort', over_length: false, limit_length_m: 22 });
    expect(again.record.permits_needed).toContain('A police escort must go with the load, with pilot cars.');
    await a.put(`/api/e/proj_road_limit/${limit.id}`, { police_width_m: 4.5, max_length_m: 20, verified: false });

    // left blank, the country is that of the legal entity of the job (India in the demo company)
    const home = await a.create('proj_transport_config', { proj_file_id: file.id, trailer_type_id: tt.id, ...transformer });
    expect(home).toMatchObject({ country_id__label: 'IN - India', limit_gross_t: 55, limit_axle_t: 11.5, limit_length_m: 18.75, result: 'Permit Required' });
    // a country without limits
    const de = await a.create('proj_transport_config', { proj_file_id: file.id, country_id: await ref(db, 'country', 'code', 'DE'), trailer_type_id: tt.id, ...transformer });
    expect(de).toMatchObject({ result: 'Limits Not Set', limit_gross_t: null, permits_needed: null, findings: 'No road limits are set for this country. Add them under Road Limits (Project Board).' });

    // a light piece: on the low-bed of the demo data the trailer itself is wider than the law allows; on a flatbed it is within the limits
    const lowBed = await ref(db, 'proj_trailer_type', 'name', 'Low-bed semi-trailer, 3 axle lines');
    const pump = { proj_file_id: file.id, country_id: KZ, description: 'Pump skid', cargo_weight_t: 10, cargo_length_m: 6, cargo_width_m: 2.4, cargo_height_m: 2.5 };
    const light = await a.create('proj_transport_config', { ...pump, trailer_type_id: lowBed });
    expect(light).toMatchObject({ result: 'Permit Required', gross_weight_t: 29, load_per_line_t: 6.333, total_height_m: 3.4, total_width_m: 2.75, total_length_m: 17, escort_needed: 'None', over_width: true, over_gross: false });
    expect(light.findings).toBe('Width 2.75 m is over the limit of 2.55 m in Kazakhstan.');
    const flatbed = await a.create('proj_trailer_type', { name: 'Flatbed semi-trailer, 3 axle lines (test)', kind: 'Flatbed Semi-Trailer', axle_lines: 3, tare_t: 7, permitted_per_line_t: 9, deck_length_m: 13.6, deck_width_m: 2.5, deck_height_m: 1.3 });
    const within = await a.create('proj_transport_config', { ...pump, trailer_type_id: flatbed.id });
    expect(within).toMatchObject({ result: 'Within Legal Limits', tractor_weight_t: 10, tractor_length_m: 5, gross_weight_t: 27, load_per_line_t: 5.667, total_height_m: 3.8, total_width_m: 2.5, total_length_m: 18.6, escort_needed: 'None',
      permits_needed: 'None: the combination is within the legal limits.', findings: 'Nothing to report.' });
    expect((await a.post('/api/e/proj_trailer_type', { name: 'No axles', axle_lines: 0, tare_t: 5, permitted_per_line_t: 9, deck_length_m: 12, deck_width_m: 2.5, deck_height_m: 1 })).body.error).toBe('Axle Lines must be more than zero');
  });

  it('checks the trailer, the swept path in the tightest turn and the route against the survey', async () => {
    const { file } = await project();
    const tt = await modular();
    // too heavy for the trailer chosen
    const lowBed = await ref(db, 'proj_trailer_type', 'name', 'Low-bed semi-trailer, 3 axle lines');
    const heavy = await a.create('proj_transport_config', { proj_file_id: file.id, country_id: KZ, trailer_type_id: lowBed, ...transformer, extras_t: 0 });
    expect(heavy.result).toBe('Not Feasible');
    expect(heavy.findings).toContain('The trailer is overloaded: 34.67 t per axle line against the 12.00 t it is built for. At least 9 axle lines are needed.');
    await a.del(`/api/e/proj_transport_config/${heavy.id}`);

    await a.create('proj_survey', { proj_file_id: file.id, route_from: 'Port', route_to: 'Site', children: { segments: [{ seq: 1, from_point: 'Port', to_point: 'Site', road_width_m: 6, bridge_limit_t: 100, clearance_m: 4.8, turn_radius_m: 12 }] } });
    // the tightest turn of the survey is used: outer radius 12 m, 6 m of road
    const tight = await a.create('proj_transport_config', { proj_file_id: file.id, country_id: KZ, trailer_type_id: tt.id, ...transformer });
    expect(tight).toMatchObject({ result: 'Not Feasible', turn_radius_m: 12, available_width_m: 6, swept_width_m: 8.63 });
    expect(tight.findings.split('\n').slice(5)).toEqual([
      'The tightest turn needs 8.63 m of road and only 6.00 m is available.',
      'Route: the load is 5.10 m high and the lowest overhead clearance surveyed is 4.80 m.',
      'Route: the gross weight is 138.50 t and the weakest bridge surveyed carries 100.00 t.',
    ]);
    const cannot = (await a.put(`/api/e/proj_transport_config/${tight.id}`, { turn_radius_m: 8 })).body;
    expect(cannot.swept_width_m).toBeNull();
    expect(cannot.findings).toContain('The combination cannot make a turn of 8.00 m radius: the trailer is 8.25 m from kingpin to axle group.');
    // a wide junction: the turn is no longer the problem, the bridge and the power line still are
    const wide = (await a.put(`/api/e/proj_transport_config/${tight.id}`, { turn_radius_m: 40, available_width_m: 12 })).body;
    expect(wide).toMatchObject({ result: 'Route Conflict', swept_width_m: 5.11 });

    const ready = await a.action('proj_file', file.id, 'readiness');
    expect(ready.reveal.text).toBe(`• transport configuration ${tight.number} is "Route Conflict" (must be solved)`);
    const start = await a.post(`/api/e/proj_file/${file.id}/action/start`);
    expect(start.status).toBe(409);
    expect(start.body.error).toBe(`This project cannot start yet: transport configuration ${tight.number} is "Route Conflict" (must be solved)`);
    const page = await a.get(`/api/print/proj_transport_config/transport_config/${tight.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Transport Configuration', 'Route Conflict', '<strong>OVER</strong>', '138.50', 'Power transformer 95 t']) expect(page.text).toContain(text);
  });
});

describe('permits and escorts', () => {
  it('prepares them from the configuration and takes a permit from Draft to Applied, Issued and Expired', async () => {
    const { s, file } = await project();
    const tt = await modular();
    const cfg = await a.create('proj_transport_config', { proj_file_id: file.id, country_id: KZ, trailer_type_id: tt.id, ...transformer });
    const made = await a.action('proj_transport_config', cfg.id, 'raise_permits');
    const permit = (await a.get(`/api/e/proj_permit?f.transport_config_id=${cfg.id}`)).body.rows[0];
    const escort = (await a.get(`/api/e/proj_escort?f.transport_config_id=${cfg.id}`)).body.rows[0];
    expect(made.message).toBe(`Prepared permit application ${permit.number} and escort request ${escort.number}. Complete them under the project file.`);
    expect(permit).toMatchObject({ status: 'Draft', permit_type: 'Oversize / Overweight Movement', country_id: KZ, authority: 'Transport Committee of the Ministry of Transport (eLicense portal)', shipment_id: s.id });
    expect(escort).toMatchObject({ status: 'Requested', escort_type: 'Pilot Car', shipment_id: s.id });
    const twice = await a.post(`/api/e/proj_transport_config/${cfg.id}/action/raise_permits`);
    expect(twice.status).toBe(409);
    expect(twice.body.error).toBe('The permit application and the escort request for this transport already exist');

    const act = (action: string, who = a) => who.post(`/api/e/proj_permit/${permit.id}/action/${action}`);
    expect((await act('apply')).body.error).toBe('Describe the route the permit must cover before applying');
    await a.put(`/api/e/proj_permit/${permit.id}`, { route: 'Aktau – Beyneu – Zhezkazgan' });
    expect((await act('apply', sales)).status).toBe(403);
    const applied = (await act('apply')).body;
    expect(applied.message).toBe('Application recorded with Transport Committee of the Ministry of Transport (eLicense portal)');
    expect(applied.record).toMatchObject({ status: 'Applied', applied_on: t });
    expect((await act('issue')).body.error).toBe('Fill in the permit no., the first day of validity, the last day of validity and save before marking the permit as issued');
    await a.put(`/api/e/proj_permit/${permit.id}`, { permit_no: 'KZ-7781', valid_from: d(-20), valid_to: d(-2) });
    expect((await act('issue')).body.error).toBe(`This permit ran out on ${date(d(-2))}. Record it as expired, or correct the dates.`);
    expect((await a.put(`/api/e/proj_permit/${permit.id}`, { valid_from: d(5), valid_to: d(1) })).body.error).toBe('"Valid To" cannot be before "Valid From"');
    await a.put(`/api/e/proj_permit/${permit.id}`, { valid_from: d(-1), valid_to: d(3) });
    const issued = (await act('issue')).body;
    expect(issued.message).toBe(`Permit KZ-7781 is valid from ${date(d(-1))} to ${date(d(3))}`);
    expect(issued.record.status).toBe('Issued');
    expect((await act('apply')).body.error).toBe('Cannot mark applied: road permit is Issued');

    // the cost goes on the job as a cost line, once
    expect((await act('add_cost')).body.error).toBe('Enter the permit cost and save first');
    await a.put(`/api/e/proj_permit/${permit.id}`, { cost: 500, currency_id: USD });
    expect((await act('add_cost')).body.message).toBe('Permit cost 500.00 added to the charges of the job');
    const charges = (await get(a, 'shipment', s.id)).children.charges;
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ charge_code_id: await ref(db, 'charge_code', 'code', 'PES'), description: 'Oversize / Overweight Movement permit KZ-7781 — Transport Committee of the Ministry of Transport (eLicense portal)', qty: 1, cost_rate: 500, cost_currency_id: USD, sell_rate: 0 });
    expect((await get(a, 'proj_permit', permit.id)).charged).toBe(true);

    // housekeeping: a warning before the permit runs out (once), then it expires on its own
    await daily(); await daily();
    expect(await titles(a, 'KZ-7781')).toEqual([`Road permit KZ-7781 runs out on ${date(d(3))}`]);
    await db.query(`UPDATE proj_permit SET valid_from = $2, valid_to = $3 WHERE id = $1`, [permit.id, d(-9), d(-1)]);
    await daily();
    expect((await get(a, 'proj_permit', permit.id)).status).toBe('Expired');
    expect(await titles(a, 'KZ-7781')).toContain('Road permit KZ-7781 has expired');
    const renewal = (await act('renew')).body;
    expect(renewal.redirect.entity).toBe('proj_permit');
    expect(await get(a, 'proj_permit', renewal.redirect.id)).toMatchObject({ status: 'Draft', route: 'Aktau – Beyneu – Zhezkazgan', remarks: `Renewal of ${permit.number} (permit KZ-7781)`, permit_no: null });
    expect(renewal.message).toBe(`Renewal ${(await get(a, 'proj_permit', renewal.redirect.id)).number} prepared`);
  });

  it('books an escort, confirms it and warns when one is still unconfirmed close to the day', async () => {
    const { s, file } = await project();
    const e = await a.create('proj_escort', { proj_file_id: file.id, escort_type: 'Police Escort', country_id: KZ, start_at: `${d(1)}T04:00:00Z` });
    expect(e).toMatchObject({ status: 'Requested', shipment_id: s.id, vehicles: 1 });
    const act = (action: string) => a.post(`/api/e/proj_escort/${e.id}/action/${action}`);
    expect((await act('confirm')).body.error).toBe('Fill in the escort provider, the booking reference and save before confirming the escort');
    expect((await a.put(`/api/e/proj_escort/${e.id}`, { end_at: `${d(0)}T04:00:00Z` })).body.error).toBe('The escort cannot end before it starts');
    await daily(); await daily();
    expect(await titles(a, e.number)).toEqual([`Police Escort ${e.number} is not yet confirmed`]);
    await a.put(`/api/e/proj_escort/${e.id}`, { provider: 'Road police, Mangystau Region', booking_ref: 'RP-118', cost: 900, currency_id: USD });
    expect((await act('confirm')).body.message).toBe('Police Escort confirmed with Road police, Mangystau Region');
    expect((await act('add_cost')).body.message).toBe('Escort cost 900.00 added to the charges of the job');
    expect((await get(a, 'shipment', s.id)).children.charges[0]).toMatchObject({ description: 'Police Escort RP-118 — Road police, Mangystau Region', cost_rate: 900 });
    expect((await act('complete')).body.record.status).toBe('Completed');
    // open permits and escorts are listed as open points, but do not stop the project
    const p = await a.create('proj_permit', { proj_file_id: file.id, authority: 'City roads department', country_id: KZ });
    const e2 = await a.create('proj_escort', { proj_file_id: file.id, escort_type: 'Pilot Car' });
    const started = await a.action('proj_file', file.id, 'start');
    expect(started.message).toBe(`Project started. Still open: road permit ${p.number} is not yet applied for; escort ${e2.number} is not yet confirmed`);
    expect(started.record.status).toBe('In Execution');
    // nothing is added to a project that is finished
    await a.action('proj_file', file.id, 'complete');
    const late = await a.post('/api/e/proj_escort', { proj_file_id: file.id, escort_type: 'Pilot Car' });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe(`Project file ${file.number} is Completed: nothing can be added to it`);
  });
});

describe('lift plan', () => {
  const rigging = [{ item: 'Wire rope sling', kind: 'Sling', qty: 4, wll_t: 25, weight_kg: 50, cert_expiry: d(90) }, { item: 'Spreader beam', kind: 'Spreader Beam', qty: 1, wll_t: 60, weight_kg: 800, cert_expiry: d(90) }];
  const plan = (fileId: number, extra: any = {}) => a.create('proj_lift_plan', {
    proj_file_id: fileId, description: 'Mill shell onto the trailer', crane: 'Crawler crane 250 t', lift_date: d(7), radius_m: 12, capacity_at_radius_t: 50, cargo_weight_t: 40, hook_block_t: 1, contingency_pct: 5,
    crane_weight_t: 60, mat_length_m: 2.5, mat_width_m: 2.5, allowable_ground_t_m2: 10, children: { rigging }, ...extra,
  });

  it('adds the rigging to the lift weight, warns above 80 % of the crane capacity and checks the ground', async () => {
    expect(liftCalc({ cargo_weight_t: 40, rigging_weight_t: 1, hook_block_t: 1, contingency_pct: 5, capacity_at_radius_t: 50, crane_weight_t: 60, outrigger_share_pct: 75, mat_length_m: 2.5, mat_width_m: 2.5 }))
      .toEqual({ lift_weight_t: 44.1, utilisation_pct: 88.2, outrigger_load_t: 78.075, ground_pressure_t_m2: 12.49 });
    const { file } = await project();
    const lp = await plan(file.id);
    expect(lp).toMatchObject({ status: 'Draft', rigging_weight_t: 1, lift_weight_t: 44.1, utilisation_pct: 88.2, warn_above_pct: 80, is_critical: true, outrigger_load_t: 78.075, ground_pressure_t_m2: 12.49, ground_ok: false });
    const act = (action: string, who = a) => who.post(`/api/e/proj_lift_plan/${lp.id}/action/${action}`);
    expect((await act('plan')).body.error).toBe('The ground bearing pressure of 12.49 t/m² is above the allowable 10.00 t/m². Use larger outrigger mats.');
    expect((await a.put(`/api/e/proj_lift_plan/${lp.id}`, { mat_length_m: 3.5, mat_width_m: 3.5 })).body).toMatchObject({ ground_pressure_t_m2: 6.37, ground_ok: true });
    const planned = (await act('plan')).body;
    expect(planned.message).toBe('Lift weight 44.10 t against 50.00 t at 12.00 m: utilisation 88.20 %. Warning: above 80 % — a critical lift.');
    expect(planned.record.status).toBe('Planned');

    // approval needs full rights, and for a critical lift the engineering review
    expect((await act('approve', sales)).status).toBe(403);
    expect((await act('approve', ops)).body.error).toBe('Crane utilisation is 88.20 %, above 80 %: this is a critical lift. Record who checked the plan under "Engineering Review", save, and approve again.');
    await ops.put(`/api/e/proj_lift_plan/${lp.id}`, { review_notes: 'Checked by the lifting engineer of Altyn Dala Logistics LLP; wind limit 8 m/s.' });
    const approved = (await act('approve', ops)).body;
    expect(approved.message).toBe('Lift plan approved. Lift weight 44.10 t against 50.00 t at 12.00 m: utilisation 88.20 %. Warning: above 80 % — a critical lift.');
    expect(approved.record).toMatchObject({ status: 'Approved', approved_by_id: opsId });
    expect((await a.put(`/api/e/proj_lift_plan/${lp.id}`, { cargo_weight_t: 30 })).body.error).toBe('This lift plan is Approved and can no longer be edited');
    const page = await a.get(`/api/print/proj_lift_plan/lift_plan/${lp.id}`);
    for (const text of ['Lift Plan', 'CRITICAL LIFT', '88.20 %', '44.100', 'Wire rope sling', 'Spreader beam', 'Priya Nair']) expect(page.text).toContain(text);
    const done = (await act('execute')).body.record;
    expect(done).toMatchObject({ status: 'Executed', executed_on: t });
  });

  it('refuses a lift the crane cannot make or rigging whose certificate runs out, and passes a standard lift', async () => {
    const { file } = await project();
    const over = await plan(file.id, { cargo_weight_t: 60, mat_length_m: 4, mat_width_m: 4 });
    expect(over).toMatchObject({ lift_weight_t: 65.1, utilisation_pct: 130.2, is_critical: true });
    expect((await a.post(`/api/e/proj_lift_plan/${over.id}/action/plan`)).body.error).toBe('The lift weight of 65.10 t is more than the crane can lift at 12.00 m (50.00 t). Choose a larger crane or a shorter radius.');
    const stale = await plan(file.id, { mat_length_m: 4, mat_width_m: 4, children: { rigging: [{ ...rigging[0], cert_expiry: d(3) }] } });
    expect((await a.post(`/api/e/proj_lift_plan/${stale.id}/action/plan`)).body.error).toBe(`The certificate of "Wire rope sling" runs out before the lift (${date(d(3))})`);
    const bare = await a.create('proj_lift_plan', { proj_file_id: file.id, description: 'Crate', cargo_weight_t: 5 });
    expect((await a.post(`/api/e/proj_lift_plan/${bare.id}/action/plan`)).body.error).toBe('Fill in the crane, the date of the lift, the working radius, the capacity at that radius before submitting the lift plan');
    expect((await a.post('/api/e/proj_lift_plan', { proj_file_id: file.id, description: 'Nothing', cargo_weight_t: 0 })).body.error).toBe('Cargo Weight must be more than zero');

    // 44.1 t on a capacity of 60 t is 73.5 %: a standard lift, approved without a review
    const easy = await plan(file.id, { capacity_at_radius_t: 60, mat_length_m: 4, mat_width_m: 4 });
    expect(easy).toMatchObject({ utilisation_pct: 73.5, is_critical: false });
    expect((await a.action('proj_lift_plan', easy.id, 'plan')).message).toBe('Lift weight 44.10 t against 60.00 t at 12.00 m: utilisation 73.50 %.');
    expect((await a.action('proj_lift_plan', easy.id, 'approve')).record.status).toBe('Approved');
    // the office may set its own warning level
    const strict = await plan(file.id, { capacity_at_radius_t: 60, warn_above_pct: 70, mat_length_m: 4, mat_width_m: 4 });
    expect(strict.is_critical).toBe(true);
  });
});

describe('method statement', () => {
  it('goes from the author to an approver who is someone else, and holds the work at its hold points', async () => {
    const { file } = await project();
    const ms = await ops.create('proj_method_statement', { proj_file_id: file.id, title: 'Unloading of the mill shell' });
    expect(ms).toMatchObject({ status: 'Draft', revision: 0, prepared_by_id: opsId, hold_points: null });
    const act = (action: string, who = a) => who.post(`/api/e/proj_method_statement/${ms.id}/action/${action}`);
    expect((await act('submit', ops)).body.error).toBe('Add the steps of the work before submitting the method statement');
    const steps = [
      { seq: 1, activity: 'Toolbox talk', responsible: 'Site supervisor' },
      { seq: 2, activity: 'Trial lift', hold_point: true },
      { seq: 3, activity: 'Lower and lash', responsible: 'Rigging foreman' },
    ];
    await ops.put(`/api/e/proj_method_statement/${ms.id}`, { children: { steps } });
    expect((await act('submit', ops)).body.error).toBe('Step 2 ("Trial lift") has nobody responsible');
    steps[1] = { ...steps[1], responsible: 'Lift supervisor' } as any;
    await ops.put(`/api/e/proj_method_statement/${ms.id}`, { children: { steps } });
    expect((await act('submit', ops)).body.error).toBe('Step 2 is a hold point: say what must be checked before it is released');
    steps[1] = { ...steps[1], hold_criteria: 'Load hangs level' } as any;
    expect((await ops.put(`/api/e/proj_method_statement/${ms.id}`, { children: { steps } })).body).toMatchObject({ hold_points: 1, hold_released: 0 });
    const sent = (await act('submit', ops)).body;
    expect(sent.message).toBe('Submitted for approval: 3 steps, 1 hold point');
    expect(sent.record.status).toBe('Awaiting Approval');
    expect(await titles(a, ms.number)).toEqual([`Method statement ${ms.number} awaits approval`]); // the project engineer (who opened the file) is told

    // while it waits, only the reviewer's comment can be written
    const waiting = (await ops.put(`/api/e/proj_method_statement/${ms.id}`, { title: 'Changed on the quiet', review_note: 'Add the wind limit.', children: { steps: [] } })).body;
    expect(waiting).toMatchObject({ title: 'Unloading of the mill shell', review_note: 'Add the wind limit.', status: 'Awaiting Approval' });
    expect(waiting.children.steps).toHaveLength(3);
    // the author cannot approve their own statement, and approving needs full rights
    const own = await act('approve', ops);
    expect(own.status).toBe(403);
    expect(own.body.error).toBe('A method statement is approved by someone other than the person who prepared it');
    expect((await act('approve', sales)).status).toBe(403);
    // sent back with a reason, corrected and sent again
    expect((await act('send_back')).body.message).toBe('Sent back to its author');
    expect((await get(a, 'proj_method_statement', ms.id)).status).toBe('Draft');
    await ops.put(`/api/e/proj_method_statement/${ms.id}`, { safety: 'No lift in wind above 10 m/s.', review_note: null });
    await act('submit', ops);
    expect((await act('send_back')).body.error).toBe('Write the reason under "Reviewer’s Comment" and save before sending it back');
    const ok = (await act('approve')).body;
    expect(ok.message).toBe('Method statement approved (revision 0)');
    expect(ok.record).toMatchObject({ status: 'Approved', approved_by_id: adminId });
    expect(await titles(ops, ms.number)).toContain(`Method statement ${ms.number} approved`);
    expect((await ops.put(`/api/e/proj_method_statement/${ms.id}`, { title: 'x' })).body.error).toBe('This method statement is Approved and can no longer be edited');

    // the work is not complete until the hold point has been released
    const early = await act('complete', ops);
    expect(early.status).toBe(409);
    expect(early.body.error).toBe('1 hold point is not yet released (step 2)');
    const released = (await act('release_hold', ops)).body;
    expect(released.message).toBe('Hold point at step 2 released: Trial lift');
    expect(released.record).toMatchObject({ hold_released: 1 });
    expect(released.record.children.steps[1]).toMatchObject({ released_by: 'Priya Nair' });
    expect((await act('release_hold', ops)).body.error).toBe('Every hold point has already been released');
    const page = await a.get(`/api/print/proj_method_statement/method_statement/${ms.id}`);
    for (const text of ['Method Statement', '<strong>HOLD</strong>', 'Load hangs level', 'Released by Priya Nair', 'No lift in wind above 10 m/s.']) expect(page.text).toContain(text);
    expect((await act('complete', ops)).body.message).toBe('Work recorded as completed');
    // a new revision clears the approval and the released hold points
    const rev = (await act('revise')).body;
    expect(rev.message).toBe('Revision 1 opened');
    expect(rev.record).toMatchObject({ status: 'Draft', revision: 1, approved_by_id: null, hold_released: 0 });
    expect(rev.record.children.steps[1].released_at).toBeNull();
  });
});

describe('lashing certificate', () => {
  it('compares the lashings fitted with what the weight and the accelerations ask for', async () => {
    expect(lashingCalc({ cargo_weight_t: 42, accel_forward: 0.8, accel_rearward: 0.5, accel_sideways: 0.5, friction: 0.3, lashing_capacity_t: 10, effective_pct: 70, n_forward: 2, n_rearward: 2, n_side: 2 }).rows.map((r) => [r.required_t, r.capacity_t, r.needed, r.ok]))
      .toEqual([[21, 14, 3, false], [8.4, 14, 2, true], [8.4, 14, 2, true]]);
    const { file } = await project();
    const lc = await a.create('proj_lashing', { proj_file_id: file.id, description: 'Mill shell on the trailer', cargo_weight_t: 42, lashing_type: '13 mm chain', lashing_capacity_t: 10, n_forward: 2, n_rearward: 2, n_side: 2 });
    expect(lc).toMatchObject({ transport_mode: 'Road', accel_forward: 0.8, accel_rearward: 0.5, accel_sideways: 0.5, friction: 0.3, effective_pct: 70, req_forward_t: 21, cap_forward_t: 14, req_rearward_t: 8.4, req_side_t: 8.4, result: 'Not Adequate' });
    expect(lc.summary.split('\n')).toEqual([
      'Forward: 42.00 t × (0.80 − 0.30) = 21.00 t to hold; 2 × 10.00 t × 70 % = 14.00 t secured — not adequate, 3 lashings needed.',
      'Rearward: 42.00 t × (0.50 − 0.30) = 8.40 t to hold; 2 × 10.00 t × 70 % = 14.00 t secured — adequate.',
      'Sideways (each side): 42.00 t × (0.50 − 0.30) = 8.40 t to hold; 2 × 10.00 t × 70 % = 14.00 t secured — adequate.',
    ]);
    const issue = () => a.post(`/api/e/proj_lashing/${lc.id}/action/issue`);
    expect((await issue()).body.error).toBe('The securing is not adequate, so no certificate can be issued. Forward: 42.00 t × (0.80 − 0.30) = 21.00 t to hold; 2 × 10.00 t × 70 % = 14.00 t secured — not adequate, 3 lashings needed.');
    expect((await a.get(`/api/print/proj_lashing/lashing_certificate/${lc.id}`)).text).toContain('Draft — not yet issued.');
    expect((await a.put(`/api/e/proj_lashing/${lc.id}`, { n_forward: 3 })).body).toMatchObject({ cap_forward_t: 21, result: 'Adequate' });
    expect((await issue()).body.error).toBe('Fill in the surveyor and the date of the survey and save before issuing the certificate');
    await a.put(`/api/e/proj_lashing/${lc.id}`, { surveyor: 'Aidos Nurlanov', surveyor_company: 'Altyn Dala Logistics LLP', survey_date: t, place: 'Aktau Sea Port' });
    const issued = (await issue()).body;
    expect(issued.message).toBe(`Lashing certificate ${lc.number} issued`);
    expect(issued.record.status).toBe('Issued');
    expect((await a.put(`/api/e/proj_lashing/${lc.id}`, { n_forward: 1 })).body.error).toBe('This lashing certificate is Issued and can no longer be edited');
    const page = await a.get(`/api/print/proj_lashing/lashing_certificate/${lc.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Lashing and Securing Certificate', 'This is to certify that the cargo described above was inspected after loading', 'Aidos Nurlanov, Altyn Dala Logistics LLP', '21.000', '<strong>Adequate</strong>']) expect(page.text).toContain(text);

    // by sea in an unrestricted area the sideways acceleration is 0.8 g; a changed mode brings its own figures
    const sea = await a.create('proj_lashing', { proj_file_id: file.id, description: 'Mill shell on deck', transport_mode: 'Sea - Area C', cargo_weight_t: 42, lashing_capacity_t: 10, n_forward: 1, n_rearward: 1, n_side: 3 });
    expect(sea).toMatchObject({ accel_forward: 0.4, accel_rearward: 0.4, accel_sideways: 0.8, req_forward_t: 4.2, req_side_t: 21, cap_side_t: 21, result: 'Adequate' });
    expect((await a.put(`/api/e/proj_lashing/${sea.id}`, { transport_mode: 'Rail' })).body).toMatchObject({ accel_forward: 0.5, accel_sideways: 0.5, req_side_t: 8.4 });
    expect((await a.put(`/api/e/proj_lashing/${sea.id}`, { friction: 1.2 })).body.error).toBe('The friction factor lies between 0 and 1');
  });
});

describe('dangerous goods', () => {
  it('keeps a UN number register that starts from a starter list marked as such', async () => {
    expect((await a.get('/api/e/dg_un_number?size=1')).body.total).toBe(73);
    expect((await a.get('/api/e/dg_un_number?size=1&f.starter=true')).body.total).toBe(73);
    expect((await a.get('/api/e/dg_un_number?size=1&f.verified=true')).body.total).toBe(0);
    const petrol = (await a.get('/api/e/dg_un_number?q=UN1203')).body.rows[0];
    expect(petrol).toMatchObject({ un_no: 'UN1203', proper_shipping_name: 'MOTOR SPIRIT or GASOLINE or PETROL', hazard_class: '3', packing_group: 'II', tunnel_code: '(D/E)', lq_qty: 1, lq_unit: 'L', marine_pollutant: false, ems: 'F-E, S-E', starter: true, verified: false });
    expect(petrol.notes).toBe('Starter entry: check it against the regulations in force.');
    const own = await a.create('dg_un_number', { un_no: ' un 3264', proper_shipping_name: 'CORROSIVE LIQUID, ACIDIC, INORGANIC, N.O.S.', hazard_class: '8', packing_group: 'II', tunnel_code: '(E)', lq_qty: 1, lq_unit: 'L', nos: true, starter: true });
    expect(own).toMatchObject({ un_no: 'UN3264', starter: false, verified: false }); // only the supplied list is marked as starter
    expect((await a.post('/api/e/dg_un_number', { un_no: '1203', proper_shipping_name: 'PETROL', hazard_class: '3', packing_group: 'II' })).body.error).toBe('UN1203 with packing group II is already in the register');
    expect((await a.post('/api/e/dg_un_number', { un_no: 'petrol', proper_shipping_name: 'PETROL', hazard_class: '3' })).body.error).toBe('A UN number is "UN" followed by four digits, e.g. UN1203');
    expect((await a.post('/api/e/dg_un_number', { un_no: '1999', proper_shipping_name: 'TARS', hazard_class: '3', packing_group: 'II', lq_qty: 5 })).body.error).toBe('Choose the unit of the limited quantity (L or kg)');
    expect((await sales.post('/api/e/dg_un_number', { un_no: '2000', proper_shipping_name: 'CELLULOID', hazard_class: '4.1' })).status).toBe(403);
    expect(segregation('3', '5.1')).toBe(2); expect(segregation('2.1', '1.1')).toBe(4); expect(segregation('8', '9')).toBe(0); expect(segregation('5.1', '3')).toBe(2);
  });

  it('prepares a road declaration from the register, checks it, issues it and prints the ADR transport document', async () => {
    const s = await job({ mode: 'LAND', direction: 'DOMESTIC', load_type: 'FTL', shipper_id: zenith, place_of_receipt: 'Atyrau', place_of_delivery: 'Aktobe' });
    const started = await a.action('shipment', s.id, 'dg_declare');
    const dg = await get(a, 'dg_declaration', started.redirect.id);
    expect(started.message).toBe(`Declaration ${dg.number} started for road transport. Add the dangerous goods and choose "Check Declaration".`);
    expect(dg).toMatchObject({ status: 'Draft', mode: 'Road', shipper_id: zenith, place_from: 'Atyrau', place_to: 'Aktobe', error_count: 1, check_result: 'To be corrected (1):\n• Add at least one dangerous goods line.' });
    expect((await a.action('shipment', s.id, 'dg_declare')).redirect.id).toBe(dg.id);
    const save = async (lines: any[], extra: any = {}) => (await a.put(`/api/e/dg_declaration/${dg.id}`, { ...extra, children: { lines } })).body;
    const act = (action: string, who = a) => who.post(`/api/e/dg_declaration/${dg.id}/action/${action}`);

    // what is missing is listed; a number that is not in the register is only warned about
    let now = await save([{ un_no: '1203', packages: 10 }, { un_no: 'UN9999', proper_shipping_name: 'SOMETHING FLAMMABLE', hazard_class: '3', packages: 1, packaging: 'Drum', net_qty: 5 }]);
    expect(now.children.lines[0]).toMatchObject({ un_no: 'UN1203', proper_shipping_name: 'MOTOR SPIRIT or GASOLINE or PETROL', hazard_class: '3', packing_group: 'II', tunnel_code: '(D/E)', ems: 'F-E, S-E' });
    expect(now).toMatchObject({ error_count: 4, warning_count: 1 });
    expect(now.check_result).toBe([
      'To be corrected (4):', '• Line 1 (UN 1203): the kind of packaging is missing (e.g. steel drums, fibreboard boxes).', '• Line 1 (UN 1203): the quantity per package is missing.',
      '• Line 2 (UN 9999): the packing group is missing.', '• Line 2 (UN 9999): the tunnel restriction code is missing (write (-) when there is none).', '',
      'Warnings (1):', '• Line 2 (UN 9999): this UN number is not in the UN register, so it could not be checked against it.',
    ].join('\n'));
    const refused = await act('check');
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/^This declaration cannot pass the check yet\. To be corrected \(4\):/);

    now = await save([{ id: now.children.lines[0].id, packaging: 'Steel drums (1A1)', net_qty: 200, unit: 'L', gross_kg: 1700 }], { emergency_contact: 'Dispatcher', emergency_phone: '+7 700 555 0101' });
    expect(now).toMatchObject({ error_count: 0, warning_count: 0, line_count: 1, total_gross_kg: 1700, check_result: 'Nothing found: the declaration has what this mode of transport asks for.' });
    expect(now.children.lines[0]).toMatchObject({ total_qty: 2000, emergency_contact: 'Dispatcher, +7 700 555 0101' });
    expect((await act('check', sales)).status).toBe(403);
    expect((await act('check')).body.message).toBe('Checked: nothing found');
    expect((await get(a, 'shipment', s.id)).is_hazardous).toBe(true); // a job with a declaration is a dangerous goods job

    // signing does not undo the check; changing the goods does
    expect((await act('issue')).body.error).toBe('Fill in who signs the declaration ("Signed By") and save before issuing it');
    expect((await a.put(`/api/e/dg_declaration/${dg.id}`, { declarant_name: 'Dana Akhmetova', declarant_title: 'Dangerous goods adviser', declaration_place: 'Atyrau' })).body.status).toBe('Checked');
    expect((await save([{ id: now.children.lines[0].id, packages: 12 }])).status).toBe('Draft');
    await act('check');
    const issued = (await act('issue')).body;
    expect(issued.message).toBe(`Declaration ${dg.number} issued for road transport (ADR)`);
    expect(issued.record).toMatchObject({ status: 'Issued', declaration_date: t });
    expect((await a.put(`/api/e/dg_declaration/${dg.id}`, { carrier_name: 'x' })).body.error).toBe('This dangerous goods declaration is Issued and can no longer be edited');

    const page = await a.get(`/api/print/dg_declaration/adr/${dg.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Dangerous Goods Transport Document (ADR)', 'UN 1203 MOTOR SPIRIT OR GASOLINE OR PETROL, 3, II, (D/E)', '12 × Steel drums (1A1)', '2,400 L', 'Dana Akhmetova', 'Dispatcher — +7 700 555 0101', 'Zenith Textiles Pvt Ltd']) expect(page.text).toContain(text);
    expect(page.text).not.toContain('undefined');
    const wrong = await a.get(`/api/print/dg_declaration/imdg/${dg.id}`);
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('This declaration is for road transport. Print the ADR document instead of the IMDG declaration.');
  });

  it('warns about classes that must be kept apart, and checks limited quantities and what sea transport asks for', async () => {
    const s = await job({ shipper_id: zenith });
    const line = (un: string, extra: any = {}) => ({ un_no: un, packages: 4, packaging: 'Steel drums (1A1)', net_qty: 50, gross_kg: 240, ...extra });
    const dg = await a.create('dg_declaration', { shipment_id: s.id, container_no: 'msku 123456 5', children: { lines: [line('1203', { unit: 'L' }), line('1942', { packing_group: 'III' }), line('1830', { unit: 'L', container_no: 'TGHU7654321' })] } });
    expect(dg).toMatchObject({ mode: 'Sea', container_no: 'MSKU1234565', error_count: 2, warning_count: 1 });
    expect(dg.check_result).toBe([
      'To be corrected (2):', '• Line 1 (UN 1203): the flash point is missing (needed for flammable liquids by sea).', '• The 24-hour emergency telephone number is missing (needed by IMDG Code).', '',
      'Warnings (1):', '• Segregation: class 3 (UN 1203) and class 5.1 (UN 1942) must be "separated from" each other and should not be loaded together in container MSKU1234565.',
    ].join('\n'));
    const save = async (lines: any[], extra: any = {}) => (await a.put(`/api/e/dg_declaration/${dg.id}`, { ...extra, children: { lines } })).body;
    const ids = dg.children.lines.map((l: any) => l.id);
    // the acid moved into the same container: it must also be kept from the oxidizer
    let now = await save([{ id: ids[0], flash_point_c: -40 }, { id: ids[1] }, { id: ids[2], container_no: null }], { emergency_phone: '+7 700 555 0101' });
    expect(now.error_count).toBe(0);
    expect(now.check_result.split('\n').slice(1)).toEqual([
      '• Segregation: class 3 (UN 1203) and class 5.1 (UN 1942) must be "separated from" each other and should not be loaded together in container MSKU1234565.',
      '• Segregation: class 5.1 (UN 1942) and class 8 (UN 1830) must be "separated from" each other and should not be loaded together in container MSKU1234565.',
    ]);
    expect((await a.action('dg_declaration', dg.id, 'check')).message).toBe('Checked, with 2 warnings to read before issuing');

    // limited quantities: the limit per inner packaging, substances that may not travel so, and the 30 kg package
    await a.action('dg_declaration', dg.id, 'revise');
    now = await save([
      { id: ids[0], limited_quantity: true, inner_qty: 5, packages: 2, gross_kg: 80 },
      line('1005', { limited_quantity: true, unit: 'L', packages: 1, net_qty: 10, gross_kg: 20 }),
      line('3082', { limited_quantity: true, unit: 'L', inner_qty: 5, packages: 10, net_qty: 20, gross_kg: 250 }),
    ]);
    expect(now.check_result.split('\n\n')[0].split('\n')).toEqual([
      'To be corrected (4):', '• Line 1 (UN 1203): 5.00 L per inner packaging is above the limited-quantity limit of 1.00 L.', '• Line 1 (UN 1203): a limited-quantity package may weigh at most 30 kg gross; these weigh 40.0 kg each.',
      '• Line 2 (UN 1005): UN 1005 may not be carried as a limited quantity.', '• Line 3 (UN 3082): a "not otherwise specified" entry needs the technical name of the substance.',
    ]);
    now = await save([{ id: now.children.lines[0].id, inner_qty: 1, packages: 4, gross_kg: 100 }, { id: now.children.lines[2].id, technical_name: 'zinc oxide slurry' }], { declarant_name: 'Dana Akhmetova' });
    expect(now).toMatchObject({ error_count: 0, warning_count: 0 });
    await a.action('dg_declaration', dg.id, 'check'); await a.action('dg_declaration', dg.id, 'issue');
    const page = await a.get(`/api/print/dg_declaration/imdg/${dg.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Dangerous Goods Declaration (IMDG)', 'UN 1203, MOTOR SPIRIT OR GASOLINE OR PETROL, 3, PG II, (-40 °C c.c.), LTD QTY, EmS F-E, S-E',
      'UN 3082, ENVIRONMENTALLY HAZARDOUS SUBSTANCE, LIQUID, N.O.S. (zinc oxide slurry), 9, PG III, MARINE POLLUTANT, LTD QTY, EmS F-A, S-F', 'MSKU1234565', 'Container / Vehicle Packing Certificate']) expect(page.text).toContain(text);

    // explosives of different compatibility groups
    const s2 = await job();
    const ex = await a.create('dg_declaration', { shipment_id: s2.id, mode: 'Road', children: { lines: [line('0082'), line('0336'), { un_no: 'UN0999', hazard_class: '1.3', proper_shipping_name: 'TEST', packages: 1, packaging: 'Box', net_qty: 1, tunnel_code: '(C)' }] } });
    expect(ex.check_result).toContain('• Line 3 (UN 0999): explosives need their compatibility group.');
    expect(ex.check_result).toContain('• Segregation: explosives of compatibility groups D and G are together in this job. Check that these groups may be loaded together.');
  });

  it('asks for what air transport needs and prints the shipper’s declaration', async () => {
    const s = await job({ mode: 'AIR', load_type: 'LOOSE', bl_type: 'Air Waybill', shipper_id: zenith, hbl_no: 'NSL-55501234' });
    const dg = await a.create('dg_declaration', { shipment_id: s.id, children: { lines: [{ un_no: 'UN1170', packing_group: 'II', packages: 3, packaging: 'Fibreboard boxes (4G)', net_qty: 1, unit: 'L', limited_quantity: true }] } });
    expect(dg).toMatchObject({ mode: 'Air', aircraft_type: 'Passenger and Cargo Aircraft', error_count: 2, warning_count: 1 });
    expect(dg.check_result).toBe([
      'To be corrected (2):', '• Line 1 (UN 1170): the packing instruction is missing.', '• The 24-hour emergency telephone number is missing (needed by IATA Dangerous Goods Regulations).', '',
      'Warnings (1):', '• Line 1 (UN 1170): by air, limited quantities follow the "Y" packing instructions, which have their own lower limits. Check them in the IATA regulations.',
    ].join('\n'));
    const fixed = (await a.put(`/api/e/dg_declaration/${dg.id}`, { aircraft_type: 'Cargo Aircraft Only', emergency_phone: '+7 700 555 0101', children: { lines: [{ id: dg.children.lines[0].id, packing_instruction: 'Y341' }] } })).body;
    expect(fixed.error_count).toBe(0);
    const page = await a.get(`/api/print/dg_declaration/iata/${dg.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Shipper’s Declaration for Dangerous Goods', 'CARGO AIRCRAFT ONLY', 'NON-RADIOACTIVE', '<strong>UN 1170</strong>', 'ETHANOL (ETHYL ALCOHOL) OR ETHANOL SOLUTION', 'Y341', 'NSL-55501234', 'Two completed and signed copies']) expect(page.text).toContain(text);
    expect((await a.get(`/api/print/dg_declaration/adr/${dg.id}`)).body.error).toBe('This declaration is for air transport. Print the IATA Dangerous Goods Regulations document instead of the ADR transport document.');
    // the declaration of the demo data: checked, with the segregation warning between class 3 and class 5.1
    const demo = (await a.get('/api/e/dg_declaration?sort=id:asc&size=1')).body.rows[0];
    expect(demo).toMatchObject({ status: 'Checked', mode: 'Air', error_count: 0, warning_count: 1 });
    expect(demo.check_result).toBe('Warnings (1):\n• Segregation: class 3 (UN 1170) and class 5.1 (UN 2014) must be "separated from" each other and should not be loaded together in this job.');
  });
});

describe('cargo insurance', () => {
  let insurer: number, policy: any;
  beforeAll(async () => {
    insurer = (await a.create('organization', { name: 'Zhetysu Cargo Insurance JSC', is_vendor: true, country_id: KZ })).id;
    policy = await a.create('ins_policy', { policy_no: 'OC-TEST-1', insurer_id: insurer, valid_from: d(-30), valid_to: d(335), conditions: 'ICC (B)', rate_pct: 0.35, uplift_pct: 10, min_premium: 75, currency_id: USD, limit_per_shipment: 500000, claim_time_bar_days: 300, deductible: 'USD 500 each claim' });
    await db.query(`UPDATE ins_policy SET valid_from = $1 WHERE policy_no = 'OC-2026-00417'`, [d(-400)]); // so the test policy is the newest cover in force
  });

  it('works out the insured value as CIF plus the uplift and the premium by the rate, from the policy and the job', async () => {
    const bare = await job();
    expect((await a.post(`/api/e/shipment/${bare.id}/action/ins_insure`)).body.error).toBe('Enter the cargo value and its currency on the job (Cargo tab) and save first');
    const s = await job({ cargo_value: 120000, cargo_currency_id: USD, etd: d(3), eta: d(20), goods_description: '14 crates of mill liners', marks_numbers: 'TM / AKTAU', place_of_delivery: 'Aktau' });
    const made = await a.action('shipment', s.id, 'ins_insure');
    const cert = await get(a, 'ins_certificate', made.redirect.id);
    expect(made.message).toBe(`Certificate ${cert.number} prepared under OC-TEST-1: insured value USD 132,000.00. Check it and choose "Issue Certificate".`);
    expect(cert).toMatchObject({
      status: 'Draft', policy_id: policy.id, insurer_id: insurer, policy_no: 'OC-TEST-1', insured_id: zenith, cif_value: 120000, currency_id: USD, uplift_pct: 10, insured_value: 132000, rate_pct: 0.35, min_premium: 75, premium: 462,
      conditions: 'ICC (B)', deductible: 'USD 500 each claim', valid_from: d(3), valid_to: d(20), voyage_to: 'Aktau', goods_description: '14 crates of mill liners', marks: 'TM / AKTAU', charge_to_job: true, charged: false,
    });
    expect((await a.action('shipment', s.id, 'ins_insure')).redirect.id).toBe(cert.id); // the draft is opened, not made twice
    const put = async (body: any) => (await a.put(`/api/e/ins_certificate/${cert.id}`, body)).body;
    expect(await put({ uplift_pct: 20 })).toMatchObject({ insured_value: 144000, premium: 504 });
    expect(await put({ uplift_pct: 10, cif_value: 10000 })).toMatchObject({ insured_value: 11000, premium: 75 }); // 38.50 by the rate: the minimum premium applies
    expect(await put({ cif_value: 85432.1, rate_pct: 0.275 })).toMatchObject({ insured_value: 93975.31, premium: 258.43 });
    expect((await put({ cif_value: 500000, rate_pct: 0.35 })).error).toBe('The insured value of 550,000.00 is above the limit of 500,000.00 per shipment under OC-TEST-1. Ask the insurer for a special acceptance, or insure the job under another policy.');
    expect((await put({ cif_value: -1 })).error).toBe('Figures of a certificate cannot be negative');
    expect((await put({ valid_from: d(9), valid_to: d(2) })).error).toBe('"Cover To" cannot be before "Cover From"');
    expect((await a.post('/api/e/ins_certificate', { shipment_id: s.id, cif_value: 1000 })).body.error).toBe('Choose the insurer, or the policy the certificate is issued under');
    // without a policy: the insurer is named, and the customary 10 % and ICC (A) are taken
    const single = await a.create('ins_certificate', { shipment_id: s.id, insurer_id: insurer, policy_no: 'SV-1', rate_pct: 0.5 });
    expect(single).toMatchObject({ cif_value: 120000, uplift_pct: 10, insured_value: 132000, premium: 660, conditions: 'ICC (A)' });
    expect((await a.post('/api/e/ins_policy', { policy_no: 'OC-TEST-1', insurer_id: insurer, valid_from: d(0), valid_to: d(10) })).body.error).toBe('A record with policy no "OC-TEST-1" already exists');
    expect((await a.post('/api/e/ins_policy', { policy_no: 'OC-X', insurer_id: insurer, valid_from: d(10), valid_to: d(0) })).body.error).toBe('"Valid To" cannot be before "Valid From"');
  });

  it('puts the premium on the job when the certificate is issued and takes it off when it is cancelled', async () => {
    const s = await job({ cargo_value: 120000, cargo_currency_id: USD, etd: d(3), eta: d(20) });
    const cert = await get(a, 'ins_certificate', (await a.action('shipment', s.id, 'ins_insure')).redirect.id);
    const act = (action: string, who = a) => who.post(`/api/e/ins_certificate/${cert.id}/action/${action}`);
    expect((await act('issue', sales)).status).toBe(403);
    const issued = (await act('issue')).body;
    expect(issued.message).toBe(`Certificate ${cert.number} issued: insured value USD 132,000.00, premium 462.00. The premium is on job ${s.number} as a charge.`);
    expect(issued.record).toMatchObject({ status: 'Issued', issue_date: t, charged: true, sell_premium: 462 });
    let charges = (await get(a, 'shipment', s.id)).children.charges;
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ charge_code_id: await ref(db, 'charge_code', 'code', 'INS'), description: `Cargo insurance premium, certificate ${cert.number}`, qty: 1, sell_rate: 462, sell_currency_id: USD, cost_rate: 462, cost_currency_id: USD, vendor_id: insurer });
    expect((await a.put(`/api/e/ins_certificate/${cert.id}`, { rate_pct: 0.1 })).body.error).toBe('This insurance certificate is Issued and can no longer be edited');
    expect((await a.post(`/api/e/shipment/${s.id}/action/ins_insure`)).body.error).toBe(`Job ${s.number} is already insured under certificate ${cert.number}. Cancel that certificate first, or add another one under Operations → Cargo Insurance.`);

    const page = await a.get(`/api/print/ins_certificate/certificate/${cert.id}`);
    expect(page.status).toBe(200);
    for (const text of ['Certificate of Cargo Insurance', cert.number, 'OC-TEST-1', 'Zhetysu Cargo Insurance JSC', 'Zenith Textiles Pvt Ltd', '132,000.00', 'CIF value 120,000.00 plus 10 %', 'Institute Cargo Clauses (B)', 'USD 500 each claim', s.number]) expect(page.text).toContain(text);
    expect(page.text).not.toContain('undefined');

    const cancelled = (await act('cancel')).body;
    expect(cancelled.message).toBe(`Certificate ${cert.number} cancelled. The premium was taken off the job.`);
    expect(cancelled.record).toMatchObject({ status: 'Cancelled', charged: false, charge_id: null });
    expect((await get(a, 'shipment', s.id)).children.charges).toHaveLength(0);

    // a premium that has been invoiced stays on the job; a certificate that is not charged leaves the job alone
    const s2 = await job({ cargo_value: 50000, cargo_currency_id: USD, etd: d(3), eta: d(20) });
    const c2 = await a.create('ins_certificate', { shipment_id: s2.id, policy_id: policy.id, sell_premium: 250 });
    expect((await a.action('ins_certificate', c2.id, 'issue')).message).toBe(`Certificate ${c2.number} issued: insured value USD 55,000.00, premium 192.50. The premium is on job ${s2.number} as a charge.`);
    charges = (await get(a, 'shipment', s2.id)).children.charges;
    expect(charges[0]).toMatchObject({ sell_rate: 250, cost_rate: 192.5 });
    await a.action('shipment', s2.id, 'book'); await a.action('shipment', s2.id, 'invoice');
    expect((await a.action('ins_certificate', c2.id, 'cancel')).message).toBe(`Certificate ${c2.number} cancelled. The premium is already invoiced or billed on the job: raise a credit note for it.`);
    expect((await get(a, 'shipment', s2.id)).children.charges).toHaveLength(1);
    const c3 = await a.create('ins_certificate', { shipment_id: s2.id, policy_id: policy.id, charge_to_job: false });
    expect((await a.action('ins_certificate', c3.id, 'issue')).message).toBe(`Certificate ${c3.number} issued: insured value USD 55,000.00, premium 192.50.`);
    expect((await get(a, 'shipment', s2.id)).children.charges).toHaveLength(1);

    // what stops a certificate from being issued
    const old = await a.create('ins_policy', { policy_no: 'OC-OLD', insurer_id: insurer, valid_from: d(-400), valid_to: d(-35), rate_pct: 0.3, currency_id: USD });
    const c4 = await a.create('ins_certificate', { shipment_id: s2.id, policy_id: old.id });
    expect((await a.post(`/api/e/ins_certificate/${c4.id}/action/issue`)).body.error).toBe(`OC-OLD is not in force on ${date(t)} (it runs from ${date(d(-400))} to ${date(d(-35))}). Choose a policy that is in force.`);
    const c5 = await a.create('ins_certificate', { shipment_id: s2.id, insurer_id: insurer });
    expect((await a.post(`/api/e/ins_certificate/${c5.id}/action/issue`)).body.error).toBe('Enter the premium rate before issuing the certificate');
  });

  it('sets the time-bar of a claim from the mode of transport or the policy and keeps a checklist of documents', async () => {
    const sea = await job({ cargo_value: 90000, cargo_currency_id: USD, etd: d(-30), eta: d(-12) });
    const basis = (text: string) => `${text} — confirm it against the contract and correct the date if it differs.`;
    const carrier = await a.create('ins_claim', { shipment_id: sea.id, against: 'Carrier', incident_date: d(-10), cause: 'Damage' });
    expect(carrier).toMatchObject({ status: 'Notified', claimant_id: zenith, time_bar_date: d(355), time_bar_basis: basis('One year from the incident (carriage by sea, Hague-Visby Rules)'), docs_missing: 8, notified_on: t });
    expect(carrier.children.documents.map((x: any) => x.document)).toEqual([
      'Claim letter stating the amount claimed', 'Commercial invoice', 'Packing list', 'Transport document (bill of lading, air waybill or CMR note)', 'Survey report', 'Photographs of the damage', 'Delivery receipt with remarks',
      'Repair estimate or salvage sale record', 'Written notice of loss or damage to the carrier',
    ]);
    const air = await job({ mode: 'AIR', load_type: 'LOOSE', bl_type: 'Air Waybill' });
    expect(await a.create('ins_claim', { shipment_id: air.id, against: 'Carrier', incident_date: d(-10), cause: 'Shortage or Pilferage' })).toMatchObject({ time_bar_date: d(720), time_bar_basis: basis('Two years from the incident (carriage by air, Montreal Convention)') });
    const road = await job({ mode: 'LAND', direction: 'DOMESTIC', load_type: 'FTL' });
    expect((await a.create('ins_claim', { shipment_id: road.id, against: 'Carrier', incident_date: d(-10), cause: 'Damage' })).time_bar_basis).toBe(basis('One year from the incident (carriage by road, CMR Convention)'));

    // against the insurer: the period of the policy of the certificate
    const cert = await a.create('ins_certificate', { shipment_id: sea.id, policy_id: policy.id, charge_to_job: false });
    await a.action('ins_certificate', cert.id, 'issue');
    const claim = await a.create('ins_claim', { shipment_id: sea.id, against: 'Insurer', certificate_id: cert.id, incident_date: d(-10), cause: 'Wetting', handler_id: opsId });
    expect(claim).toMatchObject({ against_party_id: insurer, time_bar_date: d(290), time_bar_basis: basis('300 days from the incident (policy OC-TEST-1)'), docs_missing: 9 });
    expect((await a.post('/api/e/ins_claim', { shipment_id: air.id, against: 'Insurer', certificate_id: cert.id, incident_date: d(-10), cause: 'Damage' })).body.error).toBe(`Certificate ${cert.number} belongs to another job`);
    expect((await a.post('/api/e/ins_claim', { shipment_id: sea.id, incident_date: d(2), cause: 'Damage' })).body.error).toBe('The incident date cannot be in the future');
    // a corrected incident date moves the time-bar with it; a date set by hand stays
    expect((await a.put(`/api/e/ins_claim/${claim.id}`, { incident_date: d(-20) })).body.time_bar_date).toBe(d(280));
    const byHand = (await a.put(`/api/e/ins_claim/${claim.id}`, { time_bar_date: d(100) })).body;
    expect(byHand.time_bar_basis).toMatch(/^Set by .+ on /);
    expect((await a.put(`/api/e/ins_claim/${claim.id}`, { incident_date: d(-10) })).body.time_bar_date).toBe(d(100));
    expect((await a.put(`/api/e/ins_claim/${claim.id}`, { time_bar_date: d(-30) })).body.error).toBe('The time-bar date cannot be before the incident');

    // Notified → Documented → Submitted → Settled
    const act = (action: string, who = a) => who.post(`/api/e/ins_claim/${claim.id}/action/${action}`);
    const docs: any[] = claim.children.documents;
    const some = (await a.put(`/api/e/ins_claim/${claim.id}`, { children: { documents: docs.map((x, i) => ({ id: x.id, received: i < 7 })) } })).body;
    expect(some.docs_missing).toBe(2);
    expect(some.children.documents[0].received_on).toBe(t);
    expect((await act('document')).body.error).toBe('2 documents are still missing: Insurance certificate or policy; Notice of claim to the carrier and its reply');
    await a.put(`/api/e/ins_claim/${claim.id}`, { children: { documents: docs.map((x) => ({ id: x.id, received: x.required })) } }); // the optional repair estimate is not needed
    expect((await act('document')).body.message).toBe('All documents are in hand. The claim can be submitted.');
    expect((await act('submit')).body.error).toBe('Enter the amount claimed and save before submitting the claim');
    await a.put(`/api/e/ins_claim/${claim.id}`, { amount_claimed: 25000, currency_id: USD });
    expect((await act('submit', sales)).status).toBe(403);
    const submitted = (await act('submit')).body;
    expect(submitted.message).toBe(`Claim ${claim.number} submitted for USD 25,000.00. The time-bar is in 100 days (${date(d(100))}): start proceedings or get an extension in writing before then.`);
    expect(submitted.record).toMatchObject({ status: 'Submitted', submitted_on: t });
    expect((await act('settle')).body.error).toBe('Enter the amount settled and save before marking the claim as settled');
    expect((await a.put(`/api/e/ins_claim/${claim.id}`, { amount_settled: 30000 })).body.error).toBe('The amount settled (30,000.00) cannot be more than the amount claimed (25,000.00)');
    await a.put(`/api/e/ins_claim/${claim.id}`, { amount_settled: 20000 });
    const settled = (await act('settle')).body;
    expect(settled.message).toBe('Claim settled: 20,000.00 of 25,000.00 claimed (80.0 %)');
    expect(settled.record).toMatchObject({ status: 'Settled', settled_on: t });
    expect((await a.put(`/api/e/ins_claim/${claim.id}`, { amount_settled: 1 })).body.error).toBe('This cargo claim is Settled and can no longer be edited');
    expect((await act('document')).body.error).toBe('Cannot confirm documents: cargo claim is Settled');

    // the other ending: rejected, with the reason; reopening needs full rights
    await a.put(`/api/e/ins_claim/${carrier.id}`, { amount_claimed: 4000, against_name: 'Caspian Feeder Lines', children: { documents: carrier.children.documents.map((x: any) => ({ id: x.id, received: true })) } });
    await a.action('ins_claim', carrier.id, 'document'); await a.action('ins_claim', carrier.id, 'submit');
    expect((await a.post(`/api/e/ins_claim/${carrier.id}/action/reject`)).body.error).toBe('Write the reason for the rejection and save first');
    await a.put(`/api/e/ins_claim/${carrier.id}`, { rejection_reason: 'The carrier relies on the package limitation.' });
    expect((await a.action('ins_claim', carrier.id, 'reject')).record).toMatchObject({ status: 'Rejected', amount_settled: 0 });
    expect((await sales.post(`/api/e/ins_claim/${carrier.id}/action/reopen`)).status).toBe(403);
    expect((await ops.post(`/api/e/ins_claim/${carrier.id}/action/reopen`)).body.record.status).toBe('Submitted');
    const board = (await a.get('/api/boards/ins_claims')).body;
    expect(board.tiles.find((x: any) => x.label === `Settled in ${t.slice(0, 4)}`)).toMatchObject({ value: 20000, hint: '80.0 % of what was claimed' });
  });

  it('warns the handler as the time-bar comes closer, once for each stage, and lists jobs still to insure', async () => {
    expect([200, 90, 31, 30, 8, 7, 0, -1].map(alertStage)).toEqual([0, 1, 1, 2, 2, 3, 3, 4]);
    const s = await job({ insurance_required: true, cargo_value: 40000, cargo_currency_id: USD });
    const claim = await a.create('ins_claim', { shipment_id: s.id, against: 'Other Party', against_name: 'Terminal operator', incident_date: d(-300), cause: 'Theft or Non-Delivery', handler_id: opsId, time_bar_date: d(25), amount_claimed: 1000 });
    const about = () => titles(ops, claim.number);
    await daily(); await daily();
    expect(await about()).toEqual([`Claim ${claim.number}: time-bar in 25 days (${date(d(25))})`]);
    await a.put(`/api/e/ins_claim/${claim.id}`, { time_bar_date: d(5) }); // a new date is warned about afresh
    await daily(); await daily();
    expect(await about()).toEqual([`Claim ${claim.number}: time-bar in 5 days (${date(d(5))})`, `Claim ${claim.number}: time-bar in 25 days (${date(d(25))})`]);
    await db.query(`UPDATE ins_claim SET time_bar_date = $2 WHERE id = $1`, [claim.id, d(-1)]);
    await daily(); await daily();
    expect((await about())[0]).toBe(`Claim ${claim.number}: the time-bar passed on ${date(d(-1))}`);
    expect(await about()).toHaveLength(3);
    // the claim of the demo data with 23 days left was warned about as well
    expect((await titles(ops, 'time-bar in 23 days'))).toHaveLength(1);

    const board = (await a.get('/api/boards/ins_claims')).body;
    const tile = (label: string) => board.tiles.find((x: any) => x.label === label);
    expect(tile('Time-Bar Passed')).toMatchObject({ value: 1, tone: 'bad' });
    expect(tile('Jobs to Insure')).toMatchObject({ value: 1, tone: 'warn' });
    const toInsure = board.tables.find((x: any) => x.title === 'Jobs Marked for Insurance Without a Certificate').rows;
    expect(toInsure).toHaveLength(1);
    expect(toInsure[0]).toMatchObject({ number: s.number, customer: 'Zenith Textiles Pvt Ltd', cargo_value: 40000, currency: 'USD', _link: { entity: 'shipment', id: s.id } });
    // once the job has an issued certificate it leaves the list
    const cert = await get(a, 'ins_certificate', (await a.action('shipment', s.id, 'ins_insure')).redirect.id);
    await a.put(`/api/e/ins_certificate/${cert.id}`, { valid_from: d(0), valid_to: d(30) });
    await a.action('ins_certificate', cert.id, 'issue');
    expect((await a.get('/api/boards/ins_claims')).body.tiles.find((x: any) => x.label === 'Jobs to Insure').value).toBe(0);
  });
});
