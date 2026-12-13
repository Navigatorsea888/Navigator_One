// Demo data of the rates department: a road, a rail and a project cargo tariff with their surcharges, one vendor RFQ
// with bids, a few spot rates of different ages, the Caspian ferry and a block train with their departures, and
// allocations counted against the demo jobs. All names are made up. No job is created or changed.
import { today } from '../../core/errors.ts';
import { hasEntity, type Ctx } from '../../core/meta.ts';
import { packPart } from '../../core/packs.ts';
import { addDemoSeed } from '../../core/registry.ts';
import { generateDepartures } from './rates-sched.ts';

export function installRatesDemo() {
  addDemoSeed('rates', async (ctx: Ctx, { mk, idOf, d }) => {
    const db = ctx.db;
    const lastNotice = (await db.one(`SELECT coalesce(max(id), 0) AS id FROM notifications`))!.id;
    const one = async (sql: string, params: any[]) => (await db.one(sql, params))?.id as number | undefined;
    const country = (code: string) => idOf('country', 'code', code);
    const port = async (code: string, name: string, cc: string, type: string) =>
      (await one(`SELECT id FROM port WHERE code = $1 OR lower(name) = lower($2) ORDER BY id LIMIT 1`, [code, name])) ?? (await mk('port', { code, name, country_id: await country(cc), type })).id;
    const carrier = async (code: string, name: string, mode: string, organization_id: number) =>
      (await one(`SELECT id FROM carrier WHERE code = $1 OR lower(name) = lower($2) ORDER BY id LIMIT 1`, [code, name])) ?? (await mk('carrier', { code, name, mode, organization_id })).id;
    const org = async (name: string, city: string, extra: any) =>
      (await one(`SELECT id FROM organization WHERE lower(name) = lower($1) ORDER BY id LIMIT 1`, [name])) ?? (await mk('organization', { name, city, country_id: await country('KZ'), ...extra })).id;
    const charge = (code: string) => idOf('charge_code', 'code', code);
    const cur = (code: string) => idOf('currency', 'code', code);
    const user = async (email: string) => one(`SELECT id FROM users WHERE email = $1`, [email]);

    const [aktau, kuryk, baku, alat, almaty] = [
      await port('KZAAU', 'Aktau', 'KZ', 'SEA'), await port('KZKUR', 'Kuryk', 'KZ', 'SEA'), await port('AZBAK', 'Baku', 'AZ', 'SEA'), await port('AZALT', 'Alat', 'AZ', 'SEA'), await port('KZALA', 'Almaty', 'KZ', 'INLAND'),
    ];
    const vRoad = await org('Altyn Dala Logistics LLP', 'Almaty', { is_vendor: true, email: 'dispatch@altyndala.example' });
    const vRoad2 = await org('Zhibek Zholy Trans LLP', 'Shymkent', { is_vendor: true, email: 'rates@zhibekzholy.example' });
    const vRail = await org('Tengri Rail Cargo JSC', 'Astana', { is_vendor: true, email: 'sales@tengrirail.example' });
    const vFerry = await org('Caspian Steppe Ferry Lines LLP', 'Aktau', { is_vendor: true, email: 'booking@caspiansteppe.example' });
    const mining = await org('Tengri Mining LLP', 'Karaganda', { is_customer: true, email: 'logistics@tengrimining.example' });
    const ferry = await carrier('CSFL', 'Caspian Steppe Ferry Lines', 'SEA', vFerry), rail = await carrier('TNRC', 'Tengri Rail Cargo', 'RAIL', vRail);
    const [KZT, USD] = [await cur('KZT').catch(() => cur('USD')), await cur('USD')];
    const [TRK, RLF, PRJ, ESC, FSI, SEAS, DOC, FRY] = await Promise.all(['TRK', 'RLF', 'PRJ', 'ESC', 'FSI', 'SEAS', 'DOC', 'FRY'].map(charge));
    const sales = await user('sales@navigatorsealand.com');

    // ---- inland and project cargo tariffs, with their surcharges ----
    await mk('rt_tariff', {
      name: 'Road Tariff Kazakhstan', tariff_type: 'Road', vendor_id: vRoad, currency_id: KZT, valid_from: d(-60), valid_to: d(300), owner_id: sales,
      children: { rates: [
        { origin_id: almaty, destination_id: aktau, basis: 'Per Truck', equipment: 'Tilt Truck 20T', load_type: 'FTL', charge_code_id: TRK, sell_rate: 1450000, cost_rate: 1180000, transit_days: 5 },
        { origin_id: almaty, destination_id: aktau, basis: 'Per Tonne', load_type: 'LTL', charge_code_id: TRK, sell_rate: 78000, cost_rate: 61000, min_charge: 120000, min_cost: 95000, transit_days: 7 },
        { basis: 'Per Km', equipment: 'Tilt Truck 20T', charge_code_id: TRK, sell_rate: 420, cost_rate: 340, min_charge: 180000, min_cost: 140000, remarks: 'Any lane inside Kazakhstan' },
        { basis: 'Per Shipment', charge_code_id: DOC, sell_rate: 15000, cost_rate: 0, remarks: 'CMR and waybill' },
      ] },
    });
    await mk('rt_tariff', {
      name: 'Rail Tariff Almaty – Caspian Ports', tariff_type: 'Rail', vendor_id: vRail, carrier_id: rail, currency_id: USD, valid_from: d(-30), valid_to: d(335), owner_id: sales,
      children: { rates: [
        { origin_id: almaty, destination_id: aktau, origin_station: '700007', destination_station: '663009', basis: 'Per Container', equipment: 'Fitting Platform (Container)', charge_code_id: RLF, sell_rate: 1150, cost_rate: 940, transit_days: 5 },
        { origin_id: almaty, destination_id: aktau, origin_station: '700007', destination_station: '663009', basis: 'Per Wagon', equipment: 'Covered Wagon', charge_code_id: RLF, sell_rate: 2900, cost_rate: 2450, transit_days: 6 },
        { origin_id: almaty, destination_id: kuryk, origin_station: '700007', destination_station: '663201', basis: 'Per Tonne', equipment: 'Gondola Wagon', charge_code_id: RLF, sell_rate: 46, cost_rate: 38, min_charge: 1800, transit_days: 6 },
      ] },
    });
    await mk('rt_tariff', {
      name: 'Heavy Lift and Escort Rates — Tengri Mining', tariff_type: 'Project Cargo', customer_id: mining, vendor_id: vRoad2, currency_id: USD, valid_from: d(-20), valid_to: d(160), owner_id: sales,
      children: { rates: [
        { basis: 'Mobilisation', equipment: 'Modular Trailer', charge_code_id: PRJ, sell_rate: 4500, cost_rate: 3600 }, { basis: 'Per Lift', charge_code_id: PRJ, sell_rate: 1800, cost_rate: 1400 },
        { basis: 'Per Axle Line Day', equipment: 'Modular Trailer', charge_code_id: PRJ, sell_rate: 220, cost_rate: 170 }, { basis: 'Per Km', equipment: 'Modular Trailer', charge_code_id: TRK, sell_rate: 9.5, cost_rate: 7.2 },
        { basis: 'Per Escort Day', charge_code_id: ESC, sell_rate: 650, cost_rate: 500 }, { basis: 'Per Permit', charge_code_id: ESC, sell_rate: 400, cost_rate: 400, remarks: 'Oversize permit, charged at cost' },
      ] },
    });
    await mk('rt_surcharge', { name: 'Fuel Surcharge — Diesel Index', surcharge_type: 'Fuel', applies_to: 'Road', valid_from: d(-40), valid_to: d(50), base_price: 280, index_price: 322, fuel_share_pct: 35, index_ref: 'Average diesel price, tenge per litre', charge_code_id: FSI });
    // the winter period and percent come from the country pack of Kazakhstan
    const winter = packPart<{ seasonal?: any[] }>('KZ', 'rates')?.seasonal?.find((s) => s.name === 'Winter Surcharge');
    if (winter) {
      const y = Number(today().slice(0, 4)) - (today().slice(5) < winter.to ? 1 : 0), from = `${y}-${winter.from}`, to = `${y + 1}-${winter.to}`;
      await mk('rt_surcharge', { name: 'Winter Surcharge — Kazakhstan', surcharge_type: 'Seasonal', applies_to: winter.applies_to, valid_from: from, valid_to: to, pct: winter.pct, country_id: await country('KZ'), charge_code_id: SEAS, remarks: winter.note });
    }

    // ---- a vendor RFQ that is out with three vendors; two have answered ----
    const rfq = await mk('rfq_request', {
      title: 'Road freight Almaty – Aktau, 3 trucks of drilling equipment', service: 'Road Transport', reply_by: d(2), origin_id: almaty, destination_id: aktau, commodity: 'Drilling equipment, crated', gross_weight: 54000,
      cargo_ready_date: d(9), charge_code_id: TRK, owner_id: sales, message: 'Three tilt trucks, loading at the Almaty yard. Please quote per truck, all-in.',
      children: { bids: [
        { vendor_id: vRoad, price: 1190000, currency_id: KZT, transit_days: 5, valid_until: d(14), conditions: 'Fuel surcharge included' },
        { vendor_id: vRoad2, price: 2450, currency_id: USD, transit_days: 4, valid_until: d(10), conditions: 'Loading within 4 hours, then demurrage' },
        { vendor_id: vRail },
      ] },
    });
    await db.query(`UPDATE rfq_request SET status = 'Sent', sent_on = $2 WHERE id = $1`, [rfq.id, d(-1)]);

    // ---- spot rates of different ages ----
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    const NSA = await one(`SELECT id FROM port WHERE code = 'INNSA'`, []), HAM = await one(`SELECT id FROM port WHERE code = 'DEHAM'`, []);
    const box = async (code: string) => one(`SELECT id FROM container_type WHERE code = $1`, [code]);
    const spot = (data: any) => mk('rt_spot_rate', { provider: 'Steppe Rate Exchange', currency_id: USD, valid_from: d(-2), valid_to: d(12), source: 'API', ...data });
    if (NSA && HAM) await spot({ mode: 'SEA', origin_id: NSA, destination_id: HAM, container_type_id: await box('40HC'), price: 1640, basis: 'Per Container', transit_days: 26, fetched_at: hoursAgo(3) });
    await spot({ mode: 'FERRY', carrier_id: ferry, origin_id: aktau, destination_id: baku, charge_code_id: FRY, price: 780, basis: 'Per Shipment', transit_days: 1, fetched_at: hoursAgo(30), remarks: 'Per truck on deck' });
    await spot({ mode: 'RAIL', carrier_id: rail, origin_id: almaty, destination_id: aktau, container_type_id: await box('40HC'), price: 905, basis: 'Per Container', transit_days: 5, fetched_at: hoursAgo(120) });

    // ---- the Caspian ferry and a block train, with the departures of the next ten days ----
    const services = [
      await mk('sched_service', { code: 'CSF-AKT-BAK', name: 'Caspian ferry Aktau – Baku', mode: 'FERRY', carrier_id: ferry, origin_id: aktau, destination_id: baku, vessel_name: 'MV Mangystau Star', weekdays: 'Tue, Fri', transit_days: 1, cutoff_hours: 12 }),
      await mk('sched_service', { code: 'CSF-KUR-ALT', name: 'Caspian ferry Kuryk – Alat', mode: 'FERRY', carrier_id: ferry, origin_id: kuryk, destination_id: alat, vessel_name: 'MV Ustyurt', weekdays: 'Mon, Thu', transit_days: 1, cutoff_hours: 12 }),
      await mk('sched_service', { code: 'TRC-ALA-AKT', name: 'Container block train Almaty – Aktau', mode: 'RAIL', carrier_id: rail, origin_id: almaty, destination_id: aktau, vessel_name: 'Block train 1204', weekdays: 'Wed', transit_days: 5, cutoff_hours: 48 }),
    ];
    for (const s of services) await generateDepartures(ctx, s, today(), 10);

    // ---- allocations with carriers and a customer's volume commitment, counted against the demo jobs ----
    const maersk = await one(`SELECT id FROM carrier WHERE code = 'MAEU'`, []);
    if (maersk) await mk('rt_allocation', { name: 'Maersk space, all lanes', kind: 'Carrier Allocation', carrier_id: maersk, mode: 'SEA', quantity: 6, unit: 'TEU', period: 'Month', valid_from: d(-90), valid_to: d(270), owner_id: sales });
    await mk('rt_allocation', { name: 'Block train slots Almaty – Aktau', kind: 'Carrier Allocation', carrier_id: rail, origin_id: almaty, destination_id: aktau, quantity: 6, unit: 'Wagons', period: 'Week', valid_from: d(-28), valid_to: d(150), owner_id: sales });
    const zenith = await one(`SELECT id FROM organization WHERE name = 'Zenith Textiles Pvt Ltd'`, []);
    if (zenith) {
      const contract = hasEntity('contract') ? await one(`SELECT id FROM contract WHERE party_id = $1 AND type = 'Customer' AND status = 'Active' ORDER BY id LIMIT 1`, [zenith]) : undefined;
      await mk('rt_allocation', { name: 'Zenith minimum volume', kind: 'Customer Commitment', customer_id: zenith, contract_id: contract ?? null, mode: 'SEA', quantity: 40, unit: 'TEU', period: 'Whole Period', valid_from: d(-200), valid_to: d(165), owner_id: sales });
      // the demo portal customer may price shipments from their own contract
      await db.query(`UPDATE organization SET rt_self_quote = true WHERE id = $1`, [zenith]);
    }
    await db.query(`DELETE FROM notifications WHERE id > $1`, [lastNotice]);
  });
}
