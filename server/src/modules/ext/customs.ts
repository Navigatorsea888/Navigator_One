// Customs department: switchable country customs packs (Kazakhstan, Uzbekistan, India, UAE), the EAEU goods and transit
// declarations with customs payments, temporary storage, the register of certificates and permits with customs
// guarantees, the KEDEN link ("ready to connect"), and the zero-rate VAT evidence pack of a job.
// The parts live in services/ext/customs-*.ts; this file loads them in order and adds the menu, the daily checks and the demo data.
import '../../services/ext/customs-packs.ts';
import '../../services/ext/customs-permits.ts';
import '../../services/ext/customs-keden.ts';
import '../../services/ext/customs-eaeu.ts';
import '../../services/ext/customs-eaeu-docs.ts';
import '../../services/ext/customs-vat0.ts';
import { LEVEL, assertPerm, createRecord, runAction, updateRecord } from '../../core/crud.ts';
import { bad } from '../../core/errors.ts';
import { asSystem, entity, type Ctx } from '../../core/meta.ts';
import { addDaily, addDemoSeed, addNav, addRoutes } from '../../core/registry.ts';
import { storageDaily, transitDaily } from '../../services/ext/customs-eaeu.ts';
import { permitsDaily } from '../../services/ext/customs-permits.ts';
import { vat0Daily } from '../../services/ext/customs-vat0.ts';

addNav('Customs', [
  ['Goods Declarations (DT)', '/e/eaeu_declaration', 'eaeu_declaration'], ['Transit Declarations (TD)', '/e/eaeu_transit', 'eaeu_transit'], ['Temporary Storage', '/e/eaeu_storage', 'eaeu_storage'],
  ['Customs Desk', '/board/eaeu_desk', 'eaeu_declaration'], ['Certificates & Permits', '/e/permit_document', 'permit_document'], ['Permits Expiring', '/board/permit_expiry', 'permit_document'],
  ['Zero-Rate VAT Evidence', '/e/vat0_pack', 'vat0_pack'], ['Customs Packs', '/board/cpack_entities', 'customs_declaration'],
]);

/** The daily customs checks: expiry of certificates and permits, days left in temporary storage and in transit, zero-rate evidence. */
export async function customsDaily(ctx: Ctx) {
  const permits = await permitsDaily(ctx), storage = await storageDaily(ctx), transit = await transitDaily(ctx), vat0 = await vat0Daily(ctx);
  return { permit_alerts: permits.alerts, permits_expired: permits.expired, storage_alerts: storage, transit_alerts: transit, evidence_opened: vat0.opened, evidence_alerts: vat0.alerts };
}
addDaily('customs: permits, temporary storage, transit, zero-rate evidence', async (ctx) => { await customsDaily(ctx); });

addRoutes((app, db) => {
  // run the daily checks now instead of waiting for the next hour (customs managers and administrators)
  app.post('/api/customs/daily', async (req) => {
    if (req.ctx.user.is_portal) throw bad('Not available');
    assertPerm(req.ctx, entity('permit_document'), LEVEL.full, 'run the daily checks of');
    return db.tx((tx) => customsDaily({ ...req.ctx, db: tx }));
  });
});

