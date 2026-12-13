// Metadata contract shared by the server (which defines entities) and the web client (which renders them).

export type FieldType = 'string' | 'text' | 'int' | 'number' | 'money' | 'date' | 'datetime' | 'bool' | 'enum' | 'ref' | 'json';

export interface FieldMeta {
  name: string;
  label: string;
  type: FieldType;
  required?: boolean;
  unique?: boolean;
  /** literal default, or one of $today $now $user $branch $baseCurrency */
  default?: any;
  options?: string[];
  ref?: string;
  /** static filter applied to lookups for this ref, e.g. { is_customer: true } */
  refFilter?: Record<string, any>;
  /** copy values from the selected ref record: { targetField: sourceFieldOnRef } */
  autofill?: Record<string, string>;
  readOnly?: boolean;
  /** arithmetic formula over the same row (see shared/formula.ts) */
  formula?: string;
  /** formula field that still accepts typed input (the formula decides when to keep it) */
  manual?: boolean;
  /** aggregate over child rows: sum(expr) */
  agg?: { child: string; expr: string };
  search?: boolean;
  filter?: boolean;
  /** hidden from customer-portal users (costs, margins) */
  internal?: boolean;
  help?: string;
  /** form grid span 1-4 */
  span?: number;
  /** column width in child grids / lists (px) */
  width?: number;
  showIf?: Condition;
  /** mandatory only while one of these conditions holds (in addition to `required`) */
  requiredIf?: Condition[];
  /** fields emptied when this one changes, because their choices depend on it */
  clears?: string[];
  /** only users who may edit this module can change the field; everyone else sees it locked */
  editModule?: string;
  /** the reference picker offers "New ..." and creates the record without leaving the form */
  quickCreate?: boolean;
  /** show a column total in lists */
  total?: boolean;
  /** never returned by the API (e.g. password hashes) */
  secret?: boolean;
  /** bookkeeping value: stored and returned, but never shown as a field or column */
  hidden?: boolean;
  /** a cost, margin or profit figure: kept from users whose role hides costs. Numeric fields named like one are flagged automatically; `false` opts out. */
  cost?: boolean;
}

/** `in`: the field holds one of these values. `filled`: the field holds any value (or none, when false). */
export interface Condition { field: string; in?: any[]; filled?: boolean }
export const holds = (c: Condition, row: any): boolean => {
  const v = row?.[c.field];
  const empty = v == null || v === '';
  if (c.filled !== undefined) return c.filled ? !empty : empty;
  return (c.in ?? []).includes(empty ? null : v) || (!!c.in?.includes(false) && empty);
};
export const isRequired = (f: FieldMeta, row: any): boolean => !!f.required || !!f.requiredIf?.some((c) => holds(c, row));
/** access level a user has to a module as a whole */
export const moduleLevel = (permissions: Record<string, number>, module: string): number => permissions[module] ?? permissions['*'] ?? 0;

export interface ChildMeta { name: string; entity: string; fk: string; label: string; tab?: string; internal?: boolean }
export interface ActionMeta {
  key: string; label: string; from?: string[]; to?: string; confirm?: string;
  /** minimum permission level: 2 write (default), 3 full */
  level?: number; style?: 'primary' | 'danger' | 'default';
  /** shown only while this holds for the record */
  showIf?: Condition;
  /** the level is checked against this module instead of the entity's own (e.g. a step only Finance may take) */
  module?: string;
}
export interface SectionMeta { title: string; tab?: string; fields: string[] }
export interface RelatedMeta { label: string; entity: string; fk: string; view?: string; defaults?: Record<string, string> }
/** A filter value of `$user` means the signed-in user. */
export interface ViewMeta { key: string; label: string; filter: Record<string, any>; defaults?: Record<string, any> }
export interface DocMeta { key: string; label: string; showIf?: { field: string; in: any[] }; /** customers signed in to the portal may print it */ portal?: boolean; /** a data file to download (EDI message, accounting export) rather than a page to print */ download?: boolean }

