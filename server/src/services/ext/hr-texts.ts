// What differs by country in personnel work, kept in the country packs: the labour-law figures (working week, leave,
// probation, notice), the personal identification number and how it is checked, the deadline for registering an
// employment contract (ESUTD in Kazakhstan), the legal grounds for ending a contract, and the wording of the
// employment contract in each language. General code reads all of it through hrRules(countryCode).
import { extendPack, kzBinValid, packPart } from '../../core/packs.ts';

export type Lang = 'en' | 'ru' | 'kk';
export const LANG_NAMES: Record<Lang, string> = { en: 'English', ru: 'Russian', kk: 'Kazakh' };

/** One language of the employment contract. Words in {braces} are filled in from the employee record. */
export interface ContractText {
  title: string; number: string; city_date: string; preamble: string;
  clauses: [heading: string, text: string][];
  term_indefinite: string; term_fixed: string; probation_yes: string; probation_no: string; department: string;
  employer: string; employee: string; signature: string; company_id: string; person_id: string; id_doc: string; address: string;
}
export interface HrRules {
  work_hours_week: number; annual_leave_days: number; probation_months: number; probation_max_months: number;
  /** days of notice an employee gives when resigning */
  notice_days: number;
  /** the personal number of an employee (IIN, PINFL, Emirates ID…) */
  person_id?: { label: string; validate(v: string): string | null };
  /** the state register of employment contracts: how long the employer has to enter a contract, a change and a termination */
  esutd?: { name: string; register_within_working_days: number; amend_within_days: number; terminate_within_working_days: number; /** HR is reminded this many days before a deadline */ remind_days_before: number };
  /** legal ground offered for each way an employment ends */
  legal_grounds: Record<string, string>;
  /** language pairs the contract is printed in, first pair is the usual one */
  contract_pairs: [Lang, Lang][];
  contract: Partial<Record<Lang, ContractText>>;
  /** checklist tasks this country adds to every onboarding */
  onboarding_tasks: { task: string; category: string; owner_type: string; due_days: number; completes_when?: string }[];
}

const MONTHS: Record<Lang, string[]> = {
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  ru: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'],
  kk: ['қаңтар', 'ақпан', 'наурыз', 'сәуір', 'мамыр', 'маусым', 'шілде', 'тамыз', 'қыркүйек', 'қазан', 'қараша', 'желтоқсан'],
};
/** A date written out in the language of the document: 12 December 2026 · 12 декабря 2026 г. · 2026 жылғы 12 желтоқсан. */
export function longDate(lang: Lang, iso: any): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  if (!m) return '';
  const d = Number(m[3]), mon = MONTHS[lang][Number(m[2]) - 1] ?? '';
  return lang === 'en' ? `${d} ${mon} ${m[1]}` : lang === 'ru' ? `${d} ${mon} ${m[1]} г.` : `${m[1]} жылғы ${d} ${mon}`;
}
/** Replace {name} with its value; a name without a value becomes a blank to fill in by hand. */
export const fill = (text: string, values: Record<string, any>): string => text.replace(/\{(\w+)\}/g, (_m, k) => (values[k] == null || values[k] === '' ? '__________' : String(values[k])));

