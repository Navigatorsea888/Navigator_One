// Country rules for working time, leave and public holidays, kept as data in the country packs (core/packs.ts) under
// the part "hrtime". Nothing here is used as a constant by the logic: the holiday calendars and leave types are copied
// into tables an HR officer can edit (Public Holidays, Leave Types), and the overtime rules are read from the pack
// each time a timesheet is checked.
//
// Sources, as far as they could be checked without going online (verify with a local labour lawyer before relying
// on them for a dispute): Kazakhstan — Labour Code of 23 November 2015 (art. 68, 76, 77, 85, 88–91, 97–99, 108–110)
// and the Law "On Holidays in the Republic of Kazakhstan"; Uzbekistan — Labour Code in force from 30 April 2023;
// United Arab Emirates — Federal Decree-Law No. 33 of 2021 and its Executive Regulations; India — the three national
// holidays, the Maharashtra Shops and Establishments Act 2017 and the Maternity Benefit Act (state rules differ).
// Dates of religious holidays follow the moon and are announced shortly before: they are marked "to confirm".
import { extendPack, packPart } from '../../core/packs.ts';

export interface OvertimeLimit { per: 'day' | 'month' | 'quarter' | 'year'; hours: number }
export interface PackHoliday { date: string; name: string; to_confirm?: boolean }
export interface PackLeaveType {
  code: string; name: string; kind: 'Annual' | 'Additional' | 'Unpaid' | 'Sick' | 'Maternity' | 'Study' | 'Casual' | 'Other';
  paid: boolean; days_per_year: number | null; counting: 'Calendar days' | 'Working days'; exclude_holidays: boolean;
  accrual: 'Monthly' | 'Yearly in advance' | 'None'; for_all: boolean;
  /** most days that may be taken into the next year (null = no limit) */
  carry_over_max: number | null; allow_negative: boolean; basis: string;
}
export interface HrPack {
  /** days of the week that are days off in the standard calendar: 0 Sunday … 6 Saturday */
  weekend: number[]; week_hours: number;
  night: { from: string; to: string };
  overtime: { rate: number; holiday_rate: number; night_rate: number; limits: OvertimeLimit[]; basis: string };
  /** a holiday that falls on a day off moves that day off to the next working day */
  transfer_weekend_holidays: boolean;
  /** MM-DD → name, the same every year */
  fixed_holidays: [md: string, name: string][];
  /** holidays whose date changes from year to year */
  movable_holidays: Record<number, PackHoliday[]>;
  /** fixed-date days off that are not moved when they fall on a weekend (MM-DD) */
  no_transfer?: string[];
  leave_types: PackLeaveType[];
  /** letter codes printed on the timesheet, by day type (plus Night, Overtime and Work on a Day Off) */
  codes: Record<string, string>;
  /** working days after the return from a trip within which the advance report is due */
  advance_report_days: number;
}

