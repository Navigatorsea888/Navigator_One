// Finance for the CIS: closing documents (acts of completed works, reconciliation acts), e-invoice gateways,
// withholding tax on payments to non-residents with residency certificates, currency control files and the 1C export
// with an IFRS view of the ledger. Each part lives in its own service file; this file loads them in order and adds
// the menu, the board and the demo data.
import '../../services/ext/fincis-acts.ts';
import { einvoiceGateways } from '../../services/ext/fincis-einvoice.ts';
import { ensureWhtSetup } from '../../services/ext/fincis-wht.ts';
import '../../services/ext/fincis-ccy.ts';
import { seedAccountMap, unmappedAccounts, x1cStatus, X1C_CONTENTS } from '../../services/ext/fincis-1c.ts';
import { unsignedActs } from '../../services/ext/fincis-acts.ts';
import { defaultBooks } from '../../core/books.ts';
import { updateRecord } from '../../core/crud.ts';
import { n, r2, today } from '../../core/errors.ts';
import { kzBinValid } from '../../core/packs.ts';
import { addBoard, addDemoSeed, addNav } from '../../core/registry.ts';
import { quarterStart, ymd } from '../../services/ext/fincis-common.ts';

addNav('Finance', [
  ['CIS Compliance', '/board/cis_compliance', '@finance'],
  ['Acts of Completed Works', '/e/cis_act', 'cis_act'], ['Reconciliation Acts', '/e/cis_recon', 'cis_recon'], ['E-Invoices', '/e/einv_document', 'einv_document'],
  ['Tax Withheld', '/e/wht_entry', 'wht_entry'], ['Residency Certificates', '/e/wht_certificate', 'wht_certificate'], ['Currency Control', '/e/ccy_file', 'ccy_file'], ['1C Export', '/e/x1c_exchange', 'x1c_exchange'],
]);
addNav('Masters', [['Tax Treaty Rates', '/e/wht_treaty_rate', 'wht_treaty_rate'], ['Account Mapping (1C / IFRS)', '/e/x1c_account_map', 'x1c_account_map']]);