// ---------- the contract wording ----------
interface Law { law: string; law2: string; pay_rule: string; extra: string }
const en = (l: Law): ContractText => ({
  title: 'EMPLOYMENT CONTRACT', number: 'No.', city_date: '{city}, {date}',
  preamble: '{employer}{company_id}, represented by {director_title} {director} acting on the basis of the Charter (the “Employer”), and {employee}{person_id}{id_doc} (the “Employee”) have concluded this employment contract as follows:',
  clauses: [
    ['Subject of the Contract', 'The Employer hires the Employee for the position of {position}{department}. Place of work: {place}.'],
    ['Term of the Contract', 'The Employee starts work on {start}. {term}'],
    ['Probation Period', '{probation}'],
    ['Working Time and Rest', 'Working time is {hours} hours a week with two days off, according to the internal work rules of the Employer.'],
    ['Remuneration', `The Employee is paid a monthly salary of {salary} {currency} before taxes and other mandatory deductions. The salary is paid at least once a month, ${l.pay_rule}.`],
    ['Leave', 'The Employee is entitled to paid annual leave of {leave_days} calendar days.'],
    ['Rights and Obligations of the Parties', 'The Employee carries out the duties of the position personally and in good faith, follows the internal work rules, the labour safety and fire safety requirements, takes care of the property of the Employer and keeps commercial secrets confidential. The Employer provides the work and the working conditions agreed in this contract, pays the salary in full and on time, and provides safe working conditions and the tools, equipment and protective equipment the work needs.'],
    ['Amendment and Termination', `This contract may be amended or terminated on the grounds and in the manner set by ${l.law}.`],
    ['Final Provisions', `In everything not covered by this contract the parties follow ${l.law2}. The contract is made in two copies of equal legal force, one for each party.${l.extra}`],
  ],
  term_indefinite: 'The contract is concluded for an indefinite term.', term_fixed: 'The contract is concluded for a fixed term, until {end}.',
  probation_yes: 'A probation period of {months} month(s) is set from the first day of work.', probation_no: 'No probation period is set.',
  department: ', {department} department', employer: 'Employer', employee: 'Employee', signature: 'signature', company_id: 'Tax Reg. No.', person_id: 'Personal ID No.', id_doc: 'identity document', address: 'Address',
});
const ru = (l: Law): ContractText => ({
  title: 'ТРУДОВОЙ ДОГОВОР', number: '№', city_date: '{city}, {date}',
  preamble: '{employer}{company_id}, от имени которого на основании Устава действует {director_title} {director}, именуемое в дальнейшем «Работодатель», с одной стороны, и {employee}{person_id}{id_doc}, именуемый(-ая) в дальнейшем «Работник», с другой стороны, заключили настоящий трудовой договор о нижеследующем:',
  clauses: [
    ['Предмет договора', 'Работодатель принимает Работника на работу на должность {position}{department}. Место выполнения работы: {place}.'],
    ['Срок договора', 'Дата начала работы: {start}. {term}'],
    ['Испытательный срок', '{probation}'],
    ['Рабочее время и время отдыха', 'Продолжительность рабочего времени — {hours} часов в неделю с двумя выходными днями в соответствии с правилами трудового распорядка Работодателя.'],
    ['Оплата труда', `Работнику устанавливается должностной оклад в размере {salary} {currency} в месяц до удержания налогов и других обязательных платежей. Заработная плата выплачивается не реже одного раза в месяц, ${l.pay_rule}.`],
    ['Отпуск', 'Работнику предоставляется оплачиваемый ежегодный трудовой отпуск продолжительностью {leave_days} календарных дней.'],
    ['Права и обязанности сторон', 'Работник обязуется лично и добросовестно выполнять трудовые обязанности, соблюдать правила трудового распорядка, требования безопасности и охраны труда и пожарной безопасности, бережно относиться к имуществу Работодателя и не разглашать коммерческую тайну. Работодатель обязуется предоставить работу и условия труда, предусмотренные договором, своевременно и в полном размере выплачивать заработную плату, обеспечить безопасные условия труда, необходимые инструменты, оборудование и средства индивидуальной защиты.'],
    ['Изменение и прекращение договора', `Договор может быть изменён или прекращён по основаниям и в порядке, предусмотренным ${l.law}.`],
    ['Заключительные положения', `Во всём, что не предусмотрено настоящим договором, стороны руководствуются ${l.law2}. Договор составлен в двух экземплярах, имеющих одинаковую юридическую силу, по одному для каждой из сторон.${l.extra}`],
  ],
  term_indefinite: 'Договор заключён на неопределённый срок.', term_fixed: 'Договор заключён на определённый срок — до {end}.',
  probation_yes: 'Работнику устанавливается испытательный срок продолжительностью {months} мес. с первого дня работы.', probation_no: 'Испытательный срок не устанавливается.',
  department: ', подразделение: {department}', employer: 'Работодатель', employee: 'Работник', signature: 'подпись', company_id: 'налоговый номер', person_id: 'личный номер', id_doc: 'документ, удостоверяющий личность', address: 'Адрес',
});
const kk = (l: Law): ContractText => ({
  title: 'ЕҢБЕК ШАРТЫ', number: '№', city_date: '{city}, {date}',
  preamble: 'Бұдан әрі «Жұмыс беруші» деп аталатын {employer}{company_id}, оның атынан Жарғы негізінде {director_title} {director} әрекет етеді, бір тараптан, және бұдан әрі «Жұмыскер» деп аталатын {employee}{person_id}{id_doc}, екінші тараптан, төмендегілер туралы осы еңбек шартын жасасты:',
  clauses: [
    ['Шарттың мәні', 'Жұмыс беруші Жұмыскерді {position} лауазымына{department} жұмысқа қабылдайды. Жұмыс орны: {place}.'],
    ['Шарттың мерзімі', 'Жұмыстың басталу күні: {start}. {term}'],
    ['Сынақ мерзімі', '{probation}'],
    ['Жұмыс уақыты және тынығу уақыты', 'Жұмыс уақытының ұзақтығы — Жұмыс берушінің еңбек тәртіптемесі қағидаларына сәйкес екі демалыс күнімен аптасына {hours} сағат.'],
    ['Еңбекке ақы төлеу', `Жұмыскерге салықтар мен басқа да міндетті төлемдер ұсталғанға дейін айына {salary} {currency} мөлшерінде лауазымдық айлықақы белгіленеді. Жалақы айына кемінде бір рет, ${l.pay_rule} төленеді.`],
    ['Демалыс', 'Жұмыскерге ұзақтығы {leave_days} күнтізбелік күн болатын жыл сайынғы ақы төленетін еңбек демалысы беріледі.'],
    ['Тараптардың құқықтары мен міндеттері', 'Жұмыскер еңбек міндеттерін жеке өзі және адал орындауға, еңбек тәртіптемесі қағидаларын, еңбек қауіпсіздігі және еңбекті қорғау, өрт қауіпсіздігі талаптарын сақтауға, Жұмыс берушінің мүлкіне ұқыпты қарауға және коммерциялық құпияны жария етпеуге міндеттенеді. Жұмыс беруші шартта көзделген жұмысты және еңбек жағдайларын беруге, жалақыны уақтылы және толық мөлшерде төлеуге, қауіпсіз еңбек жағдайларын, қажетті құралдарды, жабдықты және жеке қорғаныш құралдарын қамтамасыз етуге міндеттенеді.'],
    ['Шартты өзгерту және тоқтату', `Шарт ${l.law} көзделген негіздер бойынша және тәртіппен өзгертілуі немесе тоқтатылуы мүмкін.`],
    ['Қорытынды ережелер', `Осы шартта көзделмеген барлық мәселелер бойынша тараптар ${l.law2} басшылыққа алады. Шарт бірдей заңды күші бар екі данада, әр тарап үшін бір данадан жасалды.${l.extra}`],
  ],
  term_indefinite: 'Шарт белгіленбеген мерзімге жасалды.', term_fixed: 'Шарт белгіленген мерзімге — {end} дейін жасалды.',
  probation_yes: 'Жұмыскерге жұмыстың бірінші күнінен бастап {months} ай сынақ мерзімі белгіленеді.', probation_no: 'Сынақ мерзімі белгіленбейді.',
  department: ' ({department} бөлімі)', employer: 'Жұмыс беруші', employee: 'Жұмыскер', signature: 'қолы', company_id: 'БСН', person_id: 'ЖСН', id_doc: 'жеке басын куәландыратын құжат', address: 'Мекенжайы',
});

