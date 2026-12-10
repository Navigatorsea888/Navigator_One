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
  showIf?: { field: string; in: any[] };
  /** show a column total in lists */
  total?: boolean;
  /** never returned by the API (e.g. password hashes) */
  secret?: boolean;
  /** bookkeeping value: stored and returned, but never shown as a field or column */
  hidden?: boolean;
}

export interface ChildMeta { name: string; entity: string; fk: string; label: string; tab?: string; internal?: boolean }
export interface ActionMeta {
  key: string; label: string; from?: string[]; to?: string; confirm?: string;
  /** minimum permission level: 2 write (default), 3 full */
  level?: number; style?: 'primary' | 'danger' | 'default';
}
export interface SectionMeta { title: string; tab?: string; fields: string[] }
export interface RelatedMeta { label: string; entity: string; fk: string; view?: string; defaults?: Record<string, string> }
export interface ViewMeta { key: string; label: string; filter: Record<string, any>; defaults?: Record<string, any> }
export interface DocMeta { key: string; label: string; showIf?: { field: string; in: any[] }; /** customers signed in to the portal may print it */ portal?: boolean }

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
}

export interface NavItem { label: string; path: string; icon?: string }
export interface NavGroup { label: string; icon: string; module: string; items: NavItem[] }

export interface SessionUser {
  id: number; name: string; email: string; role: string; branch_id: number | null;
  organization_id: number | null; permissions: Record<string, number>; is_portal: boolean;
}

export interface MetaResponse {
  entities: Record<string, EntityMeta>;
  nav: NavGroup[];
  user: SessionUser;
  company: { name: string; base_currency: string; base_currency_id: number | null };
}

export const STATUS_TONES: Record<string, string> = {
  Draft: 'gray', New: 'blue', Open: 'blue', Planned: 'blue', Sent: 'blue', Booked: 'blue', Filed: 'blue', Contacted: 'blue', Prospecting: 'blue',
  'In Transit': 'amber', 'In Progress': 'amber', Dispatched: 'amber', Departed: 'amber', Assessed: 'amber', 'Partially Paid': 'amber', Pending: 'amber', Proposal: 'amber', Negotiation: 'amber', Qualified: 'amber', Quoted: 'amber', 'Duty Paid': 'amber', Submitted: 'amber',
  Arrived: 'teal', Accepted: 'teal', Approved: 'teal', Posted: 'teal', Confirmed: 'teal', Active: 'teal',
  Delivered: 'green', Paid: 'green', Closed: 'green', Done: 'green', Cleared: 'green', Won: 'green', Converted: 'green', Completed: 'green', Applied: 'green',
  Cancelled: 'red', Rejected: 'red', Lost: 'red', Expired: 'red', Inactive: 'red', Overdue: 'red', Void: 'red',
};