// ---------- the board: what Finance still has to close ----------
addBoard({
  key: 'cis_compliance', label: 'CIS Compliance', module: 'finance',
  description: 'What is still open: invoices without a signed act, e-invoices to send, tax withheld this quarter, residency certificates that run out, repatriation deadlines and accounts without a 1C mapping.',
  params: [{ name: 'entity_id', label: 'Legal entity', type: 'ref', ref: 'legal_entity' }],
  async run(ctx, p) {
    // a user limited to one legal entity sees that entity, whatever is asked for
    const own = ctx.user.data_scope && ctx.user.data_scope !== 'All' ? ctx.user.entity_id ?? -1 : null;
    const eid: number | null = own ?? (p.entity_id ? Number(p.entity_id) : null);
    const t = today();
    const q = async (sql: string, params: any[] = [eid]) => (await ctx.db.query(sql, params)).rows;
    const unsigned = await unsignedActs(ctx, { as_of: t, entity_id: eid });
    const waitingActs = unsigned.filter((r) => r.act_status === 'Issued');
    const einv = await q(`SELECT e.id, e.doc_no, e.doc_date, e.status, e.format, e.total, o.name AS party, coalesce(e.rejection_reason, e.validation) AS reason FROM einv_document e LEFT JOIN organization o ON o.id = e.party_id
      WHERE e.status IN ('To Send', 'Rejected', 'Sent') AND ($1::int IS NULL OR e.entity_id = $1) ORDER BY e.doc_date, e.id LIMIT 50`);
    const toSend = einv.filter((e) => e.status !== 'Sent');
    const wht = (await q(`SELECT coalesce(sum(tax_base), 0) AS tax, coalesce(sum(gross_base), 0) AS gross, count(*)::int AS cnt FROM wht_entry WHERE status = 'Posted' AND entry_date BETWEEN $2 AND $3 AND ($1::int IS NULL OR entity_id = $1)`, [eid, quarterStart(t), t]))[0];
    const toWithhold = (await q(`SELECT count(*)::int AS cnt FROM invoice WHERE type = 'Vendor Bill' AND status IN ('Posted', 'Partially Paid') AND wht_amount > coalesce(wht_withheld, 0) AND ($1::int IS NULL OR entity_id = $1)`))[0];
    const certs = await q(`SELECT c.id, c.certificate_no, c.valid_to, c.status, o.name AS vendor, k.name AS country FROM wht_certificate c JOIN organization o ON o.id = c.vendor_id LEFT JOIN country k ON k.id = c.country_id
      WHERE c.status IN ('Expiring Soon', 'Expired') AND NOT EXISTS (SELECT 1 FROM wht_certificate x WHERE x.vendor_id = c.vendor_id AND x.valid_to > c.valid_to) ORDER BY c.valid_to LIMIT 50`, []);
    const files = await q(`SELECT f.id, f.number, f.contract_no, f.direction, f.open_amount, f.repatriation_deadline, f.deadline_state, f.registration_no, o.name AS party, cur.code AS currency FROM ccy_file f JOIN organization o ON o.id = f.party_id
      LEFT JOIN currency cur ON cur.id = f.currency_id WHERE f.status <> 'Closed' AND ($1::int IS NULL OR f.entity_id = $1) ORDER BY f.repatriation_deadline NULLS LAST, f.id LIMIT 50`);
    const late = files.filter((f) => f.deadline_state === 'Overdue' || f.deadline_state === 'Due Soon');
    const unmapped = await unmappedAccounts(ctx, eid);
    const base = eid ? (await ctx.db.one(`SELECT c.code FROM legal_entity e JOIN currency c ON c.id = e.base_currency_id WHERE e.id = $1`, [eid]))?.code : (await defaultBooks(ctx.db)).base_currency;
    const links = [...einvoiceGateways().map((g) => ({ system: g.label, used_for: 'E-invoices', state: g.status })), { system: '1C HTTP service', used_for: 'Export of documents and journals', state: x1cStatus().status }];
    return {
      currency: base,
      tiles: [
        { label: 'Invoices Without Signed Act', value: unsigned.length, format: 'number', tone: unsigned.length ? 'warn' : 'good', hint: `${waitingActs.length} issued and waiting for the customer`, to: '/e/invoice?view=cis_unsigned' },
        { label: 'E-Invoices to Send', value: toSend.length, format: 'number', tone: toSend.some((e) => e.status === 'Rejected') ? 'bad' : toSend.length ? 'warn' : 'good', hint: `${toSend.filter((e) => e.status === 'Rejected').length} rejected · ${einv.length - toSend.length} sent, awaiting an answer`, to: '/e/einv_document?view=waiting' },
        { label: 'Tax Withheld This Quarter', value: r2(n(wht.tax)), format: 'money', hint: `${wht.cnt} payment(s) to non-residents · ${toWithhold.cnt} bill(s) with tax still to withhold`, to: '/reports/wht_register' },
        { label: 'Residency Certificates Running Out', value: certs.length, format: 'number', tone: certs.some((c) => c.status === 'Expired') ? 'bad' : certs.length ? 'warn' : 'good', hint: 'Without one, the full rate is withheld', to: '/e/wht_certificate?view=expiring' },
        { label: 'Repatriation Deadlines', value: late.length, format: 'number', tone: late.some((f) => f.deadline_state === 'Overdue') ? 'bad' : late.length ? 'warn' : 'good', hint: `${late.filter((f) => f.deadline_state === 'Overdue').length} overdue · ${files.length} file(s) open`, to: '/e/ccy_file?view=attention' },
        { label: 'Accounts Without 1C Mapping', value: unmapped.length, format: 'number', tone: unmapped.length ? 'warn' : 'good', hint: 'Accounts with postings', to: '/reports/x1c_mapping_check' },
      ],
      tables: [
        { title: 'Acts Waiting for the Customer’s Signature', columns: [{ key: 'act_no', label: 'Act' }, { key: 'number', label: 'Invoice' }, { key: 'party', label: 'Customer' }, { key: 'date', label: 'Invoice Date', type: 'date' }, { key: 'currency', label: 'Cur' }, { key: 'total', label: 'Total', type: 'money' }, { key: 'emailed', label: 'Emailed', type: 'date' }],
          rows: waitingActs.map((r) => ({ act_no: r.act_no, number: r.number, party: r.party, date: r.invoice_date, currency: r.currency, total: n(r.total), emailed: r.sent_at ? ymd(r.sent_at) : null, _link: { entity: 'cis_act', id: r.act_id } })), empty: 'No act is waiting for a signature' },
        { title: 'E-Invoices Waiting', columns: [{ key: 'doc_no', label: 'Invoice' }, { key: 'date', label: 'Date', type: 'date' }, { key: 'party', label: 'Customer' }, { key: 'format', label: 'Format' }, { key: 'total', label: 'Total', type: 'money' }, { key: 'status', label: 'Status', type: 'status' }, { key: 'reason', label: 'What Is Wrong' }],
          rows: einv.map((e) => ({ doc_no: e.doc_no, date: e.doc_date, party: e.party, format: e.format, total: n(e.total), status: e.status, reason: e.status === 'Sent' ? '' : String(e.reason ?? '').split('\n')[0].slice(0, 140), _link: { entity: 'einv_document', id: e.id } })), empty: 'Nothing is waiting to be sent' },
        { title: 'Currency Control: What Is Still to Come Back', columns: [{ key: 'number', label: 'File' }, { key: 'party', label: 'Non-Resident' }, { key: 'contract_no', label: 'Contract' }, { key: 'registration_no', label: 'Number at the Bank' }, { key: 'direction', label: 'Direction' }, { key: 'currency', label: 'Cur' },
          { key: 'open_amount', label: 'Still to Come Back', type: 'money' }, { key: 'deadline', label: 'Deadline', type: 'date' }, { key: 'state', label: 'State', type: 'status' }],
          rows: files.map((f) => ({ number: f.number, party: f.party, contract_no: f.contract_no, registration_no: f.registration_no, direction: f.direction, currency: f.currency, open_amount: n(f.open_amount), deadline: f.repatriation_deadline, state: f.deadline_state, _link: { entity: 'ccy_file', id: f.id } })), empty: 'No currency control file is open' },
        { title: 'Residency Certificates Running Out', columns: [{ key: 'vendor', label: 'Vendor' }, { key: 'country', label: 'Country' }, { key: 'certificate_no', label: 'Certificate' }, { key: 'valid_to', label: 'Valid To', type: 'date' }, { key: 'status', label: 'Status', type: 'status' }],
          rows: certs.map((c) => ({ ...c, _link: { entity: 'wht_certificate', id: c.id } })), empty: 'Every certificate on file is valid for a while yet' },
        { title: 'Connections', sub: 'Each one is switched on by its settings in the server environment', columns: [{ key: 'system', label: 'System' }, { key: 'used_for', label: 'Used For' }, { key: 'state', label: 'State' }], rows: links },
      ],
      note: eid ? undefined : 'All legal entities. The tax withheld is added up in each entity’s own books currency.',
    };
  },
});