/** Where a country has no pack of its own: general wording that names no particular law. */
const GENERAL: HrRules = {
  work_hours_week: 40, annual_leave_days: 21, probation_months: 3, probation_max_months: 6, notice_days: 30,
  legal_grounds: {}, contract_pairs: [['ru', 'en']], onboarding_tasks: [],
  contract: {
    en: en({ law: 'the labour law of the country of work', law2: 'the labour law of the country of work', pay_rule: 'on the dates set by the rules of the Employer', extra: '' }),
    ru: ru({ law: 'трудовым законодательством страны выполнения работы', law2: 'трудовым законодательством страны выполнения работы', pay_rule: 'в сроки, установленные актами Работодателя', extra: '' }),
  },
};

const digits = (v: string) => String(v).replace(/[\s-]/g, '');
const KZ_LAW_EN = 'the Labour Code of the Republic of Kazakhstan';
extendPack('KZ', 'hr', {
  work_hours_week: 40, annual_leave_days: 24, probation_months: 3, probation_max_months: 6, notice_days: 30,
  person_id: { label: 'IIN', validate: (v: string) => (kzBinValid(v) ? null : 'An IIN is 12 digits and this one does not pass the check digit') },
  esutd: { name: 'ESUTD (Unified System of Employment Contracts)', register_within_working_days: 5, amend_within_days: 15, terminate_within_working_days: 3, remind_days_before: 2 },
  legal_grounds: {
    Resignation: `Article 56 of ${KZ_LAW_EN} (termination at the employee’s initiative)`,
    'Termination by Employer': `Article 52 of ${KZ_LAW_EN} (termination at the employer’s initiative)`,
    'End of Contract': `Article 51 of ${KZ_LAW_EN} (expiry of the contract term)`,
    'Mutual Agreement': `Article 50 of ${KZ_LAW_EN} (agreement of the parties)`,
  },
  contract_pairs: [['ru', 'en'], ['kk', 'ru']],
  contract: {
    en: { ...en({ law: KZ_LAW_EN, law2: KZ_LAW_EN, pay_rule: 'no later than the first ten days of the following month', extra: ' The Employer enters the details of this contract in the Unified System of Employment Contracts (ESUTD).' }), company_id: 'BIN', person_id: 'IIN' },
    ru: { ...ru({ law: 'Трудовым кодексом Республики Казахстан', law2: 'Трудовым кодексом Республики Казахстан', pay_rule: 'не позднее первой декады следующего месяца', extra: ' Работодатель вносит сведения о договоре в Единую систему учёта трудовых договоров (ЕСУТД).' }), company_id: 'БИН', person_id: 'ИИН' },
    kk: kk({ law: 'Қазақстан Республикасының Еңбек кодексінде', law2: 'Қазақстан Республикасының Еңбек кодексін', pay_rule: 'келесі айдың бірінші онкүндігінен кешіктірілмей', extra: ' Жұмыс беруші шарт туралы мәліметтерді Еңбек шарттарын есепке алудың бірыңғай жүйесіне (ЕШЕБЖ) енгізеді.' }),
  },
  onboarding_tasks: [
    { task: 'Register the employment contract in ESUTD and record the registration number and date', category: 'Registration', owner_type: 'HR', due_days: 7, completes_when: 'Contract Registered' },
    { task: 'Collect the identity card, IIN and the pension and social insurance details', category: 'Documents', owner_type: 'HR', due_days: 0 },
  ],
} satisfies HrRules);
extendPack('UZ', 'hr', {
  work_hours_week: 40, annual_leave_days: 21, probation_months: 3, probation_max_months: 3, notice_days: 14,
  person_id: { label: 'PINFL', validate: (v: string) => (/^\d{14}$/.test(digits(v)) ? null : 'A PINFL is 14 digits') },
  legal_grounds: { Resignation: 'Termination at the employee’s initiative under the Labour Code of the Republic of Uzbekistan', 'Mutual Agreement': 'Agreement of the parties under the Labour Code of the Republic of Uzbekistan' },
  contract_pairs: [['ru', 'en']],
  contract: {
    en: { ...en({ law: 'the Labour Code of the Republic of Uzbekistan', law2: 'the Labour Code of the Republic of Uzbekistan', pay_rule: 'on the dates set by the rules of the Employer', extra: '' }), company_id: 'INN', person_id: 'PINFL' },
    ru: { ...ru({ law: 'Трудовым кодексом Республики Узбекистан', law2: 'Трудовым кодексом Республики Узбекистан', pay_rule: 'в сроки, установленные актами Работодателя', extra: '' }), company_id: 'ИНН', person_id: 'ПИНФЛ' },
  },
  onboarding_tasks: [],
} satisfies HrRules);
extendPack('AE', 'hr', {
  work_hours_week: 48, annual_leave_days: 30, probation_months: 6, probation_max_months: 6, notice_days: 30,
  person_id: { label: 'Emirates ID', validate: (v: string) => (/^784\d{12}$/.test(digits(v)) ? null : 'An Emirates ID is 15 digits and starts with 784') },
  legal_grounds: {}, contract_pairs: [['ru', 'en']],
  contract: { en: { ...en({ law: 'the labour law of the United Arab Emirates', law2: 'the labour law of the United Arab Emirates', pay_rule: 'on the dates set by the rules of the Employer', extra: '' }), company_id: 'TRN', person_id: 'Emirates ID' } },
  onboarding_tasks: [{ task: 'Apply for the work permit, residence visa and Emirates ID', category: 'Registration', owner_type: 'HR', due_days: 14 }],
} satisfies HrRules);
extendPack('IN', 'hr', {
  work_hours_week: 48, annual_leave_days: 21, probation_months: 6, probation_max_months: 6, notice_days: 30,
  person_id: { label: 'PAN', validate: (v: string) => (/^[A-Z]{5}\d{4}[A-Z]$/i.test(digits(v)) ? null : 'A PAN is 10 characters: five letters, four digits and a letter') },
  legal_grounds: {}, contract_pairs: [['ru', 'en']],
  contract: { en: { ...en({ law: 'the labour laws of India', law2: 'the labour laws of India', pay_rule: 'on the dates set by the rules of the Employer', extra: '' }), company_id: 'GSTIN', person_id: 'PAN' } },
  onboarding_tasks: [{ task: 'Collect the PAN, Aadhaar and provident fund (UAN) details', category: 'Documents', owner_type: 'HR', due_days: 0 }],
} satisfies HrRules);