export interface EntityMeta {
  key: string;
  table: string;
  label: string;
  plural: string;
  module: string;
  /** field names concatenated to label a record */
  title: string[];
  fields: FieldMeta[];
  children?: ChildMeta[];
  isChild?: boolean;
  statusField?: string;
  actions?: ActionMeta[];
  /** statuses in which the record can no longer be edited */
  lockedStatuses?: string[];
  sections?: SectionMeta[];
  list?: string[];
  defaultSort?: string;
  related?: RelatedMeta[];
  views?: ViewMeta[];
  docs?: DocMeta[];
  board?: boolean;
  singleton?: boolean;
  readOnly?: boolean;
  /** field holding the organisation a portal user is restricted to */
  scopeField?: string;
  /** fields offered when the record is created from a side panel; without it the record opens as a full page */
  quick?: string[];
  /** fields added by an administrator (Administration → Custom Fields); their values live in the record's `custom` object */
  custom?: FieldMeta[];
  /** the form offers "Read from document": a PDF, scan or pasted text is read and the fields are filled in */
  capture?: boolean;
}

export interface NavItem { label: string; path: string; icon?: string }
export interface NavGroup { label: string; icon: string; module: string; items: NavItem[] }

export interface SessionUser {
  id: number; name: string; email: string; role: string; branch_id: number | null;
  organization_id: number | null; permissions: Record<string, number>; is_portal: boolean;
  /** the legal entity of the user's branch, and their department (through their employee record) */
  entity_id?: number | null; department_id?: number | null;
  /** which records the user sees: All | Own legal entity | Own branch | Own department */
  data_scope?: string;
  /** the role hides cost, margin and profit figures */
  hide_costs?: boolean;
  /** the role demands two-step sign-in and this user has not set it up yet */
  must_setup_2fa?: boolean; two_factor?: boolean;
  /** the password has expired or an administrator asked for a new one */
  must_change_password?: boolean;
}

export interface MetaResponse {
  entities: Record<string, EntityMeta>;
  nav: NavGroup[];
  user: SessionUser;
  /** base currency: that of the user's own legal entity */
  company: { name: string; base_currency: string; base_currency_id: number | null; entity?: string; reporting_currency?: string };
  /** colours of status badges added by modules (status → gray | blue | amber | teal | green | red) */
  tones?: Record<string, string>;
  /** what this installation has been connected to */
  features: { ai: boolean; email: boolean; sms: boolean; sign: boolean };
  /** the user's language and the words of it that differ from English */
  lang: string;
  languages: string[];
  words: Record<string, string>;
}

export const STATUS_TONES: Record<string, string> = {
  Draft: 'gray', New: 'blue', Open: 'blue', Planned: 'blue', Sent: 'blue', Booked: 'blue', Filed: 'blue', Contacted: 'blue', Prospecting: 'blue',
  'In Transit': 'amber', 'In Progress': 'amber', Dispatched: 'amber', Departed: 'amber', Assessed: 'amber', 'Partially Paid': 'amber', Pending: 'amber', Proposal: 'amber', Negotiation: 'amber', Qualified: 'amber', Quoted: 'amber', 'Duty Paid': 'amber', Submitted: 'amber',
  Arrived: 'teal', Accepted: 'teal', Approved: 'teal', Posted: 'teal', Confirmed: 'teal', Active: 'teal',
  Delivered: 'green', Paid: 'green', Closed: 'green', Done: 'green', Cleared: 'green', Won: 'green', Converted: 'green', Completed: 'green', Applied: 'green',
  'Credit Check Requested': 'amber', 'Credit Declined': 'red',
  Queued: 'blue', Failed: 'red', Sending: 'amber', Requested: 'blue', Received: 'teal', Signed: 'teal', Replied: 'teal', Raised: 'amber', Realised: 'green', 'Out of Charge': 'green', 'Let Export': 'green', Query: 'red', Scheduled: 'blue',
  Cancelled: 'red', Rejected: 'red', Lost: 'red', Expired: 'red', Inactive: 'red', Overdue: 'red', Void: 'red',
};