/** The табель codes used across the CIS (form T-13 tradition). */
const CIS_CODES: Record<string, string> = {
  Work: 'Я', Night: 'Н', Overtime: 'С', 'Work on a Day Off': 'РВ', Rest: 'В', 'Public Holiday': 'П', Leave: 'ОТ', 'Unpaid Leave': 'ДО', Sick: 'Б', 'Maternity Leave': 'Р',
  'Study Leave': 'У', 'Business Trip': 'К', 'Rotation Off': 'МО', Travel: 'ДП', Absence: 'НН',
};
const LATIN_CODES: Record<string, string> = {
  Work: 'W', Night: 'N', Overtime: 'OT', 'Work on a Day Off': 'WO', Rest: 'R', 'Public Holiday': 'PH', Leave: 'AL', 'Unpaid Leave': 'UL', Sick: 'SL', 'Maternity Leave': 'ML',
  'Study Leave': 'ST', 'Business Trip': 'BT', 'Rotation Off': 'RO', Travel: 'TR', Absence: 'A',
};
const lt = (code: string, name: string, kind: PackLeaveType['kind'], o: Partial<PackLeaveType> & { basis: string }): PackLeaveType => ({
  code, name, kind, paid: kind !== 'Unpaid', days_per_year: null, counting: 'Calendar days', exclude_holidays: false, accrual: 'None', for_all: false, carry_over_max: null, allow_negative: false, ...o,
});
// Estimated dates of the holidays that follow the lunar calendar.
const EID_FITR = { 2026: '2026-03-20', 2027: '2027-03-10' }, EID_ADHA = { 2026: '2026-05-27', 2027: '2027-05-16' };
const plus = (date: string, n: number) => { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

const KZ: HrPack = {
  weekend: [6, 0], week_hours: 40, night: { from: '22:00', to: '06:00' },
  overtime: {
    rate: 1.5, holiday_rate: 1.5, night_rate: 1.5,
    limits: [{ per: 'day', hours: 2 }, { per: 'month', hours: 12 }, { per: 'year', hours: 120 }],
    basis: 'Labour Code of Kazakhstan: overtime no more than 2 hours a day, 12 a month and 120 a year (art. 77); overtime, work on holidays and days off, and night hours (22:00–06:00) are each paid at no less than 1.5 times the rate (art. 108, 109, 110).',
  },
  transfer_weekend_holidays: true,
  fixed_holidays: [
    ['01-01', 'New Year'], ['01-02', 'New Year (second day)'], ['01-07', 'Orthodox Christmas'], ['03-08', 'International Women’s Day'],
    ['03-21', 'Nauryz Meiramy'], ['03-22', 'Nauryz Meiramy (second day)'], ['03-23', 'Nauryz Meiramy (third day)'], ['05-01', 'Day of Unity of the People of Kazakhstan'],
    ['05-07', 'Defender of the Fatherland Day'], ['05-09', 'Victory Day'], ['07-06', 'Capital Day'], ['08-30', 'Constitution Day'], ['10-25', 'Republic Day'], ['12-16', 'Independence Day'],
  ],
  no_transfer: ['01-07'], // a day off, not a public holiday in the sense of the Law on Holidays: it does not move
  movable_holidays: {
    2026: [{ date: EID_ADHA[2026], name: 'Kurban Ait (first day)', to_confirm: true }],
    2027: [{ date: EID_ADHA[2027], name: 'Kurban Ait (first day)', to_confirm: true }],
  },
  leave_types: [
    lt('ANNUAL', 'Annual Paid Leave', 'Annual', { days_per_year: 24, accrual: 'Monthly', exclude_holidays: true, for_all: true, basis: 'Labour Code art. 88: no less than 24 calendar days; art. 91: public holidays within the leave are not counted' }),
    lt('ADDITIONAL', 'Additional Paid Leave', 'Additional', { days_per_year: 6, accrual: 'Monthly', exclude_holidays: true, basis: 'Labour Code art. 89: no less than 6 calendar days for heavy or hazardous work and for employees with a disability of group 1 or 2' }),
    lt('UNPAID', 'Unpaid Leave', 'Unpaid', { basis: 'Labour Code art. 97: by agreement; up to 5 calendar days for a marriage, a birth or a funeral' }),
    lt('SICK', 'Sick Leave', 'Sick', { basis: 'Labour Code art. 133: on a sick-leave certificate, paid by the employer within the legal cap' }),
    lt('MATERNITY', 'Maternity Leave', 'Maternity', { days_per_year: 126, basis: 'Labour Code art. 99: 70 calendar days before and 56 after the birth' }),
    lt('STUDY', 'Study Leave', 'Study', { basis: 'Labour Code art. 98: for exams and the defence of a diploma, paid as the employment contract says' }),
  ],
  codes: CIS_CODES, advance_report_days: 3,
};

const UZ: HrPack = {
  weekend: [6, 0], week_hours: 40, night: { from: '22:00', to: '06:00' },
  overtime: {
    rate: 2, holiday_rate: 2, night_rate: 1.5, limits: [{ per: 'day', hours: 2 }, { per: 'year', hours: 120 }],
    basis: 'Labour Code of Uzbekistan (2023): overtime no more than 4 hours over two days running and 120 hours a year; overtime and work on days off and holidays are paid at no less than double, night hours (22:00–06:00) at no less than 1.5 times.',
  },
  transfer_weekend_holidays: true,
  fixed_holidays: [
    ['01-01', 'New Year'], ['03-08', 'Women’s Day'], ['03-21', 'Navruz'], ['05-09', 'Day of Remembrance and Honour'], ['09-01', 'Independence Day'],
    ['10-01', 'Teachers’ and Mentors’ Day'], ['12-08', 'Constitution Day'],
  ],
  movable_holidays: {
    2026: [{ date: EID_FITR[2026], name: 'Ramazon Hayit (Eid al-Fitr)', to_confirm: true }, { date: EID_ADHA[2026], name: 'Qurbon Hayit (Eid al-Adha)', to_confirm: true }],
    2027: [{ date: EID_FITR[2027], name: 'Ramazon Hayit (Eid al-Fitr)', to_confirm: true }, { date: EID_ADHA[2027], name: 'Qurbon Hayit (Eid al-Adha)', to_confirm: true }],
  },
  leave_types: [
    lt('ANNUAL', 'Annual Paid Leave', 'Annual', { days_per_year: 21, accrual: 'Monthly', exclude_holidays: true, for_all: true, basis: 'Labour Code (2023): no less than 21 calendar days; public holidays within the leave are not counted' }),
    lt('ADDITIONAL', 'Additional Paid Leave', 'Additional', { days_per_year: 7, accrual: 'Monthly', exclude_holidays: true, basis: 'Labour Code: for unfavourable or special working conditions, as the contract or collective agreement says' }),
    lt('UNPAID', 'Unpaid Leave', 'Unpaid', { basis: 'Labour Code: by agreement of the employee and the employer' }),
    lt('SICK', 'Sick Leave', 'Sick', { basis: 'On a sick-leave certificate' }),
    lt('MATERNITY', 'Maternity Leave', 'Maternity', { days_per_year: 126, basis: 'Labour Code: 70 calendar days before and 56 after the birth' }),
    lt('STUDY', 'Study Leave', 'Study', { basis: 'Labour Code: for employees who study alongside work' }),
  ],
  codes: CIS_CODES, advance_report_days: 3,
};

const AE: HrPack = {
  weekend: [6, 0], week_hours: 48, night: { from: '22:00', to: '04:00' },
  overtime: {
    rate: 1.25, holiday_rate: 1.5, night_rate: 1.5, limits: [{ per: 'day', hours: 2 }],
    basis: 'UAE Federal Decree-Law 33 of 2021, art. 19 and 28: overtime no more than 2 hours a day (144 working hours in any three weeks); paid at the basic wage plus 25%, or plus 50% between 22:00 and 04:00; work on the rest day or a public holiday earns a day in lieu or the basic wage plus 50%.',
  },
  transfer_weekend_holidays: false,
  fixed_holidays: [['01-01', 'New Year’s Day'], ['12-02', 'Eid Al Etihad (National Day)'], ['12-03', 'Eid Al Etihad (National Day, second day)']],
  movable_holidays: Object.fromEntries(([2026, 2027] as const).map((y) => [y, [
    ...[0, 1, 2].map((i) => ({ date: plus(EID_FITR[y], i), name: `Eid Al Fitr (day ${i + 1})`, to_confirm: true })),
    { date: plus(EID_ADHA[y], -1), name: 'Arafat Day', to_confirm: true },
    ...[0, 1, 2].map((i) => ({ date: plus(EID_ADHA[y], i), name: `Eid Al Adha (day ${i + 1})`, to_confirm: true })),
    { date: y === 2026 ? '2026-06-17' : '2027-06-06', name: 'Islamic New Year', to_confirm: true },
    { date: y === 2026 ? '2026-08-25' : '2027-08-15', name: 'Prophet Mohammed’s Birthday', to_confirm: true },
  ]])),
  leave_types: [
    lt('ANNUAL', 'Annual Leave', 'Annual', { days_per_year: 30, accrual: 'Monthly', for_all: true, carry_over_max: 15, basis: 'Decree-Law 33 of 2021 art. 29: 30 days a year (2 days a month in the first year after six months of service); no more than half may be carried over' }),
    lt('PARENTAL', 'Parental Leave', 'Additional', { days_per_year: 5, counting: 'Working days', basis: 'Art. 32: 5 working days within six months of the birth' }),
    lt('UNPAID', 'Unpaid Leave', 'Unpaid', { basis: 'By agreement with the employer' }),
    lt('SICK', 'Sick Leave', 'Sick', { days_per_year: 90, accrual: 'Yearly in advance', for_all: true, carry_over_max: 0, basis: 'Art. 31: up to 90 days a year after probation — 15 on full pay, 30 on half pay, the rest unpaid' }),
    lt('MATERNITY', 'Maternity Leave', 'Maternity', { days_per_year: 60, basis: 'Art. 30: 60 days — 45 on full pay and 15 on half pay' }),
    lt('STUDY', 'Study Leave', 'Study', { days_per_year: 10, counting: 'Working days', basis: 'Art. 32: 10 working days a year for exams, after two years of service' }),
  ],
  codes: LATIN_CODES, advance_report_days: 5,
};

const IN: HrPack = {
  weekend: [6, 0], week_hours: 48, night: { from: '22:00', to: '06:00' },
  overtime: {
    rate: 2, holiday_rate: 2, night_rate: 1, limits: [{ per: 'quarter', hours: 125 }],
    basis: 'India: overtime is paid at twice the ordinary rate (Factories Act s. 59; state Shops and Establishments Acts). Maharashtra allows up to 125 overtime hours in three months; other states differ — check the Act of the state the office is in.',
  },
  transfer_weekend_holidays: false,
  fixed_holidays: [['01-26', 'Republic Day'], ['05-01', 'Maharashtra Day / Labour Day (state holiday)'], ['08-15', 'Independence Day'], ['10-02', 'Gandhi Jayanti'], ['12-25', 'Christmas Day']],
  movable_holidays: {
    2026: [
      { date: '2026-03-04', name: 'Holi', to_confirm: true }, { date: '2026-03-21', name: 'Eid al-Fitr (Ramzan Id)', to_confirm: true }, { date: '2026-04-03', name: 'Good Friday', to_confirm: true },
      { date: '2026-09-14', name: 'Ganesh Chaturthi', to_confirm: true }, { date: '2026-10-20', name: 'Dussehra', to_confirm: true }, { date: '2026-11-08', name: 'Diwali', to_confirm: true },
    ],
    2027: [
      { date: '2027-03-11', name: 'Eid al-Fitr (Ramzan Id)', to_confirm: true }, { date: '2027-03-22', name: 'Holi', to_confirm: true }, { date: '2027-03-26', name: 'Good Friday', to_confirm: true },
      { date: '2027-09-04', name: 'Ganesh Chaturthi', to_confirm: true }, { date: '2027-10-09', name: 'Dussehra', to_confirm: true }, { date: '2027-10-29', name: 'Diwali', to_confirm: true },
    ],
  },
  leave_types: [
    lt('ANNUAL', 'Privilege (Earned) Leave', 'Annual', { days_per_year: 21, counting: 'Working days', exclude_holidays: true, accrual: 'Monthly', for_all: true, carry_over_max: 45, basis: 'State Shops and Establishments Act and company policy; unused leave is carried over up to 45 days' }),
    lt('CASUAL', 'Casual Leave', 'Casual', { days_per_year: 8, counting: 'Working days', exclude_holidays: true, accrual: 'Yearly in advance', for_all: true, carry_over_max: 0, basis: 'State Shops and Establishments Act: lapses at the end of the year' }),
    lt('SICK', 'Sick Leave', 'Sick', { days_per_year: 12, counting: 'Working days', exclude_holidays: true, accrual: 'Yearly in advance', for_all: true, carry_over_max: 0, basis: 'State Shops and Establishments Act and company policy' }),
    lt('UNPAID', 'Leave Without Pay', 'Unpaid', { basis: 'By agreement with the employer' }),
    lt('MATERNITY', 'Maternity Leave', 'Maternity', { days_per_year: 182, basis: 'Maternity Benefit Act 1961 (amended 2017): 26 weeks' }),
    lt('STUDY', 'Study Leave', 'Study', { basis: 'Company policy' }),
  ],
  codes: LATIN_CODES, advance_report_days: 5,
};

extendPack('KZ', 'hrtime', KZ);
extendPack('UZ', 'hrtime', UZ);
extendPack('AE', 'hrtime', AE);
extendPack('IN', 'hrtime', IN);

/** What applies where no pack says otherwise: a Monday-to-Friday week of 40 hours, no legal premium known. */
const FALLBACK: HrPack = {
  weekend: [6, 0], week_hours: 40, night: { from: '22:00', to: '06:00' }, overtime: { rate: 1, holiday_rate: 1, night_rate: 1, limits: [], basis: 'No working-time rules are held for this country. Add them to its country pack.' },
  transfer_weekend_holidays: false, fixed_holidays: [], movable_holidays: {}, leave_types: [], codes: LATIN_CODES, advance_report_days: 5,
};
export const hrPack = (countryCode: string | null | undefined): HrPack => packPart<HrPack>(countryCode, 'hrtime') ?? FALLBACK;
export const HR_PACK_COUNTRIES = ['KZ', 'UZ', 'AE', 'IN'];
export const HOLIDAY_YEARS = [2026, 2027];

/** The holidays of one country and year as the pack gives them, with the days off in lieu worked out by the country's rule. */
export function packHolidays(countryCode: string, year: number): { date: string; name: string; kind: 'Public Holiday' | 'Day Off in Lieu'; to_confirm: boolean }[] {
  const p = hrPack(countryCode);
  const out: { date: string; name: string; kind: 'Public Holiday' | 'Day Off in Lieu'; to_confirm: boolean }[] = [];
  const noMove = new Set(p.no_transfer ?? []);
  const all: (PackHoliday & { move: boolean })[] = [
    ...p.fixed_holidays.map(([md, name]) => ({ date: `${year}-${md}`, name, to_confirm: false, move: !noMove.has(md) })),
    ...(p.movable_holidays[year] ?? []).map((h) => ({ ...h, move: false })), // a movable date is confirmed by decree together with any day in lieu
  ].sort((a, b) => a.date.localeCompare(b.date));
  for (const h of all) if (!out.some((x) => x.date === h.date)) out.push({ date: h.date, name: h.name, kind: 'Public Holiday', to_confirm: !!h.to_confirm });
  if (p.transfer_weekend_holidays) {
    const taken = new Set(out.map((x) => x.date));
    for (const h of all.filter((x) => x.move)) {
      if (!p.weekend.includes(new Date(h.date + 'T00:00:00Z').getUTCDay())) continue;
      let d = plus(h.date, 1);
      while (taken.has(d) || p.weekend.includes(new Date(d + 'T00:00:00Z').getUTCDay())) d = plus(d, 1);
      taken.add(d);
      if (d.startsWith(String(year))) out.push({ date: d, name: `Day off in lieu of ${h.name}`, kind: 'Day Off in Lieu', to_confirm: false });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