// ---------- demo data: a small Kazakhstan desk (fictional companies) ----------
addDemoSeed('customs', async (ctx, { mk, idOf, d }) => {
  const sys = asSystem(ctx);
  const [kz, uz, cn] = [await idOf('country', 'code', 'KZ'), await idOf('country', 'code', 'UZ'), await idOf('country', 'code', 'CN')];
  const [usd, kzt] = [await idOf('currency', 'code', 'USD'), await idOf('currency', 'code', 'KZT')];
  const org = async (name: string, city: string, country: number, taxId: string, flags: Record<string, boolean>) => (await mk('organization', { name, city, country_id: country, tax_id: taxId, ...flags })).id;
  const agro = await org('Zhetysu Agro LLP', 'Almaty', kz, '180540021457', { is_customer: true });
  const steel = await org('Kaspiy Steel LLP', 'Aktau', kz, '150940008832', { is_customer: true });
  const haulage = await org('Silk Way Haulage LLP', 'Shymkent', kz, '170340015526', { is_vendor: true, is_carrier: true });
  const supplier = await org('Chirchik Textile Trading LLC', 'Tashkent', uz, '306584127', { is_vendor: true });
  const maker = await org('Longhai Machinery Export Co.', 'Urumqi', cn, '', { is_vendor: true });
  const SAMPLE = 'Sample of the Kazakhstan customs pack. The demo company is registered in India; a legal entity registered in Kazakhstan gets these documents automatically.';

  // register of certificates and permits
  const permit = (data: any) => mk('permit_document', data);
  const st1 = await permit({ category: 'Certificate of Origin', form: 'CT-1', doc_no: 'UZ KZ 26 045 0117', holder_id: supplier, issuing_body: 'Chamber of Commerce and Industry of Uzbekistan', issue_date: d(-40), expiry_date: d(25), origin_country_id: uz, goods: 'Knitted cotton T-shirts', hs_codes: '6109' });
  await permit({ category: 'Conformity (EAC)', form: 'EAC Declaration of Conformity', doc_no: 'EAEU N RU D-CN.RA01.V.48215/26', holder_id: agro, issuing_body: 'Almaty Certification Centre LLP', issue_date: d(-160), expiry_date: d(200), goods: 'Passenger car tyres', hs_codes: '4011' });
  await permit({ category: 'Phytosanitary Certificate', form: 'Phytosanitary Certificate', doc_no: 'PH-KZ-2026-008841', holder_id: agro, issuing_body: 'Plant Quarantine Inspectorate, Almaty Region', issue_date: d(-9), expiry_date: d(5), goods: 'Fresh oranges, 22,000 kg', hs_codes: '0805' });
  await permit({ category: 'Import Licence', form: 'Import Licence', doc_no: 'IL-2026-000317', holder_id: agro, issuing_body: 'Ministry of Trade and Integration', issue_date: d(-200), expiry_date: d(120), goods: 'Wine of fresh grapes', hs_codes: '2204', limit_type: 'Quantity', limit_qty: 50000, limit_unit: 'l',
    children: { usages: [{ use_date: d(-120), document_ref: 'Goods declaration 55302/140826/0031190', qty: 24000 }, { use_date: d(-45), document_ref: 'Goods declaration 55302/281026/0044012', qty: 18500 }] } });
  await permit({ category: 'Dual-Use Permit', form: 'Dual-Use Permit', doc_no: 'DU-2025-00458', holder_id: steel, issuing_body: 'Industrial Development Committee', issue_date: d(-375), expiry_date: d(-10), goods: 'Aluminium alloy billets for export', hs_codes: '7601' });
  const guarantee = await permit({ category: 'Customs Guarantee', form: 'Bank Guarantee', doc_no: 'BG-7714/2026', holder_id: haulage, issuing_body: 'Saryarka Bank JSC', issue_date: d(-150), expiry_date: d(215), limit_amount: 60000000, currency_id: kzt, goods: 'General guarantee for customs transit' });

  // goods declarations
  const dt = (data: any) => createRecord(sys, 'eaeu_declaration', { country_code: 'KZ', customs_office: '50301 Almaty - Customs Clearance Centre', incoterm_id: null, remarks: SAMPLE, ...data });
  const cpt = await ctx.db.one(`SELECT id FROM incoterm WHERE code IN ('CPT', 'CIP', 'DAP', 'FOB') ORDER BY code LIMIT 1`);
  const imp = await dt({
    decl_type: 'IM', procedure_code: '40 - Release for Domestic Consumption', declarant_id: agro, sender_id: maker, recipient_id: agro, trading_country_id: cn, dispatch_country_id: cn, destination_country_id: kz, incoterm_id: cpt?.id ?? null, delivery_place: 'Almaty',
    deal_nature: '010 - Sale and Purchase', border_transport: '30 - Road', vehicle_border: '412 ABK 02', valuation_method: '1 - Transaction Value of the Imported Goods', goods_location: 'Temporary storage warehouse "Zhetysu Terminal", Almaty',
    currency_id: usd, ex_rate: 512.4, duty_fx_rate: 558.7,
    children: {
      items: [
        { hs_code: '4011100003', description: 'New pneumatic tyres for passenger cars, 205/55 R16', origin_country_id: cn, packages: 1200, package_kind: 'pieces', gross_weight: 10560, net_weight: 10200, supp_qty: 1200, supp_unit: 'pcs', invoice_value: 54000, value_additions: 1250000 },
        { hs_code: '8708309109', description: 'Brake pads and discs for passenger cars', origin_country_id: cn, packages: 85, package_kind: 'cartons', gross_weight: 2140, net_weight: 1980, invoice_value: 21500, value_additions: 410000 },
      ],
      docs: [{ doc_type: 'Contract', doc_no: 'ZA-LH-2026/14', doc_date: d(-70) }, { doc_type: 'Invoice', doc_no: 'LH-INV-88213', doc_date: d(-21) }, { doc_type: 'Transport Document', doc_no: 'CMR 0457812', doc_date: d(-12) }],
    },
  });
  await updateRecord(sys, 'eaeu_declaration', imp.id, { registration_no: `50301/${d(-3).slice(8, 10)}${d(-3).slice(5, 7)}${d(-3).slice(2, 4)}/0118742`, registration_date: d(-3) });
  await runAction(sys, 'eaeu_declaration', imp.id, 'register');
  const pref = await dt({
    decl_type: 'IM', procedure_code: '40 - Release for Domestic Consumption', declarant_id: agro, sender_id: supplier, recipient_id: agro, trading_country_id: uz, dispatch_country_id: uz, destination_country_id: kz, incoterm_id: cpt?.id ?? null, delivery_place: 'Almaty',
    deal_nature: '010 - Sale and Purchase', border_transport: '30 - Road', valuation_method: '1 - Transaction Value of the Imported Goods', currency_id: usd, ex_rate: 512.4, duty_fx_rate: 558.7,
    children: {
      items: [{ hs_code: '6109100000', description: 'Knitted cotton T-shirts, assorted sizes', origin_country_id: uz, packages: 400, package_kind: 'cartons', gross_weight: 5200, net_weight: 4800, supp_qty: 28800, supp_unit: 'pcs', invoice_value: 86400, value_additions: 380000, preference: 'PS' }],
      docs: [{ doc_type: 'Invoice', doc_no: 'CTT-2026-0932', doc_date: d(-30) }, { doc_type: 'Certificate of Origin', permit_id: st1.id, doc_no: st1.doc_no, doc_date: st1.issue_date }],
    },
  });
  await updateRecord(sys, 'eaeu_declaration', pref.id, { registration_no: `50301/${d(-16).slice(8, 10)}${d(-16).slice(5, 7)}${d(-16).slice(2, 4)}/0116208`, registration_date: d(-16) });
  await runAction(sys, 'eaeu_declaration', pref.id, 'register');
  await runAction(sys, 'eaeu_declaration', pref.id, 'release');
  await dt({
    decl_type: 'EK', procedure_code: '10 - Export', declarant_id: steel, sender_id: steel, recipient_id: maker, trading_country_id: cn, dispatch_country_id: kz, destination_country_id: cn, incoterm_id: cpt?.id ?? null, delivery_place: 'Khorgos',
    deal_nature: '010 - Sale and Purchase', border_transport: '20 - Rail', customs_office: '55302 Aktau - Sea Port', currency_id: usd, ex_rate: 512.4,
    children: { items: [{ hs_code: '7601200009', description: 'Aluminium alloy ingots, unwrought', origin_country_id: kz, packages: 48, package_kind: 'bundles', gross_weight: 48600, net_weight: 48000, invoice_value: 122400 }] },
  });

  // a vehicle in transit under the bank guarantee
  const td = await createRecord(sys, 'eaeu_transit', {
    country_code: 'KZ', principal_id: haulage, carrier_id: haulage, sender_id: maker, recipient_id: supplier, dispatch_country_id: cn, destination_country_id: uz, office_departure: '55305 Nur Zholy (Khorgos)', office_destination: '55413 Konysbaeva (Saryagash)',
    vehicle_no: '708 KAZ 13', trailer_no: '41 AFA 13', driver_name: 'Yerlan Abenov', transport_doc: 'CMR 0457930', seals_count: 2, seal_numbers: 'KZ 5540178, KZ 5540179', guarantee_id: guarantee.id, guarantee_amount: 14500000, currency_id: usd,
    distance_km: 1250, departure_date: d(-17), remarks: SAMPLE,
    children: { items: [{ hs_code: '842952', description: 'Hydraulic excavator, 21 t, used for quarry work', packages: 1, package_kind: 'unit', gross_weight: 21400, item_value: 96000 }] },
  });
  await updateRecord(sys, 'eaeu_transit', td.id, { registration_no: `55305/${d(-17).slice(8, 10)}${d(-17).slice(5, 7)}${d(-17).slice(2, 4)}/0009312`, registration_date: d(-17) });
  await runAction(sys, 'eaeu_transit', td.id, 'register');
  await runAction(sys, 'eaeu_transit', td.id, 'release');

  // goods waiting in temporary storage
  await createRecord(sys, 'eaeu_storage', { country_code: 'KZ', owner_id: agro, warehouse_name: 'Zhetysu Terminal temporary storage warehouse', warehouse_licence: 'SVH-50301-0042', transport_doc: 'CMR 0457812', goods: 'Tyres and brake parts, 1,285 packages', packages: 1285, gross_weight: 12700, date_in: d(-11), declaration_id: imp.id, remarks: SAMPLE });
  await createRecord(sys, 'eaeu_storage', { country_code: 'KZ', owner_id: steel, warehouse_name: 'Aktau Port temporary storage warehouse', warehouse_licence: 'SVH-55302-0007', transport_doc: 'B/L AKT-2608-114', goods: 'Rolling mill spare parts, 14 crates', packages: 14, gross_weight: 8650, date_in: d(-112), remarks: SAMPLE });

  // zero-rate evidence of one job that was invoiced at the zero rate
  const job = await ctx.db.one(
    `SELECT i.shipment_id FROM invoice i JOIN invoice_line l ON l.invoice_id = i.id JOIN tax_code x ON x.id = l.tax_code_id
      WHERE i.type = 'Customer Invoice' AND i.status NOT IN ('Draft', 'Cancelled') AND x.kind = 'Zero' AND i.shipment_id IS NOT NULL ORDER BY i.invoice_date, i.id LIMIT 1`);
  if (job) {
    const p = await createRecord(sys, 'vat0_pack', { shipment_id: job.shipment_id, owner_id: ctx.user.id });
    const tick: Record<string, string> = { CONTRACT: 'Contracts/2026/customer-service-agreement.pdf', TRANSPORT: 'Job file: transport document, signed copy', INVOICE: 'Invoice PDF in the job file' };
    await updateRecord(sys, 'vat0_pack', p.id, { children: { items: (p.children.items as any[]).map((r) => (tick[r.doc_code] ? { ...r, received: true, file_ref: tick[r.doc_code], doc_date: d(-20) } : r)) } });
  }
});
