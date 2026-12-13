// Russian / English printed documents for the CIS offices: the invoice for payment, the quotation and the contract.
// Every label is printed in both languages; the amounts are also written out in Russian words, as local practice asks.
// (The act of completed works, the reconciliation act and the employment contract are printed by their own modules.)
import { getCompany, getRecord } from '../core/crud.ts';
import { n } from '../core/errors.ts';
import { extend, type Ctx } from '../core/meta.ts';
import { pack } from '../core/packs.ts';
import { booksFor } from '../modules/common.ts';
import { box, date, esc, grid, nl, num, page, party, partyBlock, qty, registerDocument, table } from './documents.ts';

/** "Русский / English" */
export const bi = (ru: string, en: string) => `${ru} / ${en}`;

// ---------- amounts in Russian words ----------
const ONES = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const ONES_F = ['', 'одна', 'две'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];
type Forms = [one: string, few: string, many: string];
/** один рубль, два рубля, пять рублей */
export const plural = (k: number, f: Forms): string => { const a = Math.abs(k) % 100, b = a % 10; return a > 10 && a < 20 ? f[2] : b === 1 ? f[0] : b >= 2 && b <= 4 ? f[1] : f[2]; };
function triad(k: number, feminine: boolean): string[] {
  const out: string[] = [];
  if (k >= 100) out.push(HUNDREDS[Math.floor(k / 100)]);
  const r = k % 100;
  if (r >= 20) { out.push(TENS[Math.floor(r / 10)]); if (r % 10) out.push(feminine && r % 10 <= 2 ? ONES_F[r % 10] : ONES[r % 10]); }
  else if (r > 0) out.push(feminine && r <= 2 ? ONES_F[r] : ONES[r]);
  return out;
}
const GROUPS: [Forms, boolean][] = [[['тысяча', 'тысячи', 'тысяч'], true], [['миллион', 'миллиона', 'миллионов'], false], [['миллиард', 'миллиарда', 'миллиардов'], false], [['триллион', 'триллиона', 'триллионов'], false]];
/** A whole number in Russian words: 1 116 000 → "один миллион сто шестнадцать тысяч". */
export function wordsRu(value: number, feminine = false): string {
  let k = Math.floor(Math.abs(value));
  if (k === 0) return 'ноль';
  const parts: string[] = [];
  const units = k % 1000;
  k = Math.floor(k / 1000);
  for (let g = 0; k > 0 && g < GROUPS.length; g++, k = Math.floor(k / 1000)) {
    const t = k % 1000;
    if (t) parts.unshift([...triad(t, GROUPS[g][1]), plural(t, GROUPS[g][0])].join(' '));
  }
  if (units) parts.push(triad(units, feminine).join(' '));
  return parts.join(' ');
}
const MONEY: Record<string, { forms: Forms; feminine?: boolean; minor: string }> = {
  KZT: { forms: ['тенге', 'тенге', 'тенге'], minor: 'тиын' }, USD: { forms: ['доллар США', 'доллара США', 'долларов США'], minor: 'цент.' },
  EUR: { forms: ['евро', 'евро', 'евро'], minor: 'евроцент.' }, RUB: { forms: ['рубль', 'рубля', 'рублей'], minor: 'коп.' },
  UZS: { forms: ['сум', 'сума', 'сумов'], minor: 'тийин' }, AED: { forms: ['дирхам ОАЭ', 'дирхама ОАЭ', 'дирхамов ОАЭ'], minor: 'филс.' },
  CNY: { forms: ['юань', 'юаня', 'юаней'], minor: 'фынь' }, INR: { forms: ['индийская рупия', 'индийские рупии', 'индийских рупий'], feminine: true, minor: 'пайс.' },
  GBP: { forms: ['фунт стерлингов', 'фунта стерлингов', 'фунтов стерлингов'], minor: 'пенс.' }, KGS: { forms: ['сом', 'сома', 'сомов'], minor: 'тыйын' },
};
/** "Один миллион сто шестнадцать тысяч тенге 00 тиын" */
export function amountRu(value: number, currency: string): string {
  const v = Math.round(Math.abs(n(value)) * 100), whole = Math.floor(v / 100), cents = String(v % 100).padStart(2, '0');
  const m = MONEY[currency];
  const text = `${wordsRu(whole, m?.feminine)} ${m ? plural(whole, m.forms) : currency} ${cents}${m ? ` ${m.minor}` : ''}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ---------- who we are on a document ----------
async function seller(ctx: Ctx, rec: any) {
  const bk = await booksFor(ctx, rec);
  // the default entity is the company of Company Settings: what is typed there stays the source for its letterhead
  const co = bk.is_default ? await getCompany(ctx.db) : null;
  const r: any = co ? { ...(bk.row ?? {}), legal_name: co.legal_name || co.name, tax_id: co.tax_id, address: co.address, city: co.city, bank_details: co.bank_details, invoice_terms: co.invoice_terms } : bk.row ?? {};
  const idLabel = pack(bk.country_code)?.taxIdLabel ?? 'Tax Reg. No.';
  return {
    name: r.legal_name || r.name || bk.legal_name || bk.name, idLabel, taxId: r.tax_id ?? '', address: [r.address, r.city].filter(Boolean).join(', '), bank: r.bank_details ?? '', terms: r.invoice_terms ?? '',
    director: r.director_name ?? '', directorTitle: r.director_title || 'Director', accountant: r.chief_accountant_name ?? '',
    block() { return `<strong>${esc(this.name)}</strong>${this.taxId ? `<br>${esc(idLabel)}: ${esc(this.taxId)}` : ''}${this.address ? `<br>${nl(this.address)}` : ''}`; },
  };
}
const signs = (...cells: [role: string, name: string][]) => `<div class="sign">${cells.map(([role, name]) => `<div>${esc(role)}<br><br>____________________ ${esc(name)}<br><span class="small">${esc(bi('подпись, печать', 'signature, stamp'))}</span></div>`).join('')}</div>`;

// ---------- invoice for payment ----------
const INVOICE_TITLE: Record<string, string> = { 'Customer Invoice': bi('Счёт на оплату', 'Invoice'), 'Credit Note': bi('Кредит-нота', 'Credit Note'), 'Vendor Bill': bi('Счёт поставщика', 'Vendor Bill'), 'Debit Note': bi('Дебет-нота', 'Debit Note') };
registerDocument('invoice', 'invoice_ru', async (ctx, id) => {
  const inv = await getRecord(ctx, 'invoice', id);
  const us = await seller(ctx, inv);
  const p = await party(ctx, inv.party_id);
  const ours = inv.type === 'Customer Invoice' || inv.type === 'Credit Note';
  const job = inv.shipment_id ? await ctx.db.one(`SELECT s.number, s.hbl_no, s.mbl_no, pl.name AS pol, pd.name AS pod FROM shipment s LEFT JOIN port pl ON pl.id = s.origin_id LEFT JOIN port pd ON pd.id = s.destination_id WHERE s.id = $1`, [inv.shipment_id]) : null;
  const cur = String(inv.currency_id__label ?? '');
  const vat = (inv.children.lines ?? []).some((l: any) => n(l.tax_amount) !== 0);
  const body = grid(4,
    box(ours ? bi('Поставщик', 'Supplier') : bi('Покупатель', 'Buyer'), us.block(), 'tall s2'), box(ours ? bi('Покупатель', 'Buyer') : bi('Поставщик', 'Supplier'), partyBlock(p, { tax: true, contact: true }), 'tall s2'),
    box(bi('Дата', 'Date'), date(inv.invoice_date)), box(bi('Срок оплаты', 'Due Date'), `<strong>${date(inv.due_date)}</strong>`),
    box(bi('Валюта', 'Currency'), `${esc(cur)}${n(inv.ex_rate) !== 1 && n(inv.ex_rate) ? ` @ ${qty(inv.ex_rate)}` : ''}`), box(bi('Основание', 'Basis'), esc(job ? `${job.number}${job.hbl_no || job.mbl_no ? ` · ${job.hbl_no || job.mbl_no}` : ''}` : inv.vendor_ref || '')),
    ...(job ? [box(bi('Маршрут', 'Route'), `${esc(job.pol)} → ${esc(job.pod)}`, 's4')] : []),
  ) + table([
    { label: '№', value: (_r, i) => String(i + 1), width: '5%' }, { label: bi('Наименование услуг', 'Description of Services'), value: (r) => esc(r.description) },
    { label: bi('Кол-во', 'Qty'), value: (r) => qty(r.qty), align: 'right' }, { label: bi('Цена', 'Price'), value: (r) => num(r.rate), align: 'right' }, { label: bi('Сумма', 'Amount'), value: (r) => num(r.amount), align: 'right' },
    { label: bi('НДС %', 'VAT %'), value: (r) => (r.tax_code_id ? `${qty(r.tax_rate)}%` : bi('без НДС', 'no VAT')), align: 'center' }, { label: bi('НДС', 'VAT'), value: (r) => num(r.tax_amount), align: 'right' },
    { label: bi('Всего', 'Total'), value: (r) => num(r.line_total), align: 'right' },
  ], inv.children.lines ?? [], `<tfoot>
    <tr><td colspan="7" class="right">${esc(bi('Итого без НДС', 'Subtotal'))}</td><td class="right">${esc(cur)} ${num(inv.subtotal)}</td></tr>
    <tr><td colspan="7" class="right">${esc(vat ? bi('НДС', 'VAT') : bi('Без НДС', 'VAT not charged'))}</td><td class="right">${esc(cur)} ${num(inv.tax_total)}</td></tr>
    <tr class="grand"><td colspan="7" class="right">${esc(bi('Всего к оплате', 'Total Payable'))}</td><td class="right">${esc(cur)} ${num(inv.total)}</td></tr>
    ${n(inv.paid_amount) ? `<tr><td colspan="7" class="right">${esc(bi('Оплачено', 'Paid'))}</td><td class="right">${esc(cur)} ${num(inv.paid_amount)}</td></tr><tr><td colspan="7" class="right">${esc(bi('Остаток', 'Balance Due'))}</td><td class="right">${esc(cur)} ${num(inv.balance)}</td></tr>` : ''}
    </tfoot>`)
    + `<div class="note"><span class="lbl">${esc(bi('Сумма прописью', 'Amount in words (Russian)'))}</span>${esc(amountRu(inv.total, cur))}${vat ? `, ${esc(`в том числе НДС ${num(inv.tax_total)} ${cur}`)}` : ''}</div>`
    + (inv.notes ? `<div class="note">${esc(inv.notes)}</div>` : '')
    + (ours && us.bank ? `<div class="lbl">${esc(bi('Банковские реквизиты', 'Bank Details'))}</div><div class="note">${esc(us.bank)}</div>` : '')
    + (ours && us.terms ? `<div class="note small">${esc(us.terms)}</div>` : '')
    + signs([bi(us.directorTitle === 'Director' ? 'Руководитель' : us.directorTitle, us.directorTitle), us.director], [bi('Главный бухгалтер', 'Chief Accountant'), us.accountant]);
  return page(ctx, INVOICE_TITLE[inv.type as string] ?? bi('Счёт', 'Invoice'), inv.number, body, { draft: inv.status === 'Draft' });
});

// ---------- quotation ----------
registerDocument('quotation', 'quotation_ru', async (ctx, id) => {
  const q = await getRecord(ctx, 'quotation', id);
  const us = await seller(ctx, q);
  const customer = await party(ctx, q.customer_id);
  const bk = await booksFor(ctx, q);
  const body = grid(4,
    box(bi('Кому', 'To'), partyBlock(customer, { contact: true }) + (q.contact_name ? `<br>${esc(q.contact_name)}` : ''), 'tall s2'), box(bi('Дата', 'Date'), date(q.quote_date)), box(bi('Действительно до', 'Valid Until'), `<strong>${date(q.valid_until)}</strong>`),
    box(bi('Услуга', 'Service'), esc([q.mode, q.direction, q.load_type, q.service_type].filter(Boolean).join(' · ')), 's2'), box(bi('Условия поставки', 'Incoterms'), esc(q.incoterm_id__label)), box(bi('Перевозчик', 'Carrier'), esc(q.carrier_id__label) || esc(bi('уточняется', 'to be advised'))),
    box(bi('Пункт отправления', 'Origin'), esc(q.origin_id__label), 's2'), box(bi('Пункт назначения', 'Destination'), esc(q.destination_id__label), 's2'),
    box(bi('Груз', 'Commodity'), esc(q.commodity), 's2'), box(bi('Срок доставки', 'Transit Time'), q.transit_days ? esc(`${q.transit_days} ${bi('дн.', 'days')}`) : ''), box(bi('Оборудование', 'Equipment'), esc(q.containers)),
    box(bi('Мест', 'Packages'), qty(q.pkgs)), box(bi('Вес брутто, кг', 'Gross Weight, kg'), qty(q.gross_weight)), box(bi('Объём, м³', 'Volume, cbm'), qty(q.volume)), box(bi('Расчётный вес', 'Chargeable'), qty(q.chargeable_weight)),
  ) + table([
    { label: '№', value: (_r, i) => String(i + 1), width: '5%' }, { label: bi('Услуга', 'Charge'), value: (r) => esc(r.description || r.charge_code_id__label) }, { label: bi('База', 'Basis'), value: (r) => esc(r.basis) },
    { label: bi('Кол-во', 'Qty'), value: (r) => qty(r.qty), align: 'right' }, { label: bi('Валюта', 'Currency'), value: (r) => esc(r.sell_currency_id__label), align: 'center' },
    { label: bi('Ставка', 'Rate'), value: (r) => num(r.sell_rate), align: 'right' }, { label: bi('Сумма', 'Amount'), value: (r) => num(r.sell_amount), align: 'right' },
  ], (q.children.charges ?? []).filter((c: any) => n(c.sell_amount) !== 0), `<tfoot><tr class="grand"><td colspan="6" class="right">${esc(`${bi('Итого', 'Total')} (${bk.base_currency})`)}</td><td class="right">${num(q.revenue_total)}</td></tr></tfoot>`)
    + (q.remarks ? `<div class="note">${esc(q.remarks)}</div>` : '') + (q.terms ? `<div class="lbl">${esc(bi('Условия', 'Terms & Conditions'))}</div><div class="note small">${esc(q.terms)}</div>` : '')
    + signs([bi('Принято заказчиком', 'Accepted by the Customer'), ''], [`${us.name}`, String(q.sales_person_id__label ?? '')]);
  return page(ctx, bi('Коммерческое предложение', 'Quotation'), q.number, body, { draft: q.status === 'Draft' });
});

// ---------- contract ----------
/** The standard clauses, side by side. The agreed rates follow as Annex 1; the record's own terms are printed after the clauses. */
const CLAUSES: [ru: string, en: string][] = [
  ['1. ПРЕДМЕТ ДОГОВОРА\nЭкспедитор обязуется за вознаграждение и за счёт Заказчика организовать перевозку грузов Заказчика и оказать связанные с ней услуги (экспедирование, таможенное оформление, хранение, страхование) на основании заявок (транспортных заказов), являющихся неотъемлемой частью настоящего Договора.',
    '1. SUBJECT OF THE CONTRACT\nThe Forwarder undertakes, for a fee and at the Customer’s expense, to arrange the carriage of the Customer’s cargo and to provide related services (forwarding, customs clearance, storage, insurance) on the basis of orders (transport orders), which form an integral part of this Contract.'],
  ['2. ЗАЯВКИ\nКаждая перевозка оформляется отдельной заявкой (транспортным заказом) с указанием маршрута, груза, сроков и стоимости. Заявка, подтверждённая Экспедитором, обязательна для обеих Сторон.',
    '2. ORDERS\nEach shipment is arranged under a separate order (transport order) stating the route, cargo, dates and price. An order confirmed by the Forwarder is binding on both Parties.'],
  ['3. СТОИМОСТЬ УСЛУГ И ПОРЯДОК РАСЧЁТОВ\nСтоимость услуг определяется согласованными ставками (Приложение № 1) и заявками. Оплата производится по счёту Экспедитора в срок, указанный в настоящем Договоре. Услуги по международной перевозке облагаются налогом на добавленную стоимость по ставке, установленной законодательством страны Экспедитора.',
    '3. PRICE AND PAYMENT\nThe price of the services is set by the agreed rates (Annex 1) and the orders. Payment is made against the Forwarder’s invoice within the term stated in this Contract. International transport services are subject to value added tax at the rate set by the law of the Forwarder’s country.'],
  ['4. ОБЯЗАННОСТИ СТОРОН\nЗаказчик своевременно предоставляет достоверные сведения о грузе и документы, необходимые для перевозки и таможенного оформления, и оплачивает услуги. Экспедитор организует перевозку с должной заботливостью, информирует Заказчика о движении груза и передаёт документы, подтверждающие оказание услуг.',
    '4. OBLIGATIONS OF THE PARTIES\nThe Customer provides, in good time, accurate cargo details and the documents needed for carriage and customs clearance, and pays for the services. The Forwarder arranges the carriage with due care, keeps the Customer informed of the movement of the cargo and hands over the documents that confirm the services rendered.'],
  ['5. ОТВЕТСТВЕННОСТЬ\nОтветственность Сторон определяется применимыми международными конвенциями (КДПГ, СМГС, Гаагско-Висбийские правила, Монреальская конвенция) и законодательством страны Экспедитора. Экспедитор не отвечает за убытки, вызванные неверными сведениями Заказчика или обстоятельствами непреодолимой силы.',
    '5. LIABILITY\nThe liability of the Parties is governed by the applicable international conventions (CMR, SMGS, the Hague-Visby Rules, the Montreal Convention) and the law of the Forwarder’s country. The Forwarder is not liable for losses caused by incorrect information from the Customer or by force majeure.'],
  ['6. ПОДТВЕРЖДЕНИЕ ОКАЗАНИЯ УСЛУГ\nОказание услуг подтверждается актом выполненных работ (оказанных услуг). Заказчик подписывает акт или направляет мотивированный отказ в течение пяти рабочих дней; при отсутствии ответа услуги считаются принятыми.',
    '6. CONFIRMATION OF SERVICES\nThe services are confirmed by an act of completed works (services rendered). The Customer signs the act or sends a reasoned refusal within five working days; failing a reply, the services are deemed accepted.'],
  ['7. СРОК ДЕЙСТВИЯ И РАЗРЕШЕНИЕ СПОРОВ\nДоговор действует в течение срока, указанного выше, и может быть продлён по соглашению Сторон. Споры разрешаются путём переговоров, а при недостижении согласия — в суде по месту нахождения Экспедитора. Договор составлен на русском и английском языках; при расхождениях преимущество имеет текст на русском языке.',
    '7. TERM AND DISPUTES\nThe Contract is valid for the term stated above and may be extended by agreement of the Parties. Disputes are settled by negotiation and, failing agreement, by the court at the Forwarder’s seat. The Contract is made in Russian and English; in case of discrepancy the Russian text prevails.'],
];
registerDocument('contract', 'contract_ru', async (ctx, id) => {
  const c = await getRecord(ctx, 'contract', id);
  const us = await seller(ctx, c);
  const p = await party(ctx, c.party_id);
  const customer = c.type !== 'Vendor';
  const two = (ru: string, en: string) => `<tr><td style="width:50%;white-space:pre-wrap">${esc(ru)}</td><td style="width:50%;white-space:pre-wrap">${esc(en)}</td></tr>`;
  const body = grid(4,
    box(customer ? bi('Экспедитор', 'Forwarder') : bi('Заказчик', 'Customer'), us.block(), 'tall s2'), box(customer ? bi('Заказчик', 'Customer') : bi('Исполнитель', 'Contractor'), partyBlock(p, { tax: true, contact: true }), 'tall s2'),
    box(bi('Наименование', 'Title'), esc(c.title), 's2'), box(bi('Действует с', 'Valid From'), date(c.valid_from)), box(bi('Действует по', 'Valid To'), `<strong>${date(c.valid_to)}</strong>`),
    box(bi('Срок оплаты, дней', 'Payment Terms, days'), esc(c.payment_terms_days)), box(bi('Свободные дни', 'Free Days'), esc(c.free_days)), box(bi('Обязательство по объёму', 'Volume Commitment'), esc(c.commitment)), box(bi('Номер у контрагента', 'Their Contract No.'), esc(c.party_ref)),
  ) + `<table><thead><tr><th>Русский</th><th>English</th></tr></thead><tbody>${CLAUSES.map(([ru, en]) => two(ru, en)).join('')}</tbody></table>`
    + (c.terms ? `<div class="lbl">${esc(bi('Особые условия', 'Special Terms'))}</div><div class="note small">${esc(c.terms)}</div>` : '')
    + `<div class="lbl">${esc(bi('Приложение № 1. Согласованные ставки', 'Annex 1. Agreed Rates'))}</div>`
    + table([
      { label: bi('Вид', 'Mode'), value: (r) => esc([r.mode, r.load_type].filter(Boolean).join(' ')) }, { label: bi('Откуда', 'From'), value: (r) => esc(r.origin_id__label) || esc(bi('любой', 'any')) },
      { label: bi('Куда', 'To'), value: (r) => esc(r.destination_id__label) || esc(bi('любой', 'any')) }, { label: bi('Услуга', 'Charge'), value: (r) => esc(r.charge_code_id__label) + (r.container_type_id__label ? ` (${esc(r.container_type_id__label)})` : '') },
      { label: bi('База', 'Basis'), value: (r) => esc(r.basis) }, { label: bi('Валюта', 'Currency'), value: (r) => esc(r.currency_id__label), align: 'center' }, { label: bi('Ставка', 'Rate'), value: (r) => num(r.rate), align: 'right' },
    ], c.children.rates ?? [])
    + signs([`${customer ? bi('Экспедитор', 'Forwarder') : bi('Заказчик', 'Customer')}: ${us.name}`, us.director], [`${customer ? bi('Заказчик', 'Customer') : bi('Исполнитель', 'Contractor')}: ${p?.name ?? ''}`, '']);
  return page(ctx, bi('Договор транспортной экспедиции', 'Freight Forwarding Contract'), c.number, body, { draft: c.status === 'Draft' });
});

extend('invoice', { docs: [{ key: 'invoice_ru', label: 'Invoice (Russian / English)', portal: true }] });
extend('quotation', { docs: [{ key: 'quotation_ru', label: 'Quotation (Russian / English)', portal: true }] });
extend('contract', { docs: [{ key: 'contract_ru', label: 'Contract (Russian / English)' }] });