// ---------- demo data: one working example of each part, in the books of the home legal entity ----------
const demoBin = (prefix11: string): string => {
  for (let k = 0; k < 50; k++) for (let d = 0; d < 10; d++) { const c = `${String(Number(prefix11) + k).padStart(11, '0')}${d}`; if (kzBinValid(c)) return c; }
  return '';
};
addDemoSeed('fincis', async (ctx, { mk, run, idOf, d }) => {
  const db = ctx.db;
  const home = await defaultBooks(db);
  const id = async (table: string, col: string, val: string): Promise<number | null> => { try { return (await idOf(table, col, val)) || null; } catch { return null; } };
  const USD = await id('currency', 'code', 'USD'), KZ = await id('country', 'code', 'KZ'), UZ = await id('country', 'code', 'UZ'), AE = await id('country', 'code', 'AE');
  const OFR = await id('charge_code', 'code', 'OFR'), DOC = await id('charge_code', 'code', 'DOC'), AGF = await id('charge_code', 'code', 'AGF');
  if (!home.entity_id || !USD || !KZ || !UZ || !AE || !OFR || !DOC || !AGF || home.base_currency_id === USD || home.country_id === KZ) return;
  await ensureWhtSetup(db);
  await seedAccountMap(db, 'KZ'); // the Kazakhstan chart, so the 1C files and the IFRS trial balance have something to show
  const rate = n((await db.one(`SELECT rate FROM currency WHERE id = $1`, [USD]))?.rate) || 1;
  const year = Number(d(0).slice(0, 4));

  const org = (name: string, city: string, country_id: number, extra: any) => mk('organization', { name, city, country_id, currency_id: USD, payment_terms_days: 30, ...extra });
  const zhetysu = await org('Zhetysu Agro Export LLP', 'Almaty', KZ, { is_customer: true, address: '48 Raiymbek Avenue', bin: demoBin('18054002731'), email: 'accounts@zhetysu-agro.example' });
  const samarkand = await org('Samarkand Silk Road Cargo LLC', 'Tashkent', UZ, { is_customer: true, address: '12 Amir Temur Street', tax_id: '305482917', email: 'finance@silkroad-cargo.example' });
  const altyn = await org('Altyn Dala Logistics LLP', 'Almaty', KZ, { is_vendor: true, is_agent: true, address: '7 Seifullin Avenue, office 410', bin: demoBin('15114003358'), email: 'billing@altyn-dala.example' });
  const caspian = await org('Caspian Marine Consulting FZE', 'Dubai', AE, { is_vendor: true, address: 'Jebel Ali Free Zone, LOB 14', email: 'office@caspian-marine.example' });

  // ---- contracts with non-residents: activating them opens the currency control files ----
  const contract = async (data: any, bank: any) => {
    const c = await mk('contract', data);
    await run('contract', c.id, 'activate');
    const f = await db.one(`SELECT id FROM ccy_file WHERE contract_id = $1`, [c.id]);
    if (f) { await updateRecord(ctx, 'ccy_file', f.id, bank); await run('ccy_file', f.id, 'register'); }
    return c.id as number;
  };
  await contract({ title: 'Freight forwarding services, Almaty – Mundra corridor', type: 'Customer', party_id: zhetysu.id, party_ref: 'ZAE-2026/014', valid_from: d(-60), valid_to: d(305), ccy_amount: 120000, ccy_currency_id: USD,
    children: { rates: [{ mode: 'LAND', load_type: 'FCL', charge_code_id: OFR, basis: 'Per Container', currency_id: USD, rate: 3400, remarks: 'Almaty – Mundra, 40HC, rail and sea' }] } },
    { bank_name: 'Home Bank, Trade Finance Desk', registration_no: 'EXP/2026/004417', registration_date: d(-58) });
  await contract({ title: 'Agency and tariff consulting services in Kazakhstan', type: 'Vendor', party_id: altyn.id, party_ref: 'ADL-17/2026', valid_from: d(-90), valid_to: d(275), ccy_amount: 60000, ccy_currency_id: USD,
    children: { rates: [{ mode: 'LAND', charge_code_id: AGF, basis: 'Per Shipment', currency_id: USD, rate: 4000, remarks: 'Quarterly fee' }] } },
    { bank_name: 'Home Bank, Trade Finance Desk', registration_no: 'IMP/2026/001902', registration_date: d(-88) });

  // ---- customer invoices and their acts: one signed, one waiting for the signature, one without an act ----
  const invoice = async (party_id: number, offset: number, lines: any[]) => {
    const inv = await mk('invoice', { type: 'Customer Invoice', party_id, invoice_date: d(offset), currency_id: USD, ex_rate: rate, children: { lines } });
    return (await run('invoice', inv.id, 'post')).record;
  };
  const act = async (invId: number, by: any, offset: number) => {
    const made = (await run('invoice', invId, 'cis_make_act')).redirect!;
    await updateRecord(ctx, 'cis_act', made.id, { act_date: d(offset), handed_by_name: 'Priya Nair', handed_by_title: 'Finance Director', ...by });
    await run('cis_act', made.id, 'issue');
    return made.id;
  };
  const inv1 = await invoice(zhetysu.id, -14, [{ charge_code_id: OFR, description: 'Rail freight Almaty – Mundra, 2 x 40HC', qty: 2, rate: 3400 }, { charge_code_id: DOC, description: 'Transit documents and customs handling', qty: 1, rate: 450 }]);
  const act1 = await act(inv1.id, { accepted_by_name: 'Yerlan Abenov', accepted_by_title: 'Director', signed_copy: 'Scan in Files; original in folder 2026-12' }, -12);
  await updateRecord(ctx, 'cis_act', act1, { signed_date: d(-9) });
  await run('cis_act', act1, 'sign');
  const inv2 = await invoice(samarkand.id, -7, [{ charge_code_id: OFR, description: 'Road freight Tashkent – Almaty – Nhava Sheva, 1 x 40HC', qty: 1, rate: 2900 }]);
  const act2 = await act(inv2.id, { accepted_by_name: 'Dilshod Rakhimov', accepted_by_title: 'General Director' }, -6);
  await run('cis_act', act2, 'send');
  await invoice(zhetysu.id, -3, [{ charge_code_id: OFR, description: 'Rail freight Almaty – Mundra, 1 x 20GP', qty: 1, rate: 1800 }]);
  // part of the first invoice is collected: the currency control file shows what is still to come back
  const rc = (await run('invoice', inv1.id, 'pay')).redirect!;
  const draft = await updateRecord(ctx, 'payment', rc.id, { payment_date: d(-5), reference: 'SWIFT ZAE 5000', amount: 5000 });
  await updateRecord(ctx, 'payment', rc.id, { children: { allocations: [{ id: draft.children.allocations[0].id, invoice_id: inv1.id, amount: 5000 }] } });
  await run('payment', rc.id, 'post');

  // ---- reconciliation act with the customer, in the currency of the contract ----
  const rec = await mk('cis_recon', { party_id: zhetysu.id, period_from: d(-30), period_to: d(0), currency_id: USD });
  await run('cis_recon', rec.id, 'send');

  // ---- withholding tax: a certificate on file gives the treaty rate; without one the full rate applies ----
  await mk('wht_certificate', { vendor_id: altyn.id, certificate_no: `KZ-RES-${year}-00417`, issue_date: `${year}-01-01` > d(-20) ? `${year}-01-01` : d(-20), tax_year: year, apostilled: true, file_ref: 'Original in the tax folder; scan under Files' });
  await mk('wht_certificate', { vendor_id: caspian.id, certificate_no: `AE-TRC-${year - 1}-2231`, issue_date: `${year - 1}-02-10`, tax_year: year - 1, apostilled: true, notes: 'Ask the vendor for this year’s certificate' });
  const bill = async (party_id: number, ref: string, offset: number, extra: any, lines: any[]) => {
    const b = await mk('invoice', { type: 'Vendor Bill', party_id, vendor_ref: ref, invoice_date: d(offset), currency_id: USD, ex_rate: rate, ...extra, children: { lines } });
    return (await run('invoice', b.id, 'post')).record;
  };
  const b1 = await bill(altyn.id, 'ADL/2026/118', -10, { wht_income_type: 'Services' }, [{ charge_code_id: AGF, description: 'Tariff routing and agency services, Q4', qty: 1, rate: 4000 }]);
  const pay = (await run('invoice', b1.id, 'pay')).redirect!;
  await updateRecord(ctx, 'payment', pay.id, { payment_date: d(-4), reference: 'SWIFT ADL 118' });
  await run('payment', pay.id, 'post');
  const rcm = await db.one(`SELECT id FROM tax_code WHERE kind = 'Reverse Charge' AND country_id = $1 ORDER BY id LIMIT 1`, [home.country_id]);
  await bill(caspian.id, 'CMC-0457', -6, { wht_income_type: 'Services', wht_rcm_tax_code_id: rcm?.id ?? null }, [{ charge_code_id: AGF, description: 'Marine survey and loading supervision', qty: 1, rate: 2500 }]);

  // ---- a 1C file of this month's journals, prepared and ready to download ----
  const x = await mk('x1c_exchange', { entity_id: home.entity_id, period_from: `${d(0).slice(0, 8)}01`, period_to: d(0), content: X1C_CONTENTS[2], notes: 'Monthly hand-over to the accountants' });
  await run('x1c_exchange', x.id, 'prepare');
});