/** The personnel rules of a country: its pack where it has one, general figures and wording otherwise. */
export function hrRules(countryCode: string | null | undefined): HrRules {
  const p = packPart<HrRules>(countryCode, 'hr');
  return p ? { ...GENERAL, ...p, contract: { ...GENERAL.contract, ...p.contract } } : GENERAL;
}
/** Every language pair some country prints the contract in, with the countries that use it (none = everywhere). */
export function contractPairs(codes: string[]): { a: Lang; b: Lang; countries: string[] }[] {
  const out = new Map<string, { a: Lang; b: Lang; countries: string[] }>();
  out.set('ru_en', { a: 'ru', b: 'en', countries: [] });
  for (const c of codes) for (const [a, b] of packPart<HrRules>(c, 'hr')?.contract_pairs ?? []) {
    const k = `${a}_${b}`;
    if (k === 'ru_en') continue;
    if (!out.has(k)) out.set(k, { a, b, countries: [] });
    out.get(k)!.countries.push(c);
  }
  return [...out.values()];
}

// ---------- personnel orders, the certificate of employment and the offer letter (Russian / English) ----------
export const ORDER_TEXT: Record<string, { ru: [subtitle: string, text: string]; en: [subtitle: string, text: string] }> = {
  Hiring: {
    ru: ['о приёме на работу', 'Принять {employee} на работу на должность {position}{department} с {effective} с должностным окладом {salary} {currency} в месяц.'],
    en: ['on hiring', 'To hire {employee} for the position of {position}{department} from {effective} with a monthly salary of {salary} {currency}.'],
  },
  Transfer: {
    ru: ['о переводе на другую работу', 'Перевести {employee} с должности {from_position}{from_department} на должность {position}{department} с {effective}.'],
    en: ['on transfer', 'To transfer {employee} from the position of {from_position}{from_department} to the position of {position}{department} from {effective}.'],
  },
  Leave: {
    ru: ['о предоставлении отпуска', 'Предоставить {employee}, {position}, отпуск ({leave_type}) продолжительностью {days} календарных дней с {effective} по {to}.'],
    en: ['on granting leave', 'To grant {employee}, {position}, leave ({leave_type}) of {days} calendar day(s) from {effective} to {to}.'],
  },
  Dismissal: {
    ru: ['о прекращении трудового договора', 'Прекратить трудовой договор с {employee}, {position}, {effective}. Основание прекращения: {ground}.'],
    en: ['on termination of the employment contract', 'To terminate the employment contract with {employee}, {position}, on {effective}. Ground: {ground}.'],
  },
  'Salary Change': {
    ru: ['об изменении оплаты труда', 'Установить {employee}, {position}, должностной оклад в размере {salary} {currency} в месяц с {effective}.'],
    en: ['on a change of salary', 'To set the monthly salary of {employee}, {position}, at {salary} {currency} from {effective}.'],
  },
  Other: { ru: ['по личному составу', '{employee}, {position}.'], en: ['on personnel', '{employee}, {position}.'] },
};
export const ORDER_WORDS = {
  ru: { title: 'ПРИКАЗ', basis: 'Основание', read: 'С приказом ознакомлен(а)', department: ', подразделение: {department}', signature: 'подпись', date: 'дата' },
  en: { title: 'ORDER', basis: 'Basis', read: 'Read and understood by the employee', department: ', {department} department', signature: 'signature', date: 'date' },
};
export const CERTIFICATE_TEXT = {
  ru: { title: 'СПРАВКА С МЕСТА РАБОТЫ', body: 'Настоящая справка подтверждает, что {employee}{person_id} работает в {employer} с {start} по настоящее время в должности {position}{department}.', salary: 'Должностной оклад составляет {salary} {currency} в месяц.', purpose: 'Справка выдана для предъявления: {to}.', anywhere: 'по месту требования', department: ', подразделение: {department}' },
  en: { title: 'CERTIFICATE OF EMPLOYMENT', body: 'This is to certify that {employee}{person_id} has been employed by {employer} since {start} and at present holds the position of {position}{department}.', salary: 'The monthly salary is {salary} {currency}.', purpose: 'This certificate is issued for presentation to: {to}.', anywhere: 'whom it may concern', department: ', {department} department' },
};
